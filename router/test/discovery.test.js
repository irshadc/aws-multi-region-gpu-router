import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readPeerings, scanRegion } from '../src/fleet/discovery.js';
import { fakeAws, fakeMachine, group, json, member, poolsFor, regionsDoc, ROUTER_REGION, ROUTER_VPC, service, servicesDoc,
  startRouter, waitFor, worldFor } from './helpers.js';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});
const MALAYSIA = 'ap-southeast-5';
const network = peered => ({ routerRegion: ROUTER_REGION, vpcId: ROUTER_VPC, peered, priority: 10 });
const ttsServices = { service: name => (name === 'tts-voxcpm' ? service({ port: 5001, health: '/healthz' }) : null) };
const describeCalls = world => world.calls.filter(c => c[2] === 'describe-auto-scaling-groups');
const servicesOnPort = port => servicesDoc([service({ port })]);

test('peerings keep only active ones of the router VPC', async () => {
  const world = worldFor({ peerings: [{ id: 'pcx-my', region: MALAYSIA, vpc: 'vpc-my' }] });
  const aws = fakeAws(world);
  const peered = await readPeerings(aws, ROUTER_REGION, ROUTER_VPC);
  assert.deepEqual([...peered], [[`${MALAYSIA}/vpc-my`, 'pcx-my']]);
  assert.deepEqual(world.calls[0].slice(2), ['describe-vpc-peering-connections', '--filters', 'Name=status-code,Values=active']);
});

test('scanRegion describes only the registered names; port and health come from the service config', async () => {
  const peeredMember = member({ vpc: 'vpc-my', ip: '10.64.1.9' });
  const lonely = member({ vpc: 'vpc-other', ip: '10.70.0.1' });
  const gone = member({ ec2: 'terminated' });
  const world = worldFor({ groups: { [MALAYSIA]: [group('vox-malaysia-tts-voxcpm-g7e', [peeredMember, lonely, gone]),
    group('someone-elses-asg', [member()])] } });
  const aws = fakeAws(world);
  const pools = [{ region: MALAYSIA, asg: 'vox-malaysia-tts-voxcpm-g7e', service: 'tts-voxcpm' },
    { region: MALAYSIA, asg: 'vox-malaysia-deleted', service: 'tts-voxcpm' }];
  const { asgs, machines } = await scanRegion(aws, MALAYSIA, network(new Map([[`${MALAYSIA}/vpc-my`, 'pcx-my']])), pools, ttsServices);
  assert.deepEqual(world.calls[0], [MALAYSIA, 'autoscaling', 'describe-auto-scaling-groups', '--auto-scaling-group-names',
    'vox-malaysia-tts-voxcpm-g7e', 'vox-malaysia-deleted']);
  assert.match(world.calls[1][4], /^Name=instance-id,Values=/, 'instances by filter so a vanished id does not fail the call');
  assert.deepEqual(asgs.map(a => [a.name, a.service, a.state]),
    [['vox-malaysia-tts-voxcpm-g7e', 'tts-voxcpm', 'ok'], ['vox-malaysia-deleted', 'tts-voxcpm', 'not found']]);
  assert.deepEqual([asgs[1].min, asgs[1].instances], [null, []]);
  assert.equal(machines.length, 2, 'the terminated instance and the unregistered group give no machines');
  const byIp = Object.fromEntries(machines.map(m => [m.ip, m]));
  assert.deepEqual([byIp['10.64.1.9'].transport, byIp['10.64.1.9'].peeringId, byIp['10.64.1.9'].reachable], ['vpc-peering', 'pcx-my', true]);
  assert.deepEqual([byIp['10.70.0.1'].transport, byIp['10.70.0.1'].reachable], [null, false]);
  assert.deepEqual([byIp['10.64.1.9'].port, byIp['10.64.1.9'].health, byIp['10.64.1.9'].service, byIp['10.64.1.9'].priority],
    [5001, '/healthz', 'tts-voxcpm', 10]);
});

