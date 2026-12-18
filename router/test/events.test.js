import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createRouter } from '../src/http/server.js';
import { DRAIN_PREFIX, EVENT_KEY, fakeAws, json, ROUTER_ID, ROUTER_REGION, ROUTER_VPC, routerWithMachines, SIGNED_IN, waitFor,
  worldFor } from './helpers.js';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

const TOKEN_VALUE = 'a1b2c3d4-0000-1111-2222-333344445555';
const event = (detailType, detail = {}, overrides = {}) => ({
  version: '0', id: 'evt-1', source: 'aws.autoscaling', 'detail-type': detailType, region: ROUTER_REGION,
  detail: { AutoScalingGroupName: 'vox-mumbai-tts-voxcpm-0', EC2InstanceId: 'i-0123456789abcdef0', ...detail }, ...overrides,
});
const lifecycle = instanceId => event('EC2 Instance-terminate Lifecycle Action', {
  EC2InstanceId: instanceId, LifecycleHookName: 'router-drain', LifecycleActionToken: TOKEN_VALUE,
  LifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING',
});
const deliver = (router, body, key = EVENT_KEY) => fetch(`${router.base}/v1/fleet/events`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(key == null ? {} : { 'x-router-event-key': key }) },
  body: JSON.stringify(body),
});
const scansOf = (router, region = ROUTER_REGION) =>
  router.world.calls.filter(c => c[0] === region && c[2] === 'describe-auto-scaling-groups').length;

test('a missing or wrong event key is 401 even for a signed-in user', async () => {
  const { router } = await routerWithMachines([{}], { cleanup });
  const body = event('EC2 Instance Launch Successful');
  assert.equal((await deliver(router, body, null)).status, 401);
  assert.equal((await deliver(router, body, 'wrong')).status, 401);
  assert.equal((await deliver(router, body, `${EVENT_KEY}x`)).status, 401);
});

test('events need no Cognito sign-in; only the key', async () => {
  const { router } = await routerWithMachines([{}], { cleanup, routerOptions: { auth: { ...SIGNED_IN, authenticate: async () => null } } });
  assert.equal((await deliver(router, event('EC2 Instance Launch Successful'))).status, 202);
});

test('an invalid event body is 422', async () => {
  const { router } = await routerWithMachines([{}], { cleanup });
  const bad = [
    [], { ...event('EC2 Instance Launch Successful'), source: 'aws.ec2' }, event('Something Else'),
    event('EC2 Instance Launch Successful', {}, { region: 'nowhere' }), event('EC2 Instance Launch Successful', { AutoScalingGroupName: '' }),
    event('EC2 Instance Launch Successful', { EC2InstanceId: 'not-an-id' }),
    event('EC2 Instance-terminate Lifecycle Action', { LifecycleActionToken: 'token-only' }),
    { ...event('EC2 Instance Launch Successful'), detail: null },
  ];
  for (const body of bad) assert.equal((await deliver(router, body)).status, 422, JSON.stringify(body));
  const launchFailed = await deliver(router, event('EC2 Instance Launch Unsuccessful', { EC2InstanceId: '' }));
  assert.equal(launchFailed.status, 202, 'a failed launch may carry no instance id');
});

test('any event triggers one debounced rescan of its region; other regions are not scanned', async () => {
  const { router } = await routerWithMachines([{}], { cleanup });
  const before = scansOf(router);
  const responses = await Promise.all([1, 2, 3].map(() => deliver(router, event('EC2 Instance Launch Successful'))));
  assert.deepEqual(responses.map(r => r.status), [202, 202, 202]);
  await waitFor(() => scansOf(router) === before + 1);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(scansOf(router), before + 1, 'deliveries in the debounce window share one scan');
  const other = await deliver(router, event('EC2 Instance Launch Successful', {}, { region: 'eu-west-1' }));
  assert.equal(other.status, 202);
  assert.equal((await json(other)).accepted, false);
});

test('an event for an unregistered ASG is accepted:false with no rescan and no drain', async () => {
  const { router } = await routerWithMachines([{}], { cleanup });
  const before = scansOf(router);
  for (const detailType of ['EC2 Instance Launch Successful', 'EC2 Instance-terminate Lifecycle Action']) {
    const response = await deliver(router, event(detailType, { AutoScalingGroupName: 'someone-elses-asg',
      LifecycleHookName: 'router-drain', LifecycleActionToken: TOKEN_VALUE }));
    assert.equal(response.status, 202);
    const data = await json(response);
    assert.equal(data.accepted, false);
    assert.match(data.reason, /someone-elses-asg is not registered/);
  }
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(scansOf(router), before, 'no rescan');
  assert.equal(router.drainer.pending.size, 0);
  assert.equal(router.world.calls.filter(c => c[2] === 'complete-lifecycle-action').length, 0);
});

const completes = router => router.world.calls.filter(c => c[2] === 'complete-lifecycle-action');
const completeCall = (asg, instanceId) => [ROUTER_REGION, 'autoscaling', 'complete-lifecycle-action',
  '--lifecycle-hook-name', 'router-drain', '--auto-scaling-group-name', asg, '--lifecycle-action-result', 'CONTINUE', '--instance-id', instanceId];

