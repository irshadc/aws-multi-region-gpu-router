// Machine pool: in-memory slot counts, machine selection per service, queueing, probes and adaptive caps.
// Each router counts only its own streams and admits its share of every limit, so no shared store is needed.
import { performance } from 'node:perf_hooks';
import * as config from '../config.js';
import { percentile, RollingStats } from '../stats.js';
import { HEALTH, Machine } from './machine.js';
import { probeMachine } from './probe.js';

export class NoCapacity extends Error {}

const round2 = value => Math.round(value * 100) / 100;

export class MachinePool {
  // services: { service(name), limit(name, instanceType) } (a ServicesStore). headers: sent upstream.
  constructor({ services, headers = {}, random = Math.random, onCapChange = () => {} }) {
    this.services = services;
    this.headers = headers;
    this.random = random;
    this.onCapChange = onCapChange;
    this.machines = [];
    this.routers = 1;
    this.waiters = [];
    this.slotListeners = new Set();
    this.regionStats = new Map();
  }

  // Free slots this router may still admit for a service, on machines that take traffic.
  freeSlots(service) {
    return this.machines.filter(m => m.service === service && m.takesTraffic())
      .reduce((sum, m) => sum + Math.max(0, m.cap - m.active), 0);
  }

  // listener() runs after queued requests are served whenever a slot may have freed (a stream ended, a cap
  // rose, a machine recovered). It runs inside release(), so it must defer real work. Returns unsubscribe.
  onSlotFree(listener) {
    this.slotListeners.add(listener);
    return () => this.slotListeners.delete(listener);
  }

  // Several routers share each machine: this router admits its share of the service limit,
  // floor(limit / routers), at least 1. Set from the router group's in-service count on every scan.
  setRouterCount(count) {
    const routers = Number.isInteger(count) && count >= 1 ? count : 1;
    if (routers === this.routers) return;
    this.routers = routers;
    this.applyLimits();
  }

  // A lower limit applies at once (running streams finish). Without a first-byte target the cap is the
  // limit; with one, a higher limit is reached by adjustCaps one stream at a time.
  applyLimit(machine) {
    const service = this.services.service(machine.service);
    machine.serviceKnown = service != null;
    const full = service ? this.services.limit(machine.service, machine.spec.instanceType) ?? null : null;
    const limit = full == null ? null : Math.max(1, Math.floor(full / this.routers));
    const hadLimit = machine.limit != null;
    machine.limit = limit;
    machine.targetMs = service?.firstByteTargetMs ?? null;
    if (limit == null) machine.cap = 0;
    else if (!hadLimit || machine.targetMs == null) machine.cap = limit;
    else machine.cap = Math.min(machine.cap, limit);
  }

  applyLimits() {
    this.machines.forEach(machine => this.applyLimit(machine));
    this.wake();
  }

  byId(id) { return this.machines.find(m => m.id === id) ?? null; }

  // Applies a discovery result for one region: adds new machines (probing until their first 2xx),
  // retires missing ones, and drops retired machines once their streams finish. Returns changed ids.
  syncRegion(region, specs) {
    const changed = [];
    const wanted = new Set(specs.map(spec => spec.id));
    for (const spec of specs) {
      const existing = this.byId(spec.id);
      if (existing) {
        if (existing.retired || existing.spec.reachable !== spec.reachable) changed.push(spec.id);
        existing.retired = false;
        existing.update(spec);
        this.applyLimit(existing);
        continue;
      }
      const machine = new Machine({ ...spec }, this.headers);
      this.machines.push(machine);
      if (!this.regionStats.has(region)) this.regionStats.set(region, new RollingStats(config.STATS_WINDOW));
      this.applyLimit(machine);
      changed.push(spec.id);
    }
    for (const machine of this.machines.filter(m => m.region === region && !wanted.has(m.id) && !m.retired)) {
      machine.retired = true;
      changed.push(machine.id);
    }
    this.machines = this.machines.filter(machine => {
      const keep = !machine.retired || machine.active > 0;
      if (!keep) machine.agent.destroy();
      return keep;
    });
    return changed;
  }

  // Machines whose recent TTFB p95 is over target are skipped while any machine under target has a free slot.
  pick(service, exclude) {
    const now = performance.now();
    const open = this.machines.filter(m => m.service === service && m.hasSlot() && !exclude.has(m.id));
    const underTarget = open.filter(m => !m.isOverTarget(now));
    return this.pickByRegion(underTarget.length ? underTarget : open);
  }

