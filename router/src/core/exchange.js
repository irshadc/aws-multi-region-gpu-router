// An upstream response already past its headers: relays its bytes once and finalizes the request once.
import { performance } from 'node:perf_hooks';
import { responseHeadersForClient } from './headers.js';

export const elapsedMs = (start, end) => Math.round((end - start) * 100) / 100;
export const isSuccess = status => status >= 200 && status < 300;
export const isRejected = status => status >= 400 && status < 500;

// error code recorded for a final upstream response that is not 2xx
export function statusError(status) {
  if (isSuccess(status)) return null;
  return isRejected(status) ? `upstream_rejected_${status}` : `upstream_status_${status}`;
}

export class Exchange {
  constructor(proxy, record, machine, response, t0, sendStart) {
    this.proxy = proxy;
    this.record = record;
    this.machine = machine;
    this.response = response;
    this.t0 = t0;
    this.sendStart = sendStart;
    this.firstByte = null;
    this.lastByte = null;
    this.cancelled = false;
    this.closed = false;
  }

  get status() { return this.response.statusCode; }
  get ok() { return isSuccess(this.status); }

  // Upstream headers (content-type included) minus hop-by-hop ones, plus the router's timing headers.
  headers() {
    const t = this.record.timings;
    const timing = `queue;dur=${t.queue_ms}, select;dur=${t.select_ms}, failover;dur=${t.failover_ms}, `
      + `connect;dur=${t.connect_ms}, headers;dur=${t.upstream_headers_ms}`;
    const upstream = responseHeadersForClient(this.response.headers);
    return {
      ...upstream,
      'x-router-request-id': this.record.id,
      'x-router-service': this.record.service,
      'x-router-region': this.machine.region,
      'x-router-machine': this.machine.id,
      'x-router-instance-type': this.machine.spec.instanceType,
      'x-router-attempts': String(this.record.attempts),
      'x-router-queue-ms': String(t.queue_ms),
      'x-router-select-ms': String(t.select_ms),
      'x-router-failover-ms': String(t.failover_ms),
      'x-router-connect-ms': String(t.connect_ms),
      'x-router-upstream-headers-ms': String(t.upstream_headers_ms),
      'server-timing': upstream['server-timing'] ? `${upstream['server-timing']}, ${timing}` : timing,
      'x-accel-buffering': 'no',
    };
  }

  async *chunks() {
    let finished = false;
    try {
      for await (const chunk of this.response) {
        if (chunk.length === 0) continue;
        const now = performance.now();
        if (this.firstByte === null) {
          this.firstByte = now;
          this.record.timings.upstream_ttfb_ms = elapsedMs(this.sendStart, now);
          this.record.timings.first_byte_ms = elapsedMs(this.t0, now);
          this.proxy.emit('first_byte', this.record);
        }
        this.record.bytes += chunk.length;
        yield chunk;
        this.lastByte = performance.now();
      }
      finished = true;
    } catch (error) {
      if (!this.cancelled) {
        this.close('failed', `upstream_stream_${error.code ?? error.name}`);
        throw error; // abort the client connection so a truncated body is not seen as complete
      }
    } finally {
      if (finished) this.close(this.ok ? 'completed' : 'failed', statusError(this.status));
      else this.close('cancelled', 'client_disconnected');
    }
  }

  cancel() {
    this.cancelled = true;
    this.response.destroy();
  }

  // Idempotent: the first caller decides the outcome, so a slot is released exactly once.
  close(outcome, error) {
    if (this.closed) return;
    this.closed = true;
    const end = performance.now();
    const t = this.record.timings;
    if (this.firstByte !== null) t.stream_ms = elapsedMs(this.firstByte, this.lastByte ?? end);
    t.total_ms = elapsedMs(this.t0, this.lastByte ?? end);
    this.response.destroy();
    this.proxy.finish(this.record, this.machine, outcome, error);
  }
}
