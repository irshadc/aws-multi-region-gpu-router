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
const MAX_CLIP_BYTES = 3 * 1024 * 1024;  // base64 grows it by a third; the router accepts 4 MB bodies (MAX_VOICE_BYTES)

const TEMPLATE = `
<section class="panel panel-wide traffic" aria-labelledby="tts-title">
  <h2 id="tts-title">VoxCPM2 TTS test client <span class="subtle">(service tts-voxcpm, through the generic proxy)</span></h2>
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
  <fieldset class="traffic-controls" data-el="voice-box">
    <legend>Voice <span class="subtle" data-el="voice-status">text only</span></legend>
    <label class="check"><input type="radio" name="voice-mode" value="text" data-el="voice-text" checked> Text only (zero-shot voice)</label>
    <label class="check"><input type="radio" name="voice-mode" value="voice" data-el="voice-ref"> Reference voice</label>
    <label class="field" data-voice-only hidden><span>Reference clip (wav, flac, mp3, ogg; up to 3 MB)</span>
      <input data-el="voice-file" type="file" accept=".wav,.flac,.mp3,.ogg,audio/*">
    </label>
    <label class="field" data-voice-only hidden><span>What is said in the clip</span>
      <input data-el="voice-prompt" type="text" maxlength="500" placeholder="Transcript of the reference clip">
    </label>
    <div class="actions"><button type="button" class="btn" data-el="voice-apply">Use this voice</button></div>
  </fieldset>
  <p class="hint">Play and Start send every request in the chosen voice: text only sends target_text; reference voice also sends the
    clip's prompt latents (encoded once on a GPU through the router) and its transcript.
    Texts: <span data-el="texts">—</span> sample lines (random in closed loop, file order per second). MP3 from POST /generate.</p>
  <div class="rate-run" data-el="run" hidden>
    <h3 data-el="run-title">Per-second test</h3>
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

export default function mount(container) {
  container.innerHTML = TEMPLATE;
  const el = name => container.querySelector(`[data-el="${name}"]`);
  const browser = new Map();
  let abort = null;
  let running = false;
  const rateRun = createRateRun({ panel: el('run'), title: el('run-title'), stats: el('run-stats'), rows: el('run-rows'), steps: el('run-steps') });
  const isRate = () => el('mode').value !== 'closed';
  const stageClass = s => (s === 'completed' ? 'ok' : s === 'failed' ? 'bad' : '');
  let voiceLabel = 'text';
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

  // The chosen voice lives in the router, so Play and Start (and other open dashboards) all use it.
  async function applyVoice() {
    el('error').textContent = '';
    let body = { mode: 'text' };
    if (el('voice-ref').checked) {
      const file = el('voice-file').files[0];
      if (!file) throw new Error('choose a reference clip');
      if (file.size > MAX_CLIP_BYTES) throw new Error(`the clip is over ${MAX_CLIP_BYTES / 1048576} MB`);
      const format = file.name.split('.').pop().toLowerCase();
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      body = { mode: 'voice', wav_base64: btoa(binary), wav_format: format, prompt_text: el('voice-prompt').value };
    }
    el('voice-apply').disabled = true;
    el('voice-status').textContent = body.mode === 'voice' ? 'encoding the clip on a GPU…' : 'switching…';
    try {
      const response = await fetch('/v1/voice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error((await response.json()).error?.message ?? `HTTP ${response.status}`);
    } finally {
      el('voice-apply').disabled = false;
    }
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
    const row = { id, started: performance.now(), status: 'streaming', voice: voiceLabel };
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
  for (const radio of [el('voice-text'), el('voice-ref')]) {
    radio.addEventListener('change', () => {
      for (const node of container.querySelectorAll('[data-voice-only]')) node.hidden = !el('voice-ref').checked;
    });
  }
  el('voice-apply').addEventListener('click', () => applyVoice().catch(error => { el('error').textContent = error.message; }));
  el('stop-play').addEventListener('click', () => {
    abort?.abort();
    el('player').pause();
    el('player').removeAttribute('src');
  });

  return {
    // snapshot.clients['voxcpm-tts']: { service, load: { target, running, texts_available, run } }
    update(snapshot) {
      const load = snapshot?.load ?? {};
      const voice = snapshot?.voice ?? { mode: 'text' };
      voiceLabel = voice.mode === 'voice' ? 'reference' : 'text';
      el('voice-status').textContent = voice.mode === 'voice'
        ? `reference voice in use (${Math.round(voice.clip_bytes / 1024)} KB ${voice.format}, "${voice.prompt_text.slice(0, 60)}")`
        : 'text only in use';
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
