// Request configuration box of the VoxCPM2 panel (collapsed by default): the voice every request uses,
// the text for Play one, a preview of the exact /generate body, and the bundled request samples with
// ready-to-run curl commands. The voice lives in the router, so Play one, load and other open
// dashboards all use it.
import { esc } from '/js/format.js';

const MAX_CLIP_BYTES = 3 * 1024 * 1024;  // base64 grows it by a third; the router accepts 4 MB bodies (MAX_VOICE_BYTES)
const SERVICE = 'tts-voxcpm';
const VOICE_LABELS = { text: 'text only', sample: 'sample voice', voice: 'uploaded voice' };

const TEMPLATE = `
<details class="request-config" data-el="config">
  <summary>Request configuration <span class="subtle" data-el="config-summary">voice: text only</span>
    <span class="subtle">· used by Play one and by load, shared by every open dashboard</span></summary>
  <div class="config-body">
    <fieldset class="traffic-controls">
      <legend>Voice <span class="subtle" data-el="voice-status">text only in use</span></legend>
      <label class="check"><input type="radio" name="voice-mode" value="text" checked> Text only (zero-shot voice)</label>
      <label class="check"><input type="radio" name="voice-mode" value="sample"> Sample voice</label>
      <label class="check"><input type="radio" name="voice-mode" value="voice"> Upload a clip</label>
      <div class="field" data-mode-only="sample" hidden><span data-el="sample-meta">Sample voice</span>
        <audio controls preload="none" src="/v1/samples/voice"></audio>
      </div>
      <label class="field" data-mode-only="voice" hidden><span>Reference clip (wav, flac, mp3, ogg; up to 3 MB)</span>
        <input data-el="voice-file" type="file" accept=".wav,.flac,.mp3,.ogg,audio/*">
      </label>
      <label class="field" data-mode-only="voice" hidden><span>What is said in the clip</span>
        <input data-el="voice-prompt" class="wide" type="text" maxlength="500" placeholder="Transcript of the reference clip">
      </label>
      <div class="actions"><button type="button" class="btn" data-el="voice-apply">Use this voice</button></div>
    </fieldset>
    <label class="field"><span>Text for Play one (blank: a random sample line)</span>
      <textarea data-el="play-text" rows="2" maxlength="1000"></textarea>
    </label>
    <p class="hint">Load sends the <span data-el="texts">—</span> lines of texts/sample-texts.txt in file order.</p>
    <h3>Request sent to the machine <span class="subtle">POST /generate</span></h3>
    <pre class="code" data-el="preview"></pre>
    <h3>Samples <span class="subtle">(examples/voxcpm-tts/client/samples; curl needs a Cognito ID token in $ID_TOKEN)</span></h3>
    <div data-el="samples"></div>
  </div>
</details>`;

const pretty = value => JSON.stringify(value, null, 2);
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;

function curlFor(request) {
  return `curl -N -X ${request.method} "${location.origin}/v1/svc/${SERVICE}${request.path}" \\\n`
    + `  -H 'content-type: application/json' -H "authorization: Bearer $ID_TOKEN" \\\n`
    + `  -d ${shellQuote(JSON.stringify(request.body))}`;
}

function sampleHtml(sample) {
  const steps = sample.requests.map((r, i) => `<p class="hint">${i + 1}. ${esc(r.purpose)} → ${esc(r.response)}</p>`
    + `<pre class="code">${esc(curlFor(r))}</pre>`).join('');
  return `<div class="sample"><strong>${esc(sample.name)}</strong> <span class="subtle">${esc(sample.input)} → ${esc(sample.output)}</span>${steps}</div>`;
}

async function readFile(file) {
  if (!file) throw new Error('choose a reference clip');
  if (file.size > MAX_CLIP_BYTES) throw new Error(`the clip is over ${MAX_CLIP_BYTES / 1048576} MB`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// root: element to fill. showError(message).
export function createRequestConfig(root, showError) {
  root.innerHTML = TEMPLATE;
  const el = name => root.querySelector(`[data-el="${name}"]`);
  const chosen = () => root.querySelector('input[name="voice-mode"]:checked').value;
  let voice = { mode: 'text' };

  function drawPreview() {
    const body = { target_text: el('play-text').value.trim() || '<a sample line>' };
    if (voice.mode !== 'text') {
      Object.assign(body, { prompt_latents_base64: `<latents of the ${VOICE_LABELS[voice.mode]}, encoded once>`, prompt_text: voice.prompt_text });
    }
    el('preview').textContent = pretty(body);
  }

  async function applyVoice() {
    const mode = chosen();
    const body = mode === 'voice'
      ? { mode, wav_base64: await readFile(el('voice-file').files[0]), wav_format: el('voice-file').files[0].name.split('.').pop().toLowerCase(),
        prompt_text: el('voice-prompt').value }
      : { mode };
    el('voice-apply').disabled = true;
    el('voice-status').textContent = mode === 'text' ? 'switching…' : 'encoding the clip on a GPU…';
    try {
      const response = await fetch('/v1/voice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error((await response.json()).error?.message ?? `HTTP ${response.status}`);
    } finally {
      el('voice-apply').disabled = false;
    }
  }

  async function loadSamples() {
    const response = await fetch('/v1/samples');
    if (!response.ok) throw new Error(`samples: HTTP ${response.status}`);
    const { samples, voice: sampleVoice } = (await response.json()).data;
    el('sample-meta').textContent = `Sample voice: "${sampleVoice.prompt_text}" (${sampleVoice.seconds} s; ${sampleVoice.source}; ${sampleVoice.license})`;
    el('samples').innerHTML = samples.map(sampleHtml).join('');
  }

  for (const radio of root.querySelectorAll('input[name="voice-mode"]')) {
    radio.addEventListener('change', () => {
      for (const node of root.querySelectorAll('[data-mode-only]')) node.hidden = node.dataset.modeOnly !== chosen();
    });
  }
  el('voice-apply').addEventListener('click', () => {
    showError('');
    applyVoice().catch(error => showError(error.message));
  });
  el('play-text').addEventListener('input', drawPreview);
  loadSamples().catch(error => showError(error.message));
  drawPreview();

  return {
    playText: () => el('play-text').value.trim(),
    voiceLabel: () => VOICE_LABELS[voice.mode],
    // snapshot voice: { mode: text | sample | voice, prompt_text, clip_bytes, format }; texts: sample line count.
    update(next, texts) {
      voice = next ?? { mode: 'text' };
      const label = VOICE_LABELS[voice.mode];
      el('config-summary').textContent = `voice: ${label}`;
      el('voice-status').textContent = voice.mode === 'text' ? 'text only in use'
        : `${label} in use (${Math.round(voice.clip_bytes / 1024)} KB ${voice.format}, "${voice.prompt_text.slice(0, 60)}")`;
      el('texts').textContent = texts ?? '—';
      drawPreview();
    },
  };
}
