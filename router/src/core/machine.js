// One upstream machine: its slots, health, adaptive cap and latency samples.
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import * as config from '../config.js';
import { percentile, RollingStats } from '../stats.js';

const round2 = value => Math.round(value * 100) / 100;
const RTT_WINDOW = 30;
export const HEALTH = { probing: 'probing', healthy: 'healthy', unhealthy: 'unhealthy' };
const TERMINATING_LIFECYCLE = /^Terminating/;

export class Machine {
  // spec: from fleet discovery (id, service, region, priority, instanceId, instanceType, asg, ip, port,
  // health, transport, reachable, lifecycle, ec2State). headers: sent on every upstream request.
  constructor(spec, headers = {}) {
    this.spec = spec;
    this.headers = headers;
    // One warm keep-alive pool per machine, sized for the highest stream limit a service can have.
    this.agent = new http.Agent({
      keepAlive: true,
      maxSockets: config.MAX_PER_MACHINE_LIMIT + config.EXTRA_SOCKETS_FOR_HEARTBEAT,
      maxFreeSockets: config.MAX_PER_MACHINE_LIMIT,
    });
    this.health = HEALTH.probing; // healthy after the first 2xx probe
    this.draining = TERMINATING_LIFECYCLE.test(spec.lifecycle ?? '');
    this.retired = false;         // gone from discovery: removed once its streams finish
    this.serviceKnown = false;    // set by the pool from the services config
    this.limit = null;            // streams for this service and instance type; null = no traffic
    this.cap = 0;
    this.targetMs = null;         // the service's firstByteTargetMs; null = no adaptive lowering
    this.active = 0;
    this.completed = 0;
    this.failures = 0;
    this.bytes = 0;
    this.heartbeatFailures = 0;
    this.heartbeatMs = null;
    this.rttSamples = [];
    this.ttfbWindow = [];
    this.recentTtfb = [];         // { at, ms } within STEER_WINDOW_MS, for latency steering
    this.lastError = null;
    this.stats = new RollingStats(config.STATS_WINDOW);
  }

  get id() { return this.spec.id; }
  get region() { return this.spec.region; }
  get service() { return this.spec.service; }
  get origin() { return `http://${this.spec.ip}:${this.spec.port}`; }

  // Discovery refresh of a known machine: priority, reachability, tags and the ASG lifecycle state.
  update(spec) {
    this.spec = { ...spec };
    if (TERMINATING_LIFECYCLE.test(spec.lifecycle ?? '')) this.draining = true;
  }

  state() {
    if (!this.spec.reachable) return 'not peered';
    if (this.draining) return 'draining';
    if (!this.serviceKnown) return `unknown service ${this.service}`;
    if (this.limit == null) return `no stream limit for ${this.spec.instanceType}`;
    return this.health;
  }

  takesTraffic() {
    return this.spec.reachable && !this.draining && !this.retired && this.health === HEALTH.healthy && this.limit != null;
  }

  hasSlot() { return this.takesTraffic() && this.active < this.cap; }
  loadRatio() { return this.active / this.cap; }
  rttMs() { return percentile(this.rttSamples, 50) ?? 0; }
  ttfbTargetMs() { return this.targetMs == null ? null : this.targetMs + this.rttMs(); }

  recordTtfb(ms, now) { this.recentTtfb.push({ at: now, ms }); }

  // p95 of TTFB samples from the last STEER_WINDOW_MS, or null when there are too few to judge.
  recentTtfbP95(now) {
    const cutoff = now - config.STEER_WINDOW_MS;
    while (this.recentTtfb.length && this.recentTtfb[0].at < cutoff) this.recentTtfb.shift();
    if (this.recentTtfb.length < config.STEER_MIN_SAMPLES) return null;
    return percentile(this.recentTtfb.map(s => s.ms), 95);
  }

  isOverTarget(now) {
    const target = this.ttfbTargetMs();
    if (target == null) return false;
    const p95 = this.recentTtfbP95(now);
    return p95 != null && p95 > target;
  }

  recordHeartbeat(ms) {
    this.heartbeatMs = round2(ms);
    this.rttSamples.push(ms);
    if (this.rttSamples.length > RTT_WINDOW) this.rttSamples.shift();
  }

  snapshot() {
    const target = this.ttfbTargetMs();
    return {
      id: this.id, service: this.service, region: this.region, instance_id: this.spec.instanceId,
      instance_type: this.spec.instanceType, asg: this.spec.asg, az: this.spec.az ?? null, ip: this.spec.ip,
      port: this.spec.port, health_path: this.spec.health, transport: this.spec.transport,
      peering_id: this.spec.peeringId ?? null, lifecycle: this.spec.lifecycle ?? null, ec2_state: this.spec.ec2State ?? null,
      state: this.state(), health: this.health, draining: this.draining, retired: this.retired,
      active: this.active, cap: this.cap, limit: this.limit, completed: this.completed, failures: this.failures,
      bytes: this.bytes, heartbeat_ms: this.heartbeatMs, ttfb_target_ms: target == null ? null : Math.round(target),
      over_target: this.isOverTarget(performance.now()), last_error: this.lastError, metrics: this.stats.summary(),
    };
  }
}