test('scanRegion asks for at most 50 names per call', async () => {
  const names = Array.from({ length: 120 }, (_, i) => `vox-asg-${i}`);
  const world = worldFor({ groups: { [MALAYSIA]: names.map(name => group(name, [])) } });
  const aws = fakeAws(world);
  const { asgs } = await scanRegion(aws, MALAYSIA, network(new Map()), names.map(asg => ({ region: MALAYSIA, asg, service: 'tts-voxcpm' })), ttsServices);
  assert.deepEqual(describeCalls(world).map(c => c.length - 4), [50, 50, 20]);
  assert.deepEqual(describeCalls(world).flatMap(c => c.slice(4)), names);
  assert.equal(asgs.filter(a => a.state === 'ok').length, 120);
});

test('the fleet view shows not peered, no stream limit and not found; none take traffic; no tag filter anywhere', async () => {
  const fake = await fakeMachine();
  cleanup.push(fake.close);
  const regions = [{ region: ROUTER_REGION, priority: 0 }, { region: MALAYSIA, priority: 10 }, { region: 'eu-west-1', priority: 20 }];
  const groups = {
    [ROUTER_REGION]: [group('vox-mumbai-tts-voxcpm-g7e', [member()]), group('vox-mumbai-tts-voxcpm-g6', [member({ type: 'g6.xlarge' })])],
    [MALAYSIA]: [group('vox-malaysia-tts-voxcpm-g7e', [member({ vpc: 'vpc-unpeered' })])],
  };
  const pools = poolsFor(groups);
  pools.pools.push({ region: MALAYSIA, asg: 'vox-malaysia-missing', service: 'tts-voxcpm' });
  const router = await startRouter(worldFor({ regions, groups, pools, services: servicesOnPort(fake.port) }));
  cleanup.push(router.stop);
  const fleet = await json(await fetch(`${router.base}/v1/fleet`));
  const states = Object.fromEntries(fleet.regions.flatMap(r => r.machines).map(m => [`${m.region}/${m.asg}`, m.state]));
  assert.deepEqual(states, {
    [`${ROUTER_REGION}/vox-mumbai-tts-voxcpm-g7e`]: 'healthy',
    [`${ROUTER_REGION}/vox-mumbai-tts-voxcpm-g6`]: 'no stream limit for g6.xlarge',
    [`${MALAYSIA}/vox-malaysia-tts-voxcpm-g7e`]: 'not peered',
  });
  const malaysia = fleet.regions.find(r => r.region === MALAYSIA);
  assert.deepEqual(malaysia.asgs.map(a => [a.region, a.name, a.service, a.state]), [
    [MALAYSIA, 'vox-malaysia-tts-voxcpm-g7e', 'tts-voxcpm', 'ok'], [MALAYSIA, 'vox-malaysia-missing', 'tts-voxcpm', 'not found']]);
  assert.equal(router.pool.healthyMachines().length, 1);
  assert.equal(describeCalls(router.world).filter(c => c[0] === MALAYSIA).length, 1);
  assert.equal(describeCalls(router.world).filter(c => c[0] === 'eu-west-1').length, 0, 'a region with no pools is not scanned');
  assert.deepEqual(fleet.regions.find(r => r.region === 'eu-west-1').asgs, []);
  assert.equal(router.world.calls.filter(c => c.some(a => /tag/i.test(String(a)))).length, 0);
  assert.equal(fleet.router.vpc_id, ROUTER_VPC);
});

test('a failed region scan keeps that region\'s last known machines and shows the error', async () => {
  const fake = await fakeMachine();
  cleanup.push(fake.close);
  const groups = { [ROUTER_REGION]: [group('vox-mumbai-tts-voxcpm-g7e', [member()])] };
  const router = await startRouter(worldFor({ groups, services: servicesOnPort(fake.port) }));
  cleanup.push(router.stop);
  router.world.fail[`${ROUTER_REGION} autoscaling describe-auto-scaling-groups`] = Object.assign(new Error('x'), { stderr: 'Throttling' });
  router.world.groups[ROUTER_REGION] = [];
  await router.fleet.scanAll();
  const region = (await json(await fetch(`${router.base}/v1/fleet`))).regions[0];
  assert.match(region.error, /Throttling/);
  assert.deepEqual(region.asgs.map(a => [a.name, a.state, a.desired]), [['vox-mumbai-tts-voxcpm-g7e', 'scan error', 1]]);
  assert.equal(region.machines[0].state, 'healthy');
  delete router.world.fail[`${ROUTER_REGION} autoscaling describe-auto-scaling-groups`];
  await router.fleet.scanAll();
  assert.equal(router.pool.machines.length, 0, 'a successful scan retires the machine that is gone');
  assert.equal(router.fleet.regions.get(ROUTER_REGION).asgs[0].state, 'not found');
});

