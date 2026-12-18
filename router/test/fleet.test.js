import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { AsgChangeError, resizeAsg } from '../src/fleet/asg-sizing.js';
import { fakeMachine, group, json, member, poolsFor, ROUTER_REGION, service, servicesDoc, SIGNED_IN, startRouter,
  worldFor } from './helpers.js';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

const asgOf = (instances = 1, sizes = { min: 0, desired: 1, max: 4 }) => ({
  name: 'vox-mumbai-tts-voxcpm-g7e', region: ROUTER_REGION, service: 'tts-voxcpm', ...sizes,
  instances: Array.from({ length: instances }, (_, i) => ({ id: `i-${i}`, state: 'InService' })),
});
const recorder = () => {
  const calls = [];
  return { calls, aws: async (...args) => { calls.push(args); return {}; } };
};

test('resizeAsg refuses bad sizes and unconfirmed terminations before any AWS call', async () => {
  const { calls, aws } = recorder();
  await assert.rejects(resizeAsg(aws, asgOf(), { min: 0, desired: 0, max: 1 }), e => e instanceof AsgChangeError && e.code === 'would_terminate');
  await assert.rejects(resizeAsg(aws, asgOf(), { min: 2, desired: 1, max: 3 }), /min <= desired/);
  await assert.rejects(resizeAsg(aws, asgOf(), { min: 0, desired: 1, max: 11 }), /max/);
  await assert.rejects(resizeAsg(aws, asgOf(), { min: -1, desired: 1, max: 1 }), /min/);
  assert.equal(calls.length, 0);
  const updated = await resizeAsg(aws, asgOf(), { min: 1, desired: 2, max: 3 });
  assert.deepEqual([updated.min, updated.desired, updated.max], [1, 2, 3]);
  assert.deepEqual(calls[0], [ROUTER_REGION, 'autoscaling', 'update-auto-scaling-group', '--auto-scaling-group-name',
    'vox-mumbai-tts-voxcpm-g7e', '--min-size', '1', '--max-size', '3', '--desired-capacity', '2']);
});

test('confirmed scale-in removes scale-in protection from the instances to go, then lowers desired', async () => {
  const { calls, aws } = recorder();
  const asg = asgOf(3, { min: 1, desired: 3, max: 3 });
  asg.instances[0].state = 'Pending';
  await resizeAsg(aws, asg, { min: 0, desired: 1, max: 3, confirmTerminate: true });
  assert.deepEqual(calls[0], [ROUTER_REGION, 'autoscaling', 'set-instance-protection', '--auto-scaling-group-name',
    'vox-mumbai-tts-voxcpm-g7e', '--instance-ids', 'i-0', 'i-2', '--no-protected-from-scale-in'], 'not-in-service first, then the last listed');
  assert.equal(calls[1][2], 'update-auto-scaling-group');
});

test('PUT /v1/fleet/asgs/<region>/<name> sizes a registered ASG for a signed-in user only', async () => {
  const fake = await fakeMachine();
  cleanup.push(fake.close);
  const world = () => {
    const groups = { [ROUTER_REGION]: [group('vox-mumbai-tts-voxcpm-g7e', [member()])] };
    const pools = poolsFor(groups);
    pools.pools.push({ region: ROUTER_REGION, asg: 'vox-mumbai-missing', service: 'tts-voxcpm' });
    // someone-else exists in the region but is not registered
    groups[ROUTER_REGION].push(group('someone-else', [member()]));
    return worldFor({ groups, pools, services: servicesDoc([service({ port: fake.port })]) });
  };
  const router = await startRouter(world());
  cleanup.push(router.stop);
  const signedOut = await startRouter(world(), { auth: { ...SIGNED_IN, authenticate: async () => null } });
  cleanup.push(signedOut.stop);
  const put = (base, name, body) => fetch(`${base}/v1/fleet/asgs/${ROUTER_REGION}/${name}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await put(signedOut.base, 'vox-mumbai-tts-voxcpm-g7e', { min: 1, desired: 2, max: 3 })).status, 401);
  const unregistered = await put(router.base, 'someone-else', { min: 0, desired: 1, max: 1 });
  assert.equal(unregistered.status, 404, 'an existing but unregistered group is not in the fleet');
  assert.equal((await unregistered.json()).error.code, 'unknown_asg');
  const missing = await put(router.base, 'vox-mumbai-missing', { min: 0, desired: 1, max: 1 });
  assert.equal(missing.status, 404, 'a registered group that does not exist');
  assert.equal((await missing.json()).error.code, 'asg_not_found');
  assert.equal(router.world.calls.filter(c => c[2] === 'update-auto-scaling-group').length, 0);
  const refused = await put(router.base, 'vox-mumbai-tts-voxcpm-g7e', { min: 0, desired: 0, max: 1 });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error.code, 'would_terminate');
  assert.equal((await put(router.base, 'vox-mumbai-tts-voxcpm-g7e', { min: 0, desired: 1, max: 1, extra: 1 })).status, 422);
  const okResponse = await put(router.base, 'vox-mumbai-tts-voxcpm-g7e', { min: 1, desired: 2, max: 3 });
  assert.equal(okResponse.status, 200);
  assert.equal((await json(okResponse)).desired, 2);
  const fleet = await json(await fetch(`${router.base}/v1/fleet`));
  assert.equal(fleet.regions[0].asgs[0].desired, 2);
  assert.equal(fleet.regions[0].asgs[0].service, 'tts-voxcpm');
  assert.deepEqual(fleet.regions[0].asgs.map(a => a.name), ['vox-mumbai-tts-voxcpm-g7e', 'vox-mumbai-missing']);
});
