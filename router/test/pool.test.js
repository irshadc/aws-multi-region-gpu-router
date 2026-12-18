import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import * as config from '../src/config.js';
import { Machine } from '../src/core/machine.js';
import { MachinePool, NoCapacity } from '../src/core/pool.js';
import { probeMachine } from '../src/core/probe.js';
import { percentile, RollingStats } from '../src/stats.js';
import { fakeMachine } from './helpers.js';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

const PRIORITY = { 'ap-south-1': 0, 'eu-central-1': 20, 'us-east-2': 30, 'us-east-1': 40 };
const servicesWith = (svc = {}) => {
  const doc = { name: 'svc', maxPerMachine: 128, limits: {}, ...svc };
  return { service: name => (name === doc.name ? doc : null), limit: (name, type) => (name === doc.name ? doc.limits[type] : undefined) };
};
const spec = (id, region, overrides = {}) => ({ id, service: 'svc', region, priority: PRIORITY[region], instanceType: 't.x',
  ip: '127.0.0.1', port: 9, health: '/ready', reachable: true, transport: 'local-vpc', lifecycle: 'InService', ...overrides });

// A pool whose machines are healthy with the given limit per machine and active streams.
function poolOf(entries, { target, random } = {}) {
  const limits = Object.fromEntries(entries.map(([id, , limit]) => [`t.${id}`, limit]));
  const pool = new MachinePool({ services: servicesWith({ limits, firstByteTargetMs: target }), random });
  for (const [id, region, , active = 0] of entries) {
    pool.syncRegion(region, [...pool.machines.filter(m => m.region === region).map(m => m.spec), spec(id, region, { instanceType: `t.${id}` })]);
    const m = pool.byId(id);
    m.health = 'healthy';
    m.active = active;
  }
  return pool;
}

test('percentile uses nearest rank and rolling stats keep the window', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5, 1, 3, 2, 4], 50), 3);
  const stats = new RollingStats(2);
  for (const v of [10, 20, 30]) stats.add({ total_ms: v });
  assert.deepEqual(stats.summary().total_ms, { p50: 20, p95: 30, p99: 30, n: 2 });
});

test('pick prefers the higher-priority region, spills when full, and only within the service', () => {
  const pool = poolOf([['us', 'us-east-2', 40], ['fra', 'eu-central-1', 25, 20]]);
  assert.equal(pool.pick('svc', new Set()).id, 'fra');
  pool.byId('fra').active = 25;
  assert.equal(pool.pick('svc', new Set()).id, 'us');
  assert.equal(pool.pick('svc', new Set(['us'])), null);
  assert.equal(pool.pick('other', new Set()), null);
});

test('pick takes the less-loaded of two random machines', () => {
  const pool = poolOf([['a', 'eu-central-1', 40, 30], ['b', 'eu-central-1', 25, 5]], { random: () => 0 });
  assert.equal(pool.pick('svc', new Set()).id, 'b');
});

test('probing, unhealthy, draining, not peered and no-limit machines are never picked', () => {
  const pool = poolOf([['a', 'eu-central-1', 4]]);
  const a = pool.byId('a');
  for (const change of [m => { m.health = 'probing'; }, m => { m.health = 'unhealthy'; }, m => { m.draining = true; },
    m => { m.spec.reachable = false; }, m => { m.limit = null; }]) {
    const saved = { health: a.health, draining: a.draining, reachable: a.spec.reachable, limit: a.limit };
    change(a);
    assert.equal(pool.pick('svc', new Set()), null);
    Object.assign(a, { health: saved.health, draining: saved.draining, limit: saved.limit });
    a.spec.reachable = saved.reachable;
  }
  assert.equal(pool.pick('svc', new Set()).id, 'a');
});

test('acquire queues until a slot is released, then times out when none frees', async () => {
  const pool = poolOf([['a', 'eu-central-1', 1]]);
  const a = pool.byId('a');
  assert.equal((await pool.acquire('svc', new Set(), 100)).machine, a);
  const waiting = pool.acquire('svc', new Set(), 1000);
  assert.equal(pool.queued(), 1);
  pool.release(a);
  assert.equal((await waiting).machine, a);
  await assert.rejects(pool.acquire('svc', new Set(), 20), NoCapacity);
  assert.equal(pool.queued(), 0);
});

test('adjustCaps follows the service first-byte target and does nothing without one', () => {
  const changes = [];
  const pool = poolOf([['a', 'eu-central-1', 10]], { target: 300 });
  pool.onCapChange = c => changes.push(c);
  const a = pool.byId('a');
  a.rttSamples = [100];
  a.ttfbWindow = new Array(config.CAP_MIN_SAMPLES).fill(450);
  pool.adjustCaps();
  assert.equal(a.cap, 9);
  a.ttfbWindow = new Array(config.CAP_MIN_SAMPLES).fill(200);
  pool.adjustCaps();
  assert.equal(a.cap, 10);
  a.ttfbWindow = new Array(config.CAP_MIN_SAMPLES).fill(200);
  pool.adjustCaps();
  assert.equal(a.cap, 10, 'never above the limit');
  assert.equal(changes.length, 2);
  const plain = poolOf([['b', 'eu-central-1', 10]]);
  const b = plain.byId('b');
  b.ttfbWindow = new Array(config.CAP_MIN_SAMPLES).fill(99999);
  plain.adjustCaps();
  assert.equal(b.cap, 10, 'no firstByteTargetMs: no adaptive lowering');
  assert.equal(b.isOverTarget(performance.now()), false);
});

