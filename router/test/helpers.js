// Test doubles: fake upstream machines on loopback addresses, a fake AWS CLI over an in-memory "world"
// (SSM parameters, ASGs, instances, peerings), and a router under test wired to both.
// Port and health path come from the service config, so the machines of one service share a port and
// differ by loopback address (127.0.0.2, 127.0.0.3, ...; Linux routes all of 127/8 to lo).
import http from 'node:http';
import { once } from 'node:events';
import { DrainMarkers } from '../src/fleet/lifecycle.js';
import { RouterGroup } from '../src/fleet/router-group.js';
import { createRouter } from '../src/http/server.js';
import { readPools } from '../src/registry/pools.js';
import { readRegions } from '../src/registry/regions.js';
import { ServicesStore } from '../src/registry/services.js';

export const ROUTER_REGION = 'ap-south-1';
export const ROUTER_VPC = 'vpc-hub';
export const ROUTER_ID = 'i-0000000000000a001';
export const ROUTER_ASG = 'router-asg';
export const DRAIN_PREFIX = 'state/drain';
export const EVENT_KEY = 'test-event-key-0123456789';
export const TOKEN = 'upstream-secret';
export const SAMPLE_TEXTS = ['first sample line', 'second sample line', 'third sample line'];
export const CHUNK = Buffer.from([0xff, 0xfb, 0x90, 0x64, ...new Array(60).fill(1)]);
const ASG_NAMES_LIMIT = 50; // what AWS accepts per describe-auto-scaling-groups call

export const service = (overrides = {}) => ({
  name: 'tts-voxcpm', port: 5000, health: '/ready', maxPerMachine: 128, limits: { 'g7e.2xlarge': 4 }, ...overrides,
});
export const servicesDoc = (list = [service()]) => ({ version: 1, services: list });

// behavior: { status, contentType, chunks, chunkDelayMs, breakAfter, ready, body }
export async function fakeMachine(behavior = {}, { host = '127.0.0.1', port = 0 } = {}) {
  const state = { requests: [], behavior: { status: 200, contentType: 'audio/mpeg', chunks: 3, chunkDelayMs: 5, ready: 200, ...behavior } };
  const server = http.createServer(async (req, res) => {
    if (req.url === (state.behavior.healthPath ?? '/ready')) {
      res.writeHead(state.behavior.ready);
      return res.end('ok');
    }
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    state.requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts) });
    // behavior.routes: { '<path>': { status, contentType, body } } answers that path with a fixed reply.
    const fixed = state.behavior.routes?.[req.url];
    if (fixed) {
      res.writeHead(fixed.status ?? 200, { 'content-type': fixed.contentType ?? 'application/json' });
      return res.end(fixed.body);
    }
    const b = state.behavior;
    if (b.status < 200 || b.status >= 300) {
      res.writeHead(b.status, { 'content-type': 'application/json', 'x-upstream-note': 'kept' });
      return res.end(b.body ?? '{"error":"busy"}');
    }
    res.writeHead(b.status, { 'content-type': b.contentType, 'x-upstream-note': 'kept', connection: 'keep-alive' });
    for (let index = 0; index < b.chunks; index += 1) {
      if (b.breakAfter === index) return res.destroy();
      if (res.destroyed) return;
      res.write(CHUNK);
      await new Promise(resolve => setTimeout(resolve, b.chunkDelayMs));
    }
    res.end();
  });
  server.listen(port, host);
  await once(server, 'listening');
  return { server, state, host, port: server.address().port,
    close: () => { server.closeAllConnections(); return new Promise(r => server.close(r)); } };
}

let instanceCounter = 0;
export const nextInstanceId = () => `i-${(++instanceCounter).toString(16).padStart(17, '0')}`;

// One ASG member. ip: the fake machine's address.
export const member = (overrides = {}) => ({
  id: nextInstanceId(), type: 'g7e.2xlarge', ip: '127.0.0.1', vpc: ROUTER_VPC, lifecycle: 'InService', ec2: 'running', ...overrides,
});
// service: what the group is registered for in /vox/router/pools (see poolsFor).
export const group = (name, members, overrides = {}) => ({
  name, service: 'tts-voxcpm', min: 0, desired: members.length, max: 4, members, ...overrides,
});

