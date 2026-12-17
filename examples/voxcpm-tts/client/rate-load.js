// Open-loop runs: `rate` new requests every second for `durationS` seconds, then the in-flight ones
// drain. A request never waits for earlier ones.
//   burst: all `rate` requests start together at each second boundary.
//   paced: the same `rate` per second, spread evenly (one every 1000 / rate ms).
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

export const RATE_MODES = ['burst', 'paced'];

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

// results: [{ ok, cancelled, chars, audioS, firstByteMs, gpuTtfbMs, totalMs }]. TTFB = first audio byte,
// latency = last byte, RTF = latency / audio, continuation RTF = (latency - TTFB) / audio.
export function summarize(results, wallS) {
  const counted = results.filter(r => !r.cancelled);
  const ok = counted.filter(r => r.ok);
  const values = f => ok.map(f).filter(v => v != null && Number.isFinite(v));
  const withAudio = ok.filter(r => r.audioS > 0);
  const ttfb = spread(values(r => r.firstByteMs), 0);
  const rtf = spread(withAudio.map(r => r.totalMs / 1000 / r.audioS), 3);
  return {
    completed: ok.length,
    failed: counted.length - ok.length,
    wall_s: round(wallS, 1),
    completed_per_s: wallS > 0 ? round(ok.length / wallS, 2) : null,
    ttfb_ms: ttfb,
    gpu_ttfb_ms: spread(values(r => r.gpuTtfbMs), 0),
    latency_ms: spread(values(r => r.totalMs), 0),
    rtf,
    rtf_continuation: spread(withAudio.map(r => (r.totalMs - r.firstByteMs) / 1000 / r.audioS), 3),
    audio_s_mean: round(mean(withAudio.map(r => r.audioS)), 2),
    chars_mean: round(mean(ok.map(r => r.chars)), 0),
    // Router mid steps of completed requests, in request order (see STEP_FIELDS).
    steps: Object.fromEntries(STEP_FIELDS.map(f => [f, spread(values(r => r.timings?.[f]), 1)])),
    passed: ok.length > 0 && counted.length === ok.length
      && ttfb.p99 < TARGET_TTFB_P99_MS && rtf.p99 != null && rtf.p99 < TARGET_RTF_P99,
  };
}

export class RateRun {
  // send(index) -> Promise<result>; it must settle (cancel() makes in-flight requests settle early).
  constructor(send, { mode, rate, durationS }, { now = () => performance.now(), wait = sleep } = {}) {
    Object.assign(this, { send, mode, rate, durationS, now, wait });
    this.results = [];
    this.pending = new Set();
    this.sent = 0;
    this.phase = 'sending';
    this.stopped = false;
    this.startedAt = null;
    this.endedAt = null;
    this.cached = null;
  }

  // Resolves when every request has settled.
  async start() {
    this.startedAt = this.now();
    for (let sec = 0; sec < this.durationS && !this.stopped; sec += 1) {
      for (let slot = 0; slot < this.rate && !this.stopped; slot += 1) {
        const dueMs = sec * 1000 + (this.mode === 'paced' ? (slot * 1000) / this.rate : 0);
        const delay = this.startedAt + dueMs - this.now();
        if (delay > 0) await this.wait(delay);
        if (!this.stopped) this.launch(sec * this.rate + slot);
      }
    }
    if (!this.stopped) this.phase = 'draining';
    await Promise.all(this.pending);
    this.endedAt = this.now();
    if (!this.stopped) this.phase = 'done';
  }

  launch(index) {
    this.sent += 1;
    const request = this.send(index).then(result => this.results.push(result), error => {
      this.results.push({ ok: false, cancelled: false, error: String(error) });
    }).finally(() => this.pending.delete(request));
    this.pending.add(request);
  }

  stop() {
    this.stopped = true;
    this.phase = 'stopped';
  }

  status() {
    const wallS = ((this.endedAt ?? this.now()) - this.startedAt) / 1000;
    // Percentiles sort every result, so they are recomputed only when another request has finished.
    if (this.cached?.count !== this.results.length) {
      this.cached = { count: this.results.length, summary: summarize(this.results, wallS) };
    }
    const { completed } = this.cached.summary;
    return {
      mode: this.mode, rate: this.rate, duration_s: this.durationS, phase: this.phase,
      sent: this.sent, in_flight: this.pending.size, scheduled: this.rate * this.durationS,
      ...this.cached.summary,
      wall_s: round(wallS, 1), completed_per_s: wallS > 0 ? round(completed / wallS, 2) : null,
      targets: { ttfb_p99_ms: TARGET_TTFB_P99_MS, rtf_p99: TARGET_RTF_P99 },
    };
  }
}
