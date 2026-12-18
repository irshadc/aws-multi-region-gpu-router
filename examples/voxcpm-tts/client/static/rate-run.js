// Load run (send / fill) results: progress, throughput and p50 / p95 / p99 against the run targets.
import { esc } from '/js/format.js';

export const MODE_LABELS = { send: 'Send (benchmark)', fill: 'Fill (production style)' };
const num = (value, digits = 0) => (value == null ? '—' : value.toFixed(digits));
// Router mid steps (STEP_FIELDS in rate-load.js), in the order they happen.
export const STEP_LABELS = {
  queue_ms: 'Queue (wait for a free slot)', select_ms: 'Select machine', failover_ms: 'Failover (failed attempts)',
  connect_ms: 'Connect to machine', upstream_headers_ms: 'Machine response headers', upstream_ttfb_ms: 'GPU first audio byte',
  first_byte_ms: 'Router first byte to client', stream_ms: 'Stream (first to last byte)', total_ms: 'Total (last byte)',
};

// steps: optional <tbody> for the mid-step table.
export function createRateRun({ panel, title, stats, rows, steps = null }) {
  function render(run) {
    panel.hidden = !run;
    if (!run) return;
    title.textContent = `${MODE_LABELS[run.mode] ?? run.mode} · ${run.rate} req/s · ${run.phase} · ${num(run.elapsed_s, 0)} s`;
    const stat = (label, value, cls = '') => `<div class="stat ${cls}">${esc(label)}<strong>${esc(value)}</strong></div>`;
    const verdict = run.completed + run.failed === 0 ? '—' : run.passed ? 'Pass' : 'Fail';
    const recent = `/ s (${run.rate_window_s} s)`;
    stats.innerHTML = [
      stat('Sent', run.sent),
      stat(`Sent ${recent}`, num(run.sent_per_s, 2)),
      stat('In flight', run.in_flight),
      ...(run.mode === 'fill' ? [stat('Backlog', run.backlog), stat('Dropped', run.dropped, run.dropped ? 'bad' : '')] : []),
      stat('Completed', run.completed),
      stat(`Completed ${recent}`, num(run.completed_per_s, 2)),
      stat('Failed', run.failed, run.failed ? 'bad' : ''),
      stat('Audio mean s', num(run.audio_s_mean, 2)),
      stat('Chars mean', num(run.chars_mean)),
      stat('Targets', verdict, verdict === 'Pass' ? 'ok' : verdict === 'Fail' ? 'bad' : ''),
    ].join('');
    const t = run.targets;
    const line = (label, metric, digits, target, limit) => {
      const miss = limit != null && metric.p99 != null && metric.p99 >= limit;
      return `<tr><td>${esc(label)}</td><td>${num(metric.p50, digits)}</td><td>${num(metric.p95, digits)}</td>`
        + `<td class="${limit == null ? '' : miss ? 'bad' : 'ok'}"><strong>${num(metric.p99, digits)}</strong></td><td>${esc(target)}</td></tr>`;
    };
    rows.innerHTML = [
      line('TTFB ms (router first byte)', run.ttfb_ms, 0, `p99 < ${t.ttfb_p99_ms}`, t.ttfb_p99_ms),
      line('GPU TTFB ms', run.gpu_ttfb_ms, 0, '—'),
      line('Latency ms (last byte)', run.latency_ms, 0, '—'),
      line('RTF', run.rtf, 3, `p99 < ${t.rtf_p99}`, t.rtf_p99),
      line('Continuation RTF', run.rtf_continuation, 3, '—'),
    ].join('');
    if (steps) {
      steps.innerHTML = Object.entries(STEP_LABELS).map(([field, label]) => {
        const s = run.steps?.[field] ?? {};
        return `<tr><td>${esc(label)}</td><td>${num(s.p50, 1)}</td><td>${num(s.p95, 1)}</td><td>${num(s.p99, 1)}</td></tr>`;
      }).join('');
    }
  }
  return { render };
}
