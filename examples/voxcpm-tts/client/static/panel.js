// VoxCPM2 TTS panel for the router dashboard (Benchmark tab): server-side load at N requests per second
// in send or fill mode, one request played in the browser with per-stage timings, the run summary, and
// the request configuration box (request-config.js). Mounted by the dashboard core (static/js/dashboard.js)
// when the router reports the voxcpm-tts client.
import { esc, ms } from '/js/format.js';
import { playMse, playNative, supportsMse } from './player.js';
import { createRateRun } from './rate-run.js';
import { createRequestConfig } from './request-config.js';

const MAX_RATE = 100;        // MAX_LOAD_RATE in tts-input.js
const DEFAULT_RATE = 10;
const BACKLOG_SECONDS = 10;  // BACKLOG_SECONDS in rate-load.js
const BROWSER_ROWS = 40;

const TEMPLATE = `
<section class="panel panel-wide traffic" aria-labelledby="tts-title">
  <h2 id="tts-title">VoxCPM2 TTS benchmark <span class="subtle">(service tts-voxcpm, through the generic proxy)</span></h2>
  <div class="traffic-controls">
    <label class="field"><span>Load mode</span>
      <select data-el="mode">
        <option value="send">Send (benchmark)</option>
        <option value="fill">Fill (production style)</option>
      </select>
    </label>
    <label class="field"><span>Requests per second</span>
      <input data-el="rate" type="number" min="1" max="${MAX_RATE}" step="1" value="${DEFAULT_RATE}">
    </label>
    <div class="actions">
      <button type="button" class="btn btn-primary" data-el="start">Start</button>
      <button type="button" class="btn" data-el="apply-rate" hidden>Apply rate</button>
      <button type="button" class="btn" data-el="stop" disabled>Stop</button>
    </div>
    <div class="actions actions-end">
      <button type="button" class="btn" data-el="play">Play one in browser</button>
      <button type="button" class="btn" data-el="stop-play" disabled>Stop playback</button>
    </div>
  </div>
  <p class="hint" data-el="mode-hint"></p>
  <div data-el="config"></div>
  <div class="rate-run" data-el="run" hidden>
    <h3 data-el="run-title">Load run</h3>
    <div class="stats" data-el="run-stats" aria-live="polite"></div>
    <div class="table-wrap"><table class="data">
      <thead><tr><th>Metric</th><th>p50</th><th>p95</th><th>p99</th><th>Target</th></tr></thead>
      <tbody data-el="run-rows"></tbody>
    </table></div>
    <h3>Router mid steps <span class="subtle">(ms, completed requests of this run)</span></h3>
    <div class="table-wrap"><table class="data">
      <thead><tr><th>Step</th><th>p50</th><th>p95</th><th>p99</th></tr></thead>
      <tbody data-el="run-steps"></tbody>
    </table></div>
    <p class="hint" data-el="run-window"></p>
  </div>
  <h3>Played in the browser <span class="subtle">(ms from the browser sending the request)</span></h3>
  <div class="table-wrap"><table class="data">
    <thead><tr><th>Request</th><th>Voice</th><th>Machine</th><th>Status</th>
      <th title="First MP3 byte read by the page">Browser first byte</th>
      <th title="Browser first byte minus router first byte: browser, CloudFront, ALB and back">Edge + network</th>
      <th>Queue</th><th>Select</th><th>Failover</th><th>Connect</th><th>Headers</th><th>GPU TTFB</th><th>Router first byte</th>
      <th>Stream</th><th>Router total</th>
      <th>First playable</th><th>Playback start</th><th>Download done</th><th>Playback end</th></tr></thead>
    <tbody data-el="browser-rows"></tbody>
  </table></div>
  <p class="form-error" data-el="error" role="alert"></p>
  <audio data-el="player" preload="none"></audio>
</section>`;

const MODE_HINTS = {
  send: 'Send: N requests start together at the start of every second, whether or not a machine is free. Runs until Stop; '
    + 'change N while it runs with Apply rate (or Enter).',
  fill: 'Fill: N requests per second join a backlog; each is sent as soon as a machine slot is free, so none wait in the router queue. '
    + `A backlog over ${BACKLOG_SECONDS} seconds of requests drops its oldest. Runs until Stop; change N while it runs with Apply rate (or Enter).`,
};