const asgJson = g => ({
  AutoScalingGroupName: g.name, MinSize: g.min, MaxSize: g.max, DesiredCapacity: g.desired,
  Instances: g.members.map(m => ({ InstanceId: m.id, InstanceType: m.type, LifecycleState: m.lifecycle, HealthStatus: 'Healthy' })),
});
const instanceJson = m => ({ InstanceId: m.id, InstanceType: m.type, PrivateIpAddress: m.ip, VpcId: m.vpc,
  State: { Name: m.ec2 }, Placement: { AvailabilityZone: 'az1' } });

// Values after a flag up to the next --flag.
const listArg = (args, name) => {
  const start = args.indexOf(name) + 1;
  const end = args.findIndex((a, i) => i >= start && a.startsWith('--'));
  return args.slice(start, end === -1 ? args.length : end);
};

// world: { params: { name: value }, groups: { region: [group] }, peerings: [{ id, region, vpc }], fail: { key: Error } }
export function fakeAws(world) {
  world.calls = [];
  world.fail ??= {};
  world.groups ??= {};
  world.peerings ??= [];
  world.routers ??= [ROUTER_ID];
  world.objects ??= new Set();
  return async (region, svc, command, ...args) => {
    const key = `${region} ${svc} ${command}`;
    world.calls.push([region, svc, command, ...args]);
    if (world.fail[key]) throw world.fail[key];
    const arg = name => args[args.indexOf(name) + 1];
    if (`${svc} ${command}` === 'ec2 describe-instances' && args.includes('--instance-ids')) {
      return { Reservations: [{ Instances: [{ InstanceId: arg('--instance-ids'), VpcId: ROUTER_VPC }] }] };
    }
    if (`${svc} ${command}` === 'ec2 describe-instances') {
      const ids = arg('--filters').replace('Name=instance-id,Values=', '').split(',');
      const all = (world.groups[region] ?? []).flatMap(g => g.members);
      return { Reservations: [{ Instances: all.filter(m => ids.includes(m.id)).map(instanceJson) }] };
    }
    if (`${svc} ${command}` === 'ec2 describe-vpc-peering-connections') {
      return { VpcPeeringConnections: world.peerings.map(p => ({ VpcPeeringConnectionId: p.id,
        RequesterVpcInfo: { VpcId: p.vpc, Region: p.region }, AccepterVpcInfo: { VpcId: ROUTER_VPC, Region: ROUTER_REGION } })) };
    }
    if (`${svc} ${command}` === 'autoscaling describe-auto-scaling-instances') {
      return { AutoScalingInstances: [{ InstanceId: arg('--instance-ids'), AutoScalingGroupName: ROUTER_ASG }] };
    }
    if (`${svc} ${command}` === 'autoscaling describe-auto-scaling-groups') {
      const names = listArg(args, '--auto-scaling-group-names');
      if (!args.includes('--auto-scaling-group-names') || args.includes('--filters')) throw new Error('describe by registered names only');
      if (names.length < 1 || names.length > ASG_NAMES_LIMIT) throw new Error(`ValidationError: 1..${ASG_NAMES_LIMIT} names`);
      if (names.includes(ROUTER_ASG)) {
        return { AutoScalingGroups: [{ AutoScalingGroupName: ROUTER_ASG,
          Instances: world.routers.map(id => ({ InstanceId: id, LifecycleState: 'InService' })) }] };
      }
      return { AutoScalingGroups: (world.groups[region] ?? []).filter(g => names.includes(g.name)).map(asgJson) };
    }
    if (`${svc} ${command}` === 's3api put-object' && !args.includes('--body')) { // a drain marker
      world.objects.add(arg('--key'));
      return { ETag: '"marker"' };
    }
    if (`${svc} ${command}` === 's3api list-objects-v2') {
      return { Contents: [...world.objects].filter(key => key.startsWith(arg('--prefix'))).map(Key => ({ Key })) };
    }
    if (svc === 'autoscaling') return {}; // set-instance-protection, update-auto-scaling-group, complete-lifecycle-action
    throw new Error(`unexpected AWS call ${key}`);
  };
}

// Every group of every region registered for its service.
export const poolsFor = groups => ({
  version: 1,
  pools: Object.entries(groups).flatMap(([region, list]) => list.map(g => ({ region, asg: g.name, service: g.service }))),
});

export const regionsDoc = (regions = [{ region: ROUTER_REGION, priority: 0 }]) => ({ version: 1, regions });