test('steering skips a machine over target while another has a free slot', () => {
  const pool = poolOf([['ohio', 'us-east-2', 40, 5], ['va', 'us-east-1', 25]], { target: 300 });
  const now = performance.now();
  for (let i = 0; i < config.STEER_MIN_SAMPLES; i += 1) pool.byId('ohio').recordTtfb(3000, now);
  assert.equal(pool.pick('svc', new Set()).id, 'va');
  pool.byId('va').active = 25;
  assert.equal(pool.pick('svc', new Set()).id, 'ohio', 'still used when nothing else is free');
});

test('a lower limit applies at once; a higher one is reached through adjustCaps when a target is set', () => {
  const svc = { name: 'svc', maxPerMachine: 128, firstByteTargetMs: 300, limits: { 't.x': 10 } };
  const pool = new MachinePool({ services: servicesWith(svc) });
  pool.syncRegion('eu-central-1', [spec('a', 'eu-central-1')]);
  const a = pool.byId('a');
  assert.equal(a.cap, 10, 'a new machine starts at its limit');
  svc.limits['t.x'] = 4;
  pool.applyLimits();
  assert.equal(a.cap, 4);
  svc.limits['t.x'] = 8;
  pool.applyLimits();
  assert.deepEqual([a.limit, a.cap], [8, 4]);
});

test('probe: probing until the first 2xx, unhealthy after repeated failures, back to healthy on 2xx', async () => {
  const fake = await fakeMachine({ ready: 503 });
  cleanup.push(fake.close);
  const m = new Machine(spec('p', 'eu-central-1', { port: fake.port }), { 'x-upstream-token': 't' });
  cleanup.push(() => m.agent.destroy());
  await probeMachine(m);
  assert.deepEqual([m.health, m.lastError], ['probing', 'health status 503']);
  fake.state.behavior.ready = 204;
  assert.equal(await probeMachine(m), true);
  assert.equal(m.health, 'healthy');
  fake.state.behavior.ready = 500;
  await probeMachine(m);
  assert.equal(m.health, 'healthy', 'one failure is tolerated');
  await probeMachine(m);
  assert.equal(m.health, 'unhealthy');
  fake.state.behavior.ready = 200;
  await probeMachine(m);
  assert.equal(m.health, 'healthy');
});

test('probes use the machine port and health path; not peered machines are never probed', async () => {
  const fake = await fakeMachine({ healthPath: '/custom/health' });
  cleanup.push(fake.close);
  const pool = new MachinePool({ services: servicesWith({ limits: { 't.x': 2 } }) });
  pool.syncRegion('eu-central-1', [spec('a', 'eu-central-1', { port: fake.port, health: '/custom/health' }),
    spec('b', 'eu-central-1', { port: fake.port, reachable: false, transport: null })]);
  await pool.probeOnce();
  assert.equal(pool.byId('a').state(), 'healthy');
  assert.equal(pool.byId('b').state(), 'not peered');
  assert.equal(pool.byId('b').heartbeatMs, null);
  pool.close();
});

test('an ASG member in Terminating lifecycle is shown draining', () => {
  const pool = new MachinePool({ services: servicesWith({ limits: { 't.x': 2 } }) });
  pool.syncRegion('eu-central-1', [spec('a', 'eu-central-1')]);
  pool.syncRegion('eu-central-1', [spec('a', 'eu-central-1', { lifecycle: 'Terminating:Wait' })]);
  assert.equal(pool.byId('a').state(), 'draining');
  pool.close();
});

test('freeSlots counts open slots of one service; onSlotFree fires after queued requests are served', async () => {
  const pool = poolOf([['a', 'eu-central-1', 2, 1], ['b', 'us-east-2', 3, 3]]);
  assert.equal(pool.freeSlots('svc'), 1);
  assert.equal(pool.freeSlots('other'), 0);
  pool.byId('a').health = 'unhealthy';
  assert.equal(pool.freeSlots('svc'), 0, 'machines that take no traffic add no slots');
  pool.byId('a').health = 'healthy';
  pool.byId('a').active = 2;
  const queued = pool.acquire('svc', new Set(), 1000);
  const seen = [];
  const unsubscribe = pool.onSlotFree(() => seen.push(pool.freeSlots('svc')));
  pool.release(pool.byId('b'));
  assert.equal((await queued).machine.id, 'b', 'the queued request takes the freed slot first');
  assert.deepEqual(seen, [0]);
  unsubscribe();
  pool.release(pool.byId('b'));
  assert.deepEqual(seen, [0], 'no calls after unsubscribe');
});
