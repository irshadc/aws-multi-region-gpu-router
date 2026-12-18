import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { parseRegions } from '../src/registry/regions.js';
import { parseServices, ServicesError, ServicesStore } from '../src/registry/services.js';
import { fakeStore, json, routerWithMachines, service, servicesDoc, worldFor } from './helpers.js';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});
const text = list => JSON.stringify(servicesDoc(list));

test('parseServices accepts the contract shape and keeps unknown fields', () => {
  const doc = parseServices(text([service({ firstByteTargetMs: 300, note: 'kept' })]));
  assert.equal(doc.services[0].firstByteTargetMs, 300);
  assert.equal(doc.services[0].note, 'kept');
  assert.equal(parseServices(text([service({ limits: { 'm8g.large': 1, 'p5.48xlarge': 128 } })])).services[0].limits['m8g.large'], 1,
    'any instance type is allowed');
});

test('parseServices rejects each invalid field', () => {
  const bad = [
    ['not json', 'nope'], ['version', JSON.stringify({ version: 2, services: [service()] })],
    ['empty list', JSON.stringify({ version: 1, services: [] })],
    ['name pattern', text([service({ name: 'Bad_Name' })])], ['port 0', text([service({ port: 0 })])],
    ['port 65536', text([service({ port: 65536 })])], ['health', text([service({ health: 'ready' })])],
    ['maxPerMachine 0', text([service({ maxPerMachine: 0 })])], ['maxPerMachine 1025', text([service({ maxPerMachine: 1025 })])],
    ['maxPerMachine float', text([service({ maxPerMachine: 1.5 })])],
    ['limit over max', text([service({ maxPerMachine: 10, limits: { 'g7.2xlarge': 11 } })])],
    ['limit 0', text([service({ limits: { 'g7.2xlarge': 0 } })])], ['limit type shape', text([service({ limits: { G7: 1 } })])],
    ['limits missing', text([service({ limits: undefined })])], ['first byte target', text([service({ firstByteTargetMs: 0 })])],
    ['duplicate', text([service(), service()])],
  ];
  for (const [label, value] of bad) assert.throws(() => parseServices(value), ServicesError, label);
});

test('parseRegions validates the registry', () => {
  assert.deepEqual(parseRegions('{"version":1,"regions":[{"region":"ap-south-1","priority":0}]}'), [{ region: 'ap-south-1', priority: 0 }]);
  const doc = regions => JSON.stringify({ version: 1, regions });
  for (const bad of ['x', '[{"region":"ap-south-1","priority":0}]', doc([]), doc([{ region: 'ap-south-1' }]),
    doc([{ region: 'x', priority: 1 }]), doc([{ region: 'ap-south-1', priority: 0 }, { region: 'ap-south-1', priority: 1 }])]) {
    assert.throws(() => parseRegions(bad), bad);
  }
});

test('the store fails fast at startup when services.json is missing or invalid', async () => {
  const world = worldFor();
  delete world.params['services.json'];
  await assert.rejects(ServicesStore.load(fakeStore(world)), /NoSuchKey/);
  world.params['services.json'] = '{"version":1,"services":[]}';
  await assert.rejects(ServicesStore.load(fakeStore(world)), ServicesError);
});

test('setLimit writes the store first, then memory; a failed write leaves memory unchanged', async () => {
  const world = worldFor();
  const store = await ServicesStore.load(fakeStore(world));
  world.fail['store write services.json'] = Object.assign(new Error('denied'), { stderr: 'AccessDenied' });
  await assert.rejects(store.setLimit('tts-voxcpm', 'g7.2xlarge', 9), /denied/);
  assert.equal(store.limit('tts-voxcpm', 'g7.2xlarge'), undefined, 'memory unchanged after a failed write');
  delete world.fail['store write services.json'];
  await store.setLimit('tts-voxcpm', 'g7.2xlarge', 9);
  const write = world.storeCalls.filter(c => c[0] === 'write').at(-1);
  assert.equal(write[1], 'services.json');
  assert.equal(write[3], '"1"', 'the write carries the ETag of the read');
  assert.equal(JSON.parse(write[2]).services[0].limits['g7.2xlarge'], 9);
  assert.equal(store.limit('tts-voxcpm', 'g7.2xlarge'), 9);
  await store.setLimit('tts-voxcpm', 'g7.2xlarge', 8);
  assert.equal(world.storeCalls.filter(c => c[0] === 'write').at(-1)[3], '"2"', 'the next write uses the new ETag');
  await assert.rejects(store.setLimit('tts-voxcpm', 'g7.2xlarge', 129), /1 to 128/);
  await assert.rejects(store.setLimit('nope', 'g7.2xlarge', 1), /unknown service/);
});