// world.params holds the config documents by name (services.json, regions.json, pools.json).
// pools defaults to every group in `groups`.
export const worldFor = ({ services = servicesDoc(), regions = [{ region: ROUTER_REGION, priority: 0 }], groups = {},
  pools, peerings = [] } = {}) => ({
  params: { 'services.json': JSON.stringify(services), 'regions.json': JSON.stringify(regionsDoc(regions)),
    'pools.json': JSON.stringify(pools ?? poolsFor(groups)) },
  groups, peerings,
});

// The config store over world.params. Each write bumps the document's ETag; a write with a stale ETag
// fails like S3's If-Match. world.fail['store write <name>'] makes a write fail.
export function fakeStore(world) {
  world.fail ??= {};
  world.etags ??= {};
  world.storeCalls ??= [];
  const etagOf = name => world.etags[name] ?? '"1"';
  return {
    async read(name) {
      world.storeCalls.push(['read', name]);
      const text = world.params[name];
      if (text == null) throw Object.assign(new Error('NoSuchKey'), { stderr: `NoSuchKey: ${name}` });
      return { text, etag: etagOf(name) };
    },
    async write(name, text, etag) {
      world.storeCalls.push(['write', name, text, etag]);
      if (world.fail[`store write ${name}`]) throw world.fail[`store write ${name}`];
      if (etag !== etagOf(name)) throw Object.assign(new Error('PreconditionFailed'), { stderr: 'PreconditionFailed' });
      world.params[name] = text;
      world.etags[name] = `"${Number(etagOf(name).replaceAll('"', '')) + 1}"`;
      return world.etags[name];
    },
  };
}

// Routing tests run as a signed-in user; auth.test.js covers real Cognito token checks.
export const SIGNED_IN = {
  publicConfig: () => ({ region: 'ap-south-1', user_pool_id: 'pool', client_id: 'client' }),
  verify: async () => ({ email: 'test@example.com', exp: Date.now() / 1000 + 3600 }),
  authenticate: async () => ({ email: 'test@example.com' }),
};

export async function startRouter(world, options = {}) {
  const aws = fakeAws(world);
  const store = fakeStore(world);
  const services = await ServicesStore.load(store);
  const regions = await readRegions(store);
  const pools = await readPools(store, { regions: regions.map(r => r.region), services: services.names() });
  const router = createRouter({
    services, auth: SIGNED_IN, aws, store, routerRegion: ROUTER_REGION, routerVpcId: ROUTER_VPC, regions, pools, eventKey: EVENT_KEY,
    routerGroup: new RouterGroup({ aws, region: ROUTER_REGION, instanceId: ROUTER_ID }),
    markers: new DrainMarkers({ aws, region: ROUTER_REGION, bucket: 'artifacts', prefix: DRAIN_PREFIX }),
    token: TOKEN, random: () => 0, rescanDebounceMs: 10, drain: { drainTimeoutMs: 2000, drainPollMs: 10 }, ...options,
  });
  await router.start();
  router.server.listen(0, '127.0.0.1');
  await once(router.server, 'listening');
  router.base = `http://127.0.0.1:${router.server.address().port}`;
  router.world = world;
  return router;
}

// Fake machines on 127.0.0.2, 127.0.0.3, ... sharing one port, which every service in the doc uses.
async function machinesOnOnePort(behaviors) {
  const first = await fakeMachine(behaviors[0], { host: '127.0.0.2' });
  const rest = await Promise.all(behaviors.slice(1).map((b, i) => fakeMachine(b, { host: `127.0.0.${i + 3}`, port: first.port })));
  return [first, ...rest];
}

// A router with one ASG per fake machine in the router region (same VPC), all healthy after start.
export async function routerWithMachines(behaviors, { cleanup, services = servicesDoc(), routerOptions } = {}) {
  const machines = await machinesOnOnePort(behaviors);
  machines.forEach(m => cleanup.push(m.close));
  const doc = { ...services, services: services.services.map(s => ({ ...s, port: machines[0].port })) };
  const groups = { [ROUTER_REGION]: machines.map((m, i) =>
    group(`vox-mumbai-tts-voxcpm-${i}`, [member({ ip: m.host })], { service: doc.services[0].name })) };
  const router = await startRouter(worldFor({ groups, services: doc }), routerOptions);
  cleanup.push(router.stop);
  return { machines, router };
}

export async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('condition not met in time');
}

export const json = async response => (await response.json()).data;
