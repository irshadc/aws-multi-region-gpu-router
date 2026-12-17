// VoxCPM2 TTS panel for the router dashboard: server-side load (closed loop, burst, paced), one request
// played in the browser with per-stage timings, and the per-second test summary. Mounted by the
// dashboard core (static/js/dashboard.js) when the router reports the voxcpm-tts client.
import { esc, ms } from '/js/format.js';
import { playMse, playNative, supportsMse } from './player.js';
import { createRateRun } from './rate-run.js';

const MAX_USERS = 200;       // MAX_LOAD_CONCURRENCY in tts-input.js
const MAX_RATE = 100;        // MAX_LOAD_RATE
const MAX_DURATION_S = 300;  // MAX_LOAD_DURATION_S
const BROWSER_ROWS = 40;

const TEMPLATE = `
<section class="panel panel-wide traffic" aria-labelledby="tts-title">
  <h2 id="tts-title">VoxCPM2 TTS test client <span class="subtle">(service voxcpm-tts, through the generic proxy)</span></h2>
  <div class="traffic-controls">
    <label class="field"><span>Load mode</span>
      <select data-el="mode">
        <option value="closed">Closed loop: N users</option>
        <option value="burst">Send: N requests at once every second</option>
        <option value="paced">Fill: N requests spread over every second</option>
      </select>
    </label>
    <label class="field" data-rate-only hidden><span>Duration (s)</span>
      <input data-el="duration" type="number" min="1" max="${MAX_DURATION_S}" step="1" value="60">
    </label>
    <label class="field"><span data-el="n-label">Users (N)</span>
      <input data-el="n" type="number" min="0" max="${MAX_USERS}" step="1" value="10">
    </label>
    <div class="actions">
      <button type="button" class="btn btn-primary" data-el="apply">Start load</button>
      <button type="button" class="btn" data-el="stop-load">Stop load</button>
    </div>
    <div class="actions actions-end">
      <button type="button" class="btn" data-el="play">Play one in browser</button>
      <button type="button" class="btn" data-el="stop-play" disabled>Stop</button>
    </div>
  </div>
  <p class="hint">Texts: <span data-el="texts">—</span> sample lines (random in closed loop, file order per second). MP3 from POST /generate.</p>
  <div class="rate-run" data-el="run" hidden>
    <h3 data-el="run-title">Per-second test</h3>
    <div class="stats" data-el="run-stats" aria-live="polite"></div>
    <div class="table-wrap"><table class="data">
      <thead><tr><th>Metric</th><th>p50</th><th>p95</th><th>p99</th><th>Target</th></tr></thead>
      <tbody data-el="run-rows"></tbody>
    </table></div>
  </div>
  <div class="table-wrap"><table class="data">
    <thead><tr><th>Request</th><th>Machine</th><th>Status</th><th>Browser first byte</th><th>Router queue</th><th>GPU TTFB</th>
      <th>Router first byte</th><th>First playable</th><th>Playback start</th><th>Download done</th><th>Playback end</th></tr></thead>
    <tbody data-el="browser-rows"></tbody>
  </table></div>
  <p class="form-error" data-el="error" role="alert"></p>
  <audio data-el="player" preload="none"></audio>
</section>`;

export default function mount(container) {
  container.innerHTML = TEMPLATE;
  const el = name => container.querySelector(`[data-el="${name}"]`);
  const browser = new Map();
  let abort = null;
  let running = false;
  const rateRun = createRateRun({ panel: el('run'), title: el('run-title'), stats: el('run-stats'), rows: el('run-rows') });
  const isRate = () => el('mode').value !== 'closed';
  const stageClass = s => (s === 'completed' ? 'ok' : s === 'failed' ? 'bad' : '');

  function drawBrowser() {
    el('browser-rows').innerHTML = [...browser.values()].sort((a, b) => b.started - a.started).slice(0, BROWSER_ROWS).map(r => {
      const t = r.router ?? {};
      return `<tr><td>${esc(r.id.slice(0, 8))}</td><td>${esc(r.machine ?? '—')}</td><td class="${stageClass(r.status)}">${esc(r.status)}</td>`
        + `<td><strong>${ms(r.firstByte)}</strong></td><td>${ms(t.queue_ms)}</td><td>${ms(t.upstream_ttfb_ms)}</td><td>${ms(t.first_byte_ms)}</td>`
        + `<td>${ms(r.firstPlayable)}</td><td>${ms(r.playbackStart)}</td><td>${ms(r.downloadDone)}</td><td>${ms(r.playbackEnd)}</td></tr>`;
    }).join('');
  }

  function loadBody() {
    const max = isRate() ? MAX_RATE : MAX_USERS;
    const n = Math.max(0, Math.min(max, Number(el('n').value) || 0));
    if (!isRate()) return { mode: 'closed', concurrency: n };
    return { mode: el('mode').value, rate: n, duration_s: Math.max(1, Math.min(MAX_DURATION_S, Number(el('duration').value) || 1)) };
  }

  async function setLoad(body) {
    el('error').textContent = '';
    const response = await fetch('/v1/load', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) el('error').textContent = (await response.json()).error?.message ?? `HTTP ${response.status}`;
  }

  async function playOnce() {
    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 24);
    const row = { id, started: performance.now(), status: 'streaming' };
    browser.set(id, row);
    drawBrowser();
    el('stop-play').disabled = false;
    abort = new AbortController();
    try {
      const response = await fetch('/v1/texts/random');
      if (!response.ok) throw new Error(`texts: HTTP ${response.status}`);
      const request = { text: (await response.json()).data.text, client_request_id: id };
      if (supportsMse()) await playMse(el('player'), request, row, abort.signal, drawBrowser);
      else await playNative(el('player'), request, row, drawBrowser);
      row.status = 'completed';
    } catch (error) {
      if (error.name !== 'AbortError') el('error').textContent = error.message;
      row.status = error.name === 'AbortError' ? 'cancelled' : 'failed';
    } finally {
      el('stop-play').disabled = true;
      abort = null;
      drawBrowser();
    }
  }

  el('mode').addEventListener('change', () => {
    for (const node of container.querySelectorAll('[data-rate-only]')) node.hidden = !isRate();
    el('n-label').textContent = isRate() ? 'Requests per second (N)' : 'Users (N)';
    el('n').max = String(isRate() ? MAX_RATE : MAX_USERS);
  });
  el('apply').addEventListener('click', () => void setLoad(loadBody()));
  el('stop-load').addEventListener('click', () => void setLoad(isRate() ? { mode: el('mode').value, rate: 0 } : { mode: 'closed', concurrency: 0 }));
  el('play').addEventListener('click', () => { el('error').textContent = ''; void playOnce(); });
  el('stop-play').addEventListener('click', () => {
    abort?.abort();
    el('player').pause();
    el('player').removeAttribute('src');
  });

  return {
    // snapshot.clients['voxcpm-tts']: { service, load: { target, running, texts_available, run } }
    update(snapshot) {
      const load = snapshot?.load ?? {};
      el('texts').textContent = load.texts_available ?? '—';
      const sending = load.run?.phase === 'sending';
      running = (load.target ?? 0) > 0 || sending;
      el('apply').textContent = isRate() ? (sending ? 'Restart test' : 'Start test') : (load.target ? 'Update load' : 'Start load');
      el('stop-load').disabled = !running;
      el('mode').disabled = running;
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
