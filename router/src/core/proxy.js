// Pass-through proxy: pick a machine of the service, send the request unchanged to
// http://<ip>:<port><path>, and hand back the upstream response as an Exchange.
// Failover: a connect error, or a 5xx while the body can still be replayed, tries one more machine.
// A 4xx is returned to the client as-is (another machine would reject it too).
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import * as config from '../config.js';
import { nowMs } from '../events.js';
import { elapsedMs, Exchange, isRejected, isSuccess, statusError } from './exchange.js';
import { requestHeadersForUpstream } from './headers.js';
import { NoCapacity } from './pool.js';

export class RoutingError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'CONNECT_TIMEOUT']);

class RecentRequests {
  constructor(size) {
    this.size = size;
    this.items = new Map();
  }

  put(record) {
    this.items.delete(record.id);
    this.items.set(record.id, record);
    if (this.items.size > this.size) this.items.delete(this.items.keys().next().value);
  }

  get(id) { return this.items.get(id); }
}

// A Buffer (or no body) can be sent again on failover; a client stream only until its first byte left.
function bodySource(body, headers) {
  if (body == null || Buffer.isBuffer(body)) {
    return { replayable: () => true, length: body?.length ?? 0, send: request => request.end(body ?? undefined) };
  }
  if (headers['content-length'] === '0' || (headers['content-length'] == null && headers['transfer-encoding'] == null)) {
    body.resume();
    return { replayable: () => true, length: 0, send: request => request.end() };
  }
  let started = false;
  return {
    replayable: () => !started,
    length: null,
    send: request => {
      started = true;
      const abort = () => request.destroy(Object.assign(new Error('client aborted'), { code: 'CLIENT_ABORTED' }));
      if (body.destroyed && !body.complete) return abort();
      body.once('close', () => { if (!body.complete) abort(); });
      body.pipe(request);
    },
  };
}

function newRecord({ id, service, source, method, path, meta }) {
  return {
    id, service, source, method, path, ...meta, region: null, machine: null, instance_type: null, status: null,
    attempts: 0, bytes: 0, error: null, outcome: null,
    timings: {
      queue_ms: 0, select_ms: null, failover_ms: 0, connect_ms: null, upstream_headers_ms: null,
      upstream_ttfb_ms: null, first_byte_ms: null, stream_ms: null, total_ms: null,
    },
  };
}

// Resolves once response headers arrive. The body is sent only after the TCP connect, so a connect
// failure leaves a streamed body unread and the request can fail over. connect_ms is 0 on a reused socket.
function sendUpstream(machine, target, body, timings) {
  return new Promise((resolve, reject) => {
    const headers = { ...requestHeadersForUpstream(target.headers, machine.headers) };
    if (body.length != null) headers['content-length'] = String(body.length);
    const request = http.request({ host: machine.spec.ip, port: machine.spec.port, path: target.path,
      method: target.method, headers, agent: machine.agent });
    request.setTimeout(config.UPSTREAM_IDLE_TIMEOUT_MS,
      () => request.destroy(Object.assign(new Error('idle'), { code: 'UPSTREAM_TIMEOUT' })));
    request.on('socket', socket => {
      timings.connect_ms = 0;
      if (!socket.connecting) return body.send(request);
      const started = performance.now();
      const timer = setTimeout(() => request.destroy(Object.assign(new Error('connect'), { code: 'CONNECT_TIMEOUT' })),
        config.UPSTREAM_CONNECT_TIMEOUT_MS);
      socket.once('connect', () => {
        clearTimeout(timer);
        timings.connect_ms = elapsedMs(started, performance.now());
        body.send(request);
      });
      socket.once('close', () => clearTimeout(timer));
    });
    request.on('response', resolve);
    request.on('error', reject);
  });
}

export class Proxy {
  constructor(pool, bus) {
    this.pool = pool;
    this.bus = bus;
    this.recent = new RecentRequests(config.RECENT_REQUESTS);
    this.totals = { completed: 0, failed: 0, cancelled: 0 };
  }