export default function mount(container) {
  container.innerHTML = TEMPLATE;
  const el = name => container.querySelector(`[data-el="${name}"]`);
  const showError = message => { el('error').textContent = message; };
  const config = createRequestConfig(el('config'), showError);
  const browser = new Map();
  let abort = null;
  let running = false;
  let rateEdited = false;   // the user is typing a new rate: snapshots do not overwrite it
  const rateRun = createRateRun({ panel: el('run'), title: el('run-title'), stats: el('run-stats'), rows: el('run-rows'), steps: el('run-steps') });
  const stageClass = s => (s === 'completed' ? 'ok' : s === 'failed' ? 'bad' : '');
  const edgeMs = r => (r.firstByte != null && r.router?.first_byte_ms != null ? r.firstByte - r.router.first_byte_ms : null);

  function drawBrowser() {
    el('browser-rows').innerHTML = [...browser.values()].sort((a, b) => b.started - a.started).slice(0, BROWSER_ROWS).map(r => {
      const t = r.router ?? {};
      const router = ['queue_ms', 'select_ms', 'failover_ms', 'connect_ms', 'upstream_headers_ms', 'upstream_ttfb_ms', 'first_byte_ms',
        'stream_ms', 'total_ms'].map(f => `<td>${ms(t[f])}</td>`).join('');
      return `<tr><td>${esc(r.id.slice(0, 8))}</td><td>${esc(r.voice)}</td><td>${esc(r.machine ?? '—')}</td>`
        + `<td class="${stageClass(r.status)}">${esc(r.status)}</td><td><strong>${ms(r.firstByte)}</strong></td><td>${ms(edgeMs(r))}</td>${router}`
        + `<td>${ms(r.firstPlayable)}</td><td>${ms(r.playbackStart)}</td><td>${ms(r.downloadDone)}</td><td>${ms(r.playbackEnd)}</td></tr>`;
    }).join('');
  }

  async function callLoad(method, body) {
    showError('');
    const response = await fetch('/v1/load', { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    if (!response.ok) showError((await response.json()).error?.message ?? `HTTP ${response.status}`);
  }

  async function playOnce() {
    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 24);
    const row = { id, started: performance.now(), status: 'streaming', voice: config.voiceLabel() };
    browser.set(id, row);
    drawBrowser();
    el('stop-play').disabled = false;
    abort = new AbortController();
    try {
      let text = config.playText();
      if (!text) {
        const response = await fetch('/v1/texts/random');
        if (!response.ok) throw new Error(`texts: HTTP ${response.status}`);
        text = (await response.json()).data.text;
      }
      const request = { text, client_request_id: id };
      if (supportsMse()) await playMse(el('player'), request, row, abort.signal, drawBrowser);
      else await playNative(el('player'), request, row, drawBrowser);
      row.status = 'completed';
    } catch (error) {
      if (error.name !== 'AbortError') showError(error.message);
      row.status = error.name === 'AbortError' ? 'cancelled' : 'failed';
    } finally {
      el('stop-play').disabled = true;
      abort = null;
      drawBrowser();
    }
  }

  const drawHint = () => { el('mode-hint').textContent = MODE_HINTS[el('mode').value]; };
  el('mode').addEventListener('change', drawHint);
  drawHint();
  const rateValue = () => Math.max(1, Math.min(MAX_RATE, Math.round(Number(el('rate').value)) || 1));
  const applyRate = () => {
    rateEdited = false;
    void callLoad('PATCH', { rate: rateValue() });
  };
  el('start').addEventListener('click', () => {
    rateEdited = false;
    void callLoad('PUT', { mode: el('mode').value, rate: rateValue() });
  });
  el('apply-rate').addEventListener('click', applyRate);
  el('rate').addEventListener('input', () => { rateEdited = true; });
  el('rate').addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    if (running) applyRate();
    else el('start').click();
  });
  el('stop').addEventListener('click', () => void callLoad('DELETE'));
  el('play').addEventListener('click', () => { showError(''); void playOnce(); });
  el('stop-play').addEventListener('click', () => {
    abort?.abort();
    el('player').pause();
    el('player').removeAttribute('src');
  });

  return {
    // snapshot.clients['voxcpm-tts']: { service, voice, load: { texts_available, run } }
    update(snapshot) {
      const load = snapshot?.load ?? {};
      config.update(snapshot?.voice, load.texts_available);
      running = load.run?.phase === 'running';
      el('start').hidden = running;
      el('apply-rate').hidden = !running;
      el('stop').disabled = !running;
      el('mode').disabled = running;
      if (running) {
        el('mode').value = load.run.mode;
        if (!rateEdited) el('rate').value = String(load.run.rate);
        drawHint();
      }
      el('run-window').textContent = load.run
        ? `Counts cover the whole run; percentiles cover its latest ${load.run.summary_window} completed requests; `
          + `per second covers the last ${load.run.rate_window_s} s.` : '';
      rateRun.render(load.run);
    },
    // Router request events: fill in the browser row's machine and router timings.
    onEvent(e) {
      const row = browser.get(e.id);
      if (!row) return;
      row.machine = e.machine ?? row.machine;
      if (e.timings) row.router = e.timings;
      if (['completed', 'failed', 'cancelled'].includes(e.stage)) row.status = e.stage;
      drawBrowser();
    },
  };
}