test('terminate lifecycle action drains the machine, waits for its stream, marks, then completes the hook once', async () => {
  const { router } = await routerWithMachines([{ chunks: 8, chunkDelayMs: 40 }], { cleanup });
  const machine = router.pool.machines[0];
  const stream = await fetch(`${router.base}/v1/svc/tts-voxcpm/x`, { method: 'POST', body: 'x' });
  assert.equal(machine.active, 1);
  const first = await deliver(router, lifecycle(machine.spec.instanceId));
  assert.equal(first.status, 202);
  assert.equal((await json(first)).drain, 'started');
  assert.equal(machine.state(), 'draining');
  assert.equal((await json(await deliver(router, lifecycle(machine.spec.instanceId)))).drain, 'duplicate');
  await router.drainer.tick();
  assert.equal(completes(router).length, 0, 'not completed while a stream is running');
  assert.equal(router.world.objects.size, 0, 'no marker while a stream is running');
  assert.equal((await fetch(`${router.base}/v1/svc/tts-voxcpm/y`, { method: 'POST', body: 'y' })).status, 503, 'no new streams');
  await stream.arrayBuffer();
  await waitFor(() => completes(router).length === 1);
  assert.deepEqual(completes(router)[0], completeCall('vox-mumbai-tts-voxcpm-0', machine.spec.instanceId));
  assert.ok(router.world.objects.has(`${DRAIN_PREFIX}/${machine.spec.instanceId}/${ROUTER_ID}`), 'this router\'s marker');
  assert.equal((await json(await deliver(router, lifecycle(machine.spec.instanceId)))).drain, 'duplicate', 'a redelivery after completion does nothing');
  await router.drainer.tick();
  assert.equal(completes(router).length, 1);
});

test('with several routers the hook completes only after every in-service router has marked', async () => {
  const { router } = await routerWithMachines([{}], { cleanup });
  const other = 'i-0000000000000a002';
  router.world.routers.push(other);
  await router.fleet.scanAll();
  const machine = router.pool.machines[0];
  await deliver(router, lifecycle(machine.spec.instanceId));
  await waitFor(() => router.world.objects.has(`${DRAIN_PREFIX}/${machine.spec.instanceId}/${ROUTER_ID}`));
  await router.drainer.tick();
  assert.equal(completes(router).length, 0, 'the other router has not finished its streams yet');
  router.world.objects.add(`${DRAIN_PREFIX}/${machine.spec.instanceId}/${other}`);
  await waitFor(() => completes(router).length === 1);
});

test('a router that got no event finds the drain on its scan (Terminating:Wait)', async () => {
  const { router } = await routerWithMachines([{}], { cleanup });
  const machine = router.pool.machines[0];
  router.world.groups[ROUTER_REGION][0].members[0].lifecycle = 'Terminating:Wait';
  await router.fleet.scanAll();
  assert.equal(machine.state(), 'draining');
  await waitFor(() => completes(router).length === 1);
  assert.deepEqual(completes(router)[0], completeCall('vox-mumbai-tts-voxcpm-0', machine.spec.instanceId));
});

test('a hook another router already completed counts as done', async () => {
  const { router } = await routerWithMachines([{}], { cleanup });
  router.world.fail[`${ROUTER_REGION} autoscaling complete-lifecycle-action`] = Object.assign(new Error('fail'),
    { stderr: 'ValidationError: No active Lifecycle Action found with instance ID i-1' });
  await deliver(router, lifecycle(router.pool.machines[0].spec.instanceId));
  await waitFor(() => router.drainer.pending.size === 0);
  assert.equal(router.drainer.finished.size, 1);
});

test('the drain gives up waiting at the drain timeout and still completes the hook', async () => {
  const { router } = await routerWithMachines([{ chunks: 40, chunkDelayMs: 25 }], { cleanup,
    routerOptions: { drain: { drainTimeoutMs: 100, drainPollMs: 10 } } });
  const machine = router.pool.machines[0];
  const stream = await fetch(`${router.base}/v1/svc/tts-voxcpm/x`, { method: 'POST', body: 'x' });
  await deliver(router, lifecycle(machine.spec.instanceId));
  await waitFor(() => completes(router).length === 1);
  assert.equal(machine.active, 1, 'stream still running');
  await stream.arrayBuffer();
});

test('an unknown instance completes at once', async () => {
  const { router } = await routerWithMachines([{}], { cleanup });
  await deliver(router, lifecycle('i-0fffffffffffffff0'));
  await waitFor(() => completes(router).length === 1);
});

test('the router refuses to start without an event key', () => {
  const aws = fakeAws(worldFor());
  assert.throws(() => createRouter({ services: {}, auth: SIGNED_IN, aws, store: {}, routerRegion: ROUTER_REGION,
    routerVpcId: ROUTER_VPC, regions: [{ region: ROUTER_REGION, priority: 0 }], pools: [], routerGroup: {}, markers: {},
    eventKey: '' }), /ROUTER_EVENT_KEY/);
});