test('a stream limit applies to a newly registered machine, which takes traffic after its first 2xx probe', async () => {
  const fake = await fakeMachine();
  cleanup.push(fake.close);
  const world = worldFor({ services: servicesDoc([service({ port: fake.port, limits: { 'g7e.2xlarge': 4, 'g7.2xlarge': 3 } })]) });
  const router = await startRouter(world);
  cleanup.push(router.stop);
  assert.equal(router.pool.machines.length, 0);
  world.groups[ROUTER_REGION] = [group('vox-mumbai-tts-voxcpm-g7', [member({ type: 'g7.2xlarge' })])];
  await router.fleet.scanAll();
  assert.equal(router.pool.machines.length, 0, 'not registered yet');
  world.params['pools.json'] = JSON.stringify(poolsFor(world.groups));
  await router.fleet.scanAll();
  const machine = router.pool.machines[0];
  assert.deepEqual([machine.limit, machine.cap, machine.state()], [3, 3, 'probing']);
  await router.pool.probeOnce();
  assert.equal(machine.state(), 'healthy');
  const response = await fetch(`${router.base}/v1/svc/tts-voxcpm/x`, { method: 'POST', body: 'x' });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
});

test('a failed or invalid pools re-read keeps the last good pools and shows the error', async () => {
  const fake = await fakeMachine();
  cleanup.push(fake.close);
  const groups = { [ROUTER_REGION]: [group('vox-mumbai-tts-voxcpm-g7e', [member()])] };
  const router = await startRouter(worldFor({ groups, services: servicesOnPort(fake.port) }));
  cleanup.push(router.stop);
  for (const value of [undefined, 'not json', JSON.stringify({ version: 1, pools: [{ region: ROUTER_REGION, asg: 'x', service: 'nope' }] })]) {
    if (value === undefined) delete router.world.params['pools.json'];
    else router.world.params['pools.json'] = value;
    await router.fleet.scanAll();
    const fleet = await json(await fetch(`${router.base}/v1/fleet`));
    assert.ok(fleet.errors.pools, `error shown for ${value}`);
    assert.deepEqual(fleet.regions[0].asgs.map(a => a.name), ['vox-mumbai-tts-voxcpm-g7e'], 'last good pools still scanned');
    assert.equal(fleet.regions[0].machines[0].state, 'healthy');
  }
  router.world.params['pools.json'] = JSON.stringify(poolsFor(groups));
  await router.fleet.scanAll();
  assert.equal((await json(await fetch(`${router.base}/v1/fleet`))).errors.pools, null);
});

test('a registry change adds and drops regions and updates priorities', async () => {
  const fake = await fakeMachine();
  cleanup.push(fake.close);
  const groups = { [ROUTER_REGION]: [group('vox-mumbai-tts-voxcpm-g7e', [member()])] };
  const router = await startRouter(worldFor({ groups, services: servicesOnPort(fake.port) }));
  cleanup.push(router.stop);
  router.world.params['regions.json'] = JSON.stringify(regionsDoc([{ region: ROUTER_REGION, priority: 5 }, { region: MALAYSIA, priority: 1 }]));
  await router.fleet.scanAll();
  assert.equal(router.pool.machines[0].spec.priority, 5);
  assert.ok(router.fleet.regions.has(MALAYSIA));
  router.world.params['regions.json'] = JSON.stringify(regionsDoc([{ region: MALAYSIA, priority: 1 }]));
  await router.fleet.scanAll();
  await waitFor(() => router.pool.machines.length === 0);
  assert.equal(router.fleet.regions.has(ROUTER_REGION), false);
});