  emit(stage, record, extra = {}) {
    this.bus.publish({ type: 'request', stage, t: nowMs(), ...record, timings: { ...record.timings }, ...extra });
  }

  // target: { service, path (with query), method, headers, body: Buffer | Readable | null, source, id, meta }
  async forward(target) {
    const t0 = performance.now();
    const record = newRecord(target);
    const body = bodySource(target.body, target.headers);
    const tried = new Set();
    let failedAttemptMs = 0;
    let lastError = 'no_healthy_machine';
    while (record.attempts < config.MAX_ATTEMPTS) {
      const acquired = await this.acquire(target.service, tried, t0, record);
      if (!acquired) break;
      const { machine } = acquired;
      record.timings.failover_ms = Math.round(failedAttemptMs * 100) / 100;
      const attemptStart = performance.now();
      const result = await this.tryMachine(machine, target, body, record, t0);
      if (result.exchange) return result.exchange;
      lastError = result.error;
      tried.add(machine.id);
      failedAttemptMs += elapsedMs(attemptStart, performance.now());
      if (!body.replayable()) break;
    }
    record.timings.total_ms = elapsedMs(t0, performance.now());
    this.finish(record, null, 'failed', lastError);
    if (!body.replayable()) throw new RoutingError(502, lastError, 'upstream failed after the request body was sent');
    throw new RoutingError(503, lastError, `no ${target.service} machine could serve the request`);
  }

  async acquire(service, tried, t0, record) {
    const waitStart = performance.now();
    const remaining = config.QUEUE_TIMEOUT_MS - (waitStart - t0);
    let acquired;
    try {
      acquired = await this.pool.acquire(service, tried, Math.max(remaining, 0));
    } catch (error) {
      if (error instanceof NoCapacity) return null;
      throw error;
    }
    const { machine, selectMs } = acquired;
    record.timings.queue_ms = Math.round((record.timings.queue_ms + elapsedMs(waitStart, performance.now())) * 100) / 100;
    record.timings.select_ms = selectMs;
    record.attempts += 1;
    Object.assign(record, { region: machine.region, machine: machine.id, instance_type: machine.spec.instanceType });
    this.emit('routed', record);
    return acquired;
  }

  async tryMachine(machine, target, body, record, t0) {
    const sendStart = performance.now();
    let response;
    try {
      response = await sendUpstream(machine, target, body, record.timings);
    } catch (error) {
      const code = error.code ?? error.name;
      if (CONNECT_ERRORS.has(code)) this.pool.markUnhealthy(machine, `connect ${code}`);
      return this.attemptFailed(machine, record, CONNECT_ERRORS.has(code) ? `upstream_connect_${code}` : `upstream_${code}`);
    }
    record.timings.upstream_headers_ms = elapsedMs(sendStart, performance.now());
    record.status = response.statusCode;
    const retry = !isSuccess(response.statusCode) && !isRejected(response.statusCode)
      && body.replayable() && record.attempts < config.MAX_ATTEMPTS;
    if (retry) {
      response.resume();
      return this.attemptFailed(machine, record, statusError(response.statusCode));
    }
    this.emit('started', record);
    return { exchange: new Exchange(this, record, machine, response, t0, sendStart) };
  }

  attemptFailed(machine, record, code) {
    machine.failures += 1;
    machine.lastError = code;
    this.pool.release(machine);
    this.emit('attempt_failed', record, { error: code });
    return { exchange: null, error: code };
  }

  finish(record, machine, outcome, error) {
    record.outcome = outcome;
    record.error = error;
    if (machine) {
      if (outcome === 'completed') this.pool.recordCompleted(machine, record.timings);
      else if (outcome === 'failed' && !isRejected(record.status)) machine.failures += 1;
      machine.bytes += record.bytes;
      this.pool.release(machine);
    }
    this.totals[outcome] += 1;
    this.recent.put(record);
    this.emit(outcome, record);
    if (outcome === 'failed') {
      config.log('WARN', 'request failed', { id: record.id, service: record.service, machine: record.machine, error });
    }
  }
}