  // Most preferred region; inside it, the better of two random machines by load ratio.
  pickByRegion(open) {
    let bestRank = Infinity;
    let candidates = [];
    for (const machine of open) {
      const rank = machine.spec.priority;
      if (rank < bestRank) {
        bestRank = rank;
        candidates = [machine];
      } else if (rank === bestRank) {
        candidates.push(machine);
      }
    }
    if (candidates.length <= 1) return candidates[0] ?? null;
    const first = candidates[Math.floor(this.random() * candidates.length)];
    let second = candidates[Math.floor(this.random() * (candidates.length - 1))];
    if (second === first) second = candidates[candidates.length - 1];
    return second.loadRatio() < first.loadRatio() ? second : first;
  }

  // Resolves to { machine, selectMs }. selectMs is the time spent choosing, not waiting.
  acquire(service, exclude, timeoutMs) {
    const started = performance.now();
    const machine = this.pick(service, exclude);
    if (machine) {
      machine.active += 1;
      return Promise.resolve({ machine, selectMs: round2(performance.now() - started) });
    }
    // Queue only when a machine that takes traffic could free a slot; otherwise fail now.
    const canFree = this.machines.some(m => m.service === service && m.takesTraffic() && !exclude.has(m.id));
    if (timeoutMs <= 0 || !canFree) return Promise.reject(new NoCapacity());
    return new Promise((resolve, reject) => {
      const waiter = { service, exclude, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new NoCapacity());
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  release(machine) {
    machine.active -= 1;
    this.wake();
  }

  // Serve queued requests in arrival order while slots exist.
  wake() {
    for (let index = 0; index < this.waiters.length;) {
      const waiter = this.waiters[index];
      const started = performance.now();
      const machine = this.pick(waiter.service, waiter.exclude);
      if (!machine) {
        index += 1;
        continue;
      }
      machine.active += 1;
      clearTimeout(waiter.timer);
      this.waiters.splice(index, 1);
      waiter.resolve({ machine, selectMs: round2(performance.now() - started) });
    }
    for (const listener of this.slotListeners) listener();
  }

  markUnhealthy(machine, reason) {
    machine.health = HEALTH.unhealthy;
    machine.lastError = reason;
  }

  recordCompleted(machine, timings) {
    machine.completed += 1;
    machine.stats.add(timings);
    this.regionStats.get(machine.region)?.add(timings);
    if (timings.upstream_ttfb_ms != null) {
      machine.ttfbWindow.push(timings.upstream_ttfb_ms);
      machine.recordTtfb(timings.upstream_ttfb_ms, performance.now());
    }
  }

  // Multiplicative decrease when TTFB p95 is over target, additive increase up to the stream limit.
  adjustCaps() {
    for (const machine of this.machines) {
      const target = machine.ttfbTargetMs();
      if (machine.limit == null || target == null || machine.ttfbWindow.length < config.CAP_MIN_SAMPLES) continue;
      const p95 = percentile(machine.ttfbWindow, 95);
      machine.ttfbWindow = [];
      const before = machine.cap;
      if (p95 > target) machine.cap = Math.max(config.CAP_FLOOR, Math.floor(machine.cap * config.CAP_DECREASE_FACTOR));
      else if (machine.cap < machine.limit) machine.cap = Math.min(machine.limit, machine.cap + config.CAP_INCREASE_STEP);
      if (machine.cap === before) continue;
      this.onCapChange({ machine: machine.id, from: before, to: machine.cap, ttfb_p95_ms: p95, target_ms: Math.round(target) });
      if (machine.cap > before) this.wake();
    }
  }

  // Machines the router cannot reach (not peered) are never probed.
  async probeOnce() {
    const reachable = this.machines.filter(m => m.spec.reachable && !m.retired);
    const recovered = await Promise.all(reachable.map(probeMachine));
    if (recovered.some(Boolean)) this.wake();
  }

  healthyMachines() { return this.machines.filter(m => m.takesTraffic()).map(m => m.id); }
  snapshotMachines() { return this.machines.map(machine => machine.snapshot()); }
  queued() { return this.waiters.length; }

  snapshotRegions() {
    return [...this.regionStats.entries()].map(([region, stats]) => {
      const members = this.machines.filter(m => m.region === region);
      const heartbeats = members.map(m => m.heartbeatMs).filter(v => v != null);
      return {
        region, healthy: members.some(m => m.takesTraffic()), machines: members.length,
        active: members.reduce((sum, m) => sum + m.active, 0),
        max_inflight: members.filter(m => m.takesTraffic()).reduce((sum, m) => sum + m.cap, 0),
        completed: members.reduce((sum, m) => sum + m.completed, 0),
        failures: members.reduce((sum, m) => sum + m.failures, 0),
        heartbeat_ms: heartbeats.length ? Math.min(...heartbeats) : null,
        metrics: stats.summary(),
      };
    });
  }

  close() {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new NoCapacity());
    }
    this.waiters = [];
    for (const machine of this.machines) machine.agent.destroy();
  }
}

export const upstreamHeaders = token => (token ? { [config.UPSTREAM_TOKEN_HEADER]: token } : {});