test('a write based on a stale read fails, so another router\'s change is never overwritten', async () => {
  const world = worldFor();
  const mine = await ServicesStore.load(fakeStore(world));
  const other = await ServicesStore.load(fakeStore(world));
  await other.setLimit('tts-voxcpm', 'g7.2xlarge', 5);
  await assert.rejects(mine.setLimit('tts-voxcpm', 'g7.2xlarge', 9), /PreconditionFailed/);
  assert.equal(JSON.parse(world.params['services.json']).services[0].limits['g7.2xlarge'], 5);
  await mine.refresh();
  assert.equal(mine.limit('tts-voxcpm', 'g7.2xlarge'), 5, 'the next scan picks up the other router\'s change');
  await mine.setLimit('tts-voxcpm', 'g7.2xlarge', 9);
  assert.equal(mine.limit('tts-voxcpm', 'g7.2xlarge'), 9);
});

test('refresh re-reads the store, keeps the last config on error, and never undoes a write made meanwhile', async () => {
  const world = worldFor();
  const store = await ServicesStore.load(fakeStore(world));
  world.params['services.json'] = text([service({ limits: { 'g7e.2xlarge': 7 } })]);
  await store.refresh();
  assert.equal(store.limit('tts-voxcpm', 'g7e.2xlarge'), 7);
  world.params['services.json'] = 'broken';
  await store.refresh();
  assert.equal(store.limit('tts-voxcpm', 'g7e.2xlarge'), 7);
  assert.match(store.snapshot().error, /not JSON/);
  world.params['services.json'] = text([service({ limits: { 'g7e.2xlarge': 7 } })]);
  const stale = store.refresh();             // reads before the write below lands
  await store.setLimit('tts-voxcpm', 'g7e.2xlarge', 3);
  await stale;
  assert.equal(store.limit('tts-voxcpm', 'g7e.2xlarge'), 3);
});

test('PUT /v1/services/<svc>/limits/<type> saves to the store and applies to running machines', async () => {
  const { router } = await routerWithMachines([{}], { cleanup });
  const put = (svc, type, body) => fetch(`${router.base}/v1/services/${svc}/limits/${type}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const response = await put('tts-voxcpm', 'g7e.2xlarge', { max_streams: 2 });
  assert.equal(response.status, 200);
  assert.equal((await json(response)).services[0].machines[0].cap, 2);
  assert.equal(JSON.parse(router.world.params['services.json']).services[0].limits['g7e.2xlarge'], 2);
  assert.equal(router.pool.machines[0].limit, 2);
  assert.equal((await put('tts-voxcpm', 'g7e.2xlarge', { max_streams: 129 })).status, 422);
  assert.equal((await put('tts-voxcpm', 'g7e.2xlarge', { max_streams: 'x' })).status, 422);
  assert.equal((await put('nope', 'g7e.2xlarge', { max_streams: 1 })).status, 404);
  router.world.fail['store write services.json'] = new Error('denied');
  const failed = await put('tts-voxcpm', 'g7e.2xlarge', { max_streams: 3 });
  assert.equal(failed.status, 502);
  assert.equal(router.pool.machines[0].limit, 2, 'limit unchanged when the store refuses the write');
  const list = await json(await fetch(`${router.base}/v1/services`));
  assert.deepEqual(list.services[0].limits, { 'g7e.2xlarge': 2 });
});

test('with several routers each one admits its share of a limit, at least 1', async () => {
  const { router } = await routerWithMachines([{}], { cleanup, services: servicesDoc([service({ limits: { 'g7e.2xlarge': 10 } })]) });
  assert.equal(router.pool.machines[0].limit, 10);
  router.world.routers.push('i-0000000000000a002', 'i-0000000000000a003');
  await router.fleet.scanAll();
  assert.equal(router.pool.machines[0].limit, 3, 'floor(10 / 3)');
  router.world.routers.push(...Array.from({ length: 20 }, (_, i) => `i-00000000000001${String(i).padStart(3, '0')}`));
  await router.fleet.scanAll();
  assert.equal(router.pool.machines[0].limit, 1, 'never below 1');
  router.world.routers.splice(1);
  await router.fleet.scanAll();
  assert.equal(router.pool.machines[0].limit, 10);
});
