// Scale-in drain across every router. A machine enters the drain when the router gets its
// 'EC2 Instance-terminate Lifecycle Action' event or sees it in Terminating:Wait on a scan (routers that
// did not get the event find it within one scan). Each router stops new streams to it, waits until its
// own streams finish (or DRAIN_TIMEOUT_MS passes), then writes its drain marker. Once every in-service
// router has a marker, one of them completes the router-drain hook with CONTINUE by instance ID. If a
// router dies the group drops it from the in-service list; the hook heartbeat (CONTINUE) is the backstop.
import { awsErrorText } from '../aws.js';
import * as config from '../config.js';

export class EventError extends Error {}

const INSTANCE_ID_PATTERN = /^i-[0-9a-f]{8,17}$/;
const TERMINATING_WAIT = 'Terminating:Wait';
const NO_ACTIVE_ACTION = /No active Lifecycle Action found/i;
const requireText = (value, field) => {
  if (typeof value !== 'string' || !value) throw new EventError(`${field} is required`);
  return value;
};

// Shape checks only; the region is checked against the registry by the caller.
export function parseFleetEvent(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new EventError('body must be an EventBridge event object');
  if (body.source !== config.EVENT_SOURCE) throw new EventError(`source must be ${config.EVENT_SOURCE}`);
  const detailType = body['detail-type'];
  if (!config.EVENT_DETAIL_TYPES.includes(detailType)) throw new EventError(`detail-type must be one of: ${config.EVENT_DETAIL_TYPES.join(', ')}`);
  if (typeof body.region !== 'string' || !config.REGION_PATTERN.test(body.region)) throw new EventError('region must be an AWS region name');
  const detail = body.detail;
  if (!detail || typeof detail !== 'object') throw new EventError('detail is required');
  const asg = requireText(detail.AutoScalingGroupName, 'detail.AutoScalingGroupName');
  const instanceId = detail.EC2InstanceId;
  // A failed launch may carry no instance id; every other detail-type names one.
  const instanceOptional = detailType === config.LAUNCH_UNSUCCESSFUL_TYPE && (instanceId === '' || instanceId == null);
  if (!instanceOptional && (typeof instanceId !== 'string' || !INSTANCE_ID_PATTERN.test(instanceId))) {
    throw new EventError('detail.EC2InstanceId must be an EC2 instance id');
  }
  const event = { region: body.region, detailType, asg, instanceId: instanceId || null, hookName: null };
  if (detailType === config.LIFECYCLE_ACTION_TYPE) event.hookName = requireText(detail.LifecycleHookName, 'detail.LifecycleHookName');
  return event;
}

// Drain markers in S3 (ROUTER_DRAIN_URI): <prefix>/<machine instance id>/<router instance id>, empty objects.
export class DrainMarkers {
  constructor({ aws, region, bucket, prefix }) {
    Object.assign(this, { aws, region, bucket, prefix });
  }

  key(instanceId, routerId = '') { return `${this.prefix}/${instanceId}/${routerId}`; }

  async mark(instanceId, routerId) {
    await this.aws(this.region, 's3api', 'put-object', '--bucket', this.bucket, '--key', this.key(instanceId, routerId));
  }

  async routers(instanceId) {
    const result = await this.aws(this.region, 's3api', 'list-objects-v2', '--bucket', this.bucket, '--prefix', this.key(instanceId));
    return (result?.Contents ?? []).map(o => o.Key.split('/').pop()).filter(Boolean);
  }
}

export class DrainCoordinator {
  // routerGroup: { instanceId, members }. markers: a DrainMarkers.
  constructor({ aws, pool, routerGroup, markers, drainTimeoutMs = config.DRAIN_TIMEOUT_MS, drainPollMs = config.DRAIN_POLL_MS,
    now = () => Date.now() }) {
    Object.assign(this, { aws, pool, routerGroup, markers, drainTimeoutMs, drainPollMs, now });
    this.pending = new Map();   // machine id -> { region, asg, instanceId, hookName, since, marked }
    this.finished = new Map();  // machine id -> result, oldest first, at most DRAINS_REMEMBERED
    this.timer = null;
    this.ticking = null;
  }

  // From an event or a scan. Returns 'started' or 'duplicate'.
  add({ region, asg, instanceId, hookName = config.DRAIN_HOOK_NAME }) {
    const id = `${region}/${instanceId}`;
    if (this.pending.has(id) || this.finished.has(id)) return 'duplicate';
    const machine = this.pool.byId(id);
    if (machine) machine.draining = true;
    this.pending.set(id, { region, asg, instanceId, hookName, since: this.now(), marked: false });
    return 'started';
  }

  // After a region scan: every machine waiting on a terminate hook joins the drain.
  noteScan(machines) {
    for (const m of machines) {
      if (m.lifecycle === TERMINATING_WAIT) this.add({ region: m.region, asg: m.asg, instanceId: m.instanceId });
    }
  }

  start() {
    this.timer ??= setInterval(() => void this.tick(), this.drainPollMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  // One pass at a time; drains run in parallel within it.
  tick() {
    this.ticking ??= Promise.all([...this.pending.entries()].map(([id, drain]) => this.step(id, drain)))
      .finally(() => { this.ticking = null; });
    return this.ticking;
  }

  async step(id, drain) {
    const machine = this.pool.byId(id);
    const waited = this.now() - drain.since;
    if (machine && machine.active > 0 && waited < this.drainTimeoutMs) return;
    try {
      if (!drain.marked) {
        await this.markers.mark(drain.instanceId, this.routerGroup.instanceId);
        drain.marked = true;
        config.log('INFO', 'drain marked', { machine: id, active_left: machine?.active ?? 0, waited_ms: waited });
      }
      const done = new Set(await this.markers.routers(drain.instanceId));
      const waitingOn = this.routerGroup.members.filter(r => !done.has(r));
      if (waitingOn.length) return;
      await this.aws(drain.region, 'autoscaling', 'complete-lifecycle-action', '--lifecycle-hook-name', drain.hookName,
        '--auto-scaling-group-name', drain.asg, '--lifecycle-action-result', 'CONTINUE', '--instance-id', drain.instanceId);
      this.finish(id, { completed: true });
    } catch (error) {
      const text = awsErrorText(error);
      // Another router completed it first, or the heartbeat already continued it.
      if (NO_ACTIVE_ACTION.test(text)) return this.finish(id, { completed: false, reason: 'no active lifecycle action' });
      config.log('WARN', 'drain step failed', { machine: id, error: text });
    }
  }

  finish(id, result) {
    this.pending.delete(id);
    this.finished.set(id, result);
    if (this.finished.size > config.DRAINS_REMEMBERED) this.finished.delete(this.finished.keys().next().value);
    config.log('INFO', 'drain finished', { machine: id, ...result });
  }

  snapshot() {
    return [...this.pending.entries()].map(([id, d]) => ({ machine: id, asg: d.asg, marked: d.marked, since_ms: this.now() - d.since }));
  }
}
