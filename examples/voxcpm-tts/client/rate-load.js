// Open-loop load at `rate` requests per second until stopped. A request never waits for earlier ones.
//   send (benchmark): all `rate` requests start together at each second boundary, free machine or not.
//   fill (production style): each second adds `rate` requests to a backlog; one leaves the backlog as soon
//     as a machine slot is free, so requests never wait in the router queue. A backlog over
//     BACKLOG_SECONDS x rate drops its oldest requests (counted as dropped).
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

export const RATE_MODES = ['send', 'fill'];
export const BACKLOG_SECONDS = 10;
// Percentiles cover the latest completed requests (5 min at 100 req/s); counts cover the whole run.
export const SUMMARY_WINDOW = 30000;

// Nearest-rank percentile.
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

// Pass targets for a run: RTF p99 < 1 and TTFB p99 < 500 ms.
export const TARGET_TTFB_P99_MS = 500;
export const TARGET_RTF_P99 = 1;

// Router timings of one request, in the order they happen (ms from the router receiving it):
// waiting for a slot, choosing a machine, failed attempts, TCP connect, upstream response headers,
// upstream first byte, first byte to the client, streaming, total.
export const STEP_FIELDS = ['queue_ms', 'select_ms', 'failover_ms', 'connect_ms', 'upstream_headers_ms', 'upstream_ttfb_ms',
  'first_byte_ms', 'stream_ms', 'total_ms'];

const round = (value, digits) => (value == null ? null : Number(value.toFixed(digits)));
const spread = (values, digits) => ({
  p50: round(percentile(values, 50), digits), p95: round(percentile(values, 95), digits), p99: round(percentile(values, 99), digits),
});
const mean = values => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

// ok: completed results [{ chars, audioS, firstByteMs, gpuTtfbMs, totalMs, timings }]. failed: failed count.
// TTFB = first audio byte, latency = last byte, RTF = latency / audio, continuation RTF = (latency - TTFB) / audio.
export function summarize(ok, failed) {
  const values = f => ok.map(f).filter(v => v != null && Number.isFinite(v));
  const withAudio = ok.filter(r => r.audioS > 0);
  const ttfb = spread(values(r => r.firstByteMs), 0);
  const rtf = spread(withAudio.map(r => r.totalMs / 1000 / r.audioS), 3);
  return {
    ttfb_ms: ttfb,
    gpu_ttfb_ms: spread(values(r => r.gpuTtfbMs), 0),
    latency_ms: spread(values(r => r.totalMs), 0),
    rtf,
    rtf_continuation: spread(withAudio.map(r => (r.totalMs - r.firstByteMs) / 1000 / r.audioS), 3),
    audio_s_mean: round(mean(withAudio.map(r => r.audioS)), 2),
    chars_mean: round(mean(ok.map(r => r.chars)), 0),
    // Router mid steps of completed requests, in request order (see STEP_FIELDS).
    steps: Object.fromEntries(STEP_FIELDS.map(f => [f, spread(values(r => r.timings?.[f]), 1)])),
    passed: ok.length > 0 && failed === 0 && ttfb.p99 < TARGET_TTFB_P99_MS && rtf.p99 != null && rtf.p99 < TARGET_RTF_P99,
  };
}

export class RateRun {
  // send(index) -> Promise<result>; it must settle (cancel() makes in-flight requests settle early).
  // fill mode: freeSlots() -> slots free now; onSlotFree(listener) -> unsubscribe.
  constructor(send, { mode, rate }, { now = () => performance.now(), wait = sleep, freeSlots = () => 0,
    onSlotFree = () => () => {}, defer = setImmediate } = {}) {
    Object.assign(this, { send, mode, rate, now, wait, freeSlots, onSlotFree, defer });
    this.ok = [];
    this.completed = 0;
    this.failed = 0;
    this.pending = new Set();
    this.sent = 0;
    this.backlog = 0;
    this.dropped = 0;
    this.phase = 'running';
    this.stopped = false;
    this.drainQueued = false;
    this.startedAt = null;
    this.stoppedAt = null;
    this.cached = null;
  }

  // Resolves when the run is stopped and every request has settled.
  async start() {
    this.startedAt = this.now();
    const unsubscribe = this.mode === 'fill' ? this.onSlotFree(() => this.scheduleDrain()) : () => {};
    try {
      for (let sec = 0; !this.stopped; sec += 1) {
        const delay = this.startedAt + sec * 1000 - this.now();
        if (delay > 0) await this.wait(delay);
        if (this.stopped) break;
        if (this.mode === 'send') this.sendBurst();
        else this.addToBacklog();
      }
    } finally {
      unsubscribe();
    }
    await Promise.all(this.pending);
    this.phase = 'stopped';
  }

  sendBurst() {
    for (let slot = 0; slot < this.rate && !this.stopped; slot += 1) this.launch();
  }

  addToBacklog() {
    const limit = BACKLOG_SECONDS * this.rate;
    this.backlog += this.rate;
    if (this.backlog > limit) {
      this.dropped += this.backlog - limit;
      this.backlog = limit;
    }
    this.drain();
  }

  // Slot events arrive inside the router's release(); the drain runs right after it, once per batch of events.
  scheduleDrain() {
    if (this.drainQueued || this.stopped) return;
    this.drainQueued = true;
    this.defer(() => {
      this.drainQueued = false;
      this.drain();
    });
  }

  // Each send takes its slot synchronously, so freeSlots() is current on every pass.
  drain() {
    while (!this.stopped && this.backlog > 0 && this.freeSlots() > 0) {
      this.backlog -= 1;
      this.launch();
    }
  }

  launch() {
    const index = this.sent;
    this.sent += 1;
    const request = this.send(index).then(result => this.record(result), error => this.record({ ok: false, error: String(error) }))
      .finally(() => this.pending.delete(request));
    this.pending.add(request);
  }

  record(result) {
    if (result.cancelled) return;
    if (!result.ok) {
      this.failed += 1;
      return;
    }
    this.completed += 1;
    this.ok.push(result);
    if (this.ok.length > SUMMARY_WINDOW) this.ok.splice(0, this.ok.length - SUMMARY_WINDOW);
  }

  // The backlog is dropped; in-flight requests finish.
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.backlog = 0;
    this.stoppedAt = this.now();
    this.phase = 'draining';
  }

  status() {
    const elapsedS = ((this.stoppedAt ?? this.now()) - this.startedAt) / 1000;
    // Percentiles sort every result, so they are recomputed only when another request has finished.
    const settled = this.completed + this.failed;
    if (this.cached?.settled !== settled) this.cached = { settled, summary: summarize(this.ok, this.failed) };
    const perSecond = count => (elapsedS > 0 ? round(count / elapsedS, 2) : null);
    return {
      mode: this.mode, rate: this.rate, phase: this.phase, elapsed_s: round(elapsedS, 1),
      sent: this.sent, in_flight: this.pending.size, backlog: this.backlog, dropped: this.dropped,
      completed: this.completed, failed: this.failed, sent_per_s: perSecond(this.sent), completed_per_s: perSecond(this.completed),
      ...this.cached.summary,
      summary_window: SUMMARY_WINDOW,
      targets: { ttfb_p99_ms: TARGET_TTFB_P99_MS, rtf_p99: TARGET_RTF_P99 },
    };
  }
}
