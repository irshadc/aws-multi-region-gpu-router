// VoxCPM2 TTS test client for the router dashboard, built on the generic proxy for service tts-voxcpm:
//   POST /v1/tts         { text }    streams MP3 (GET with ?text= for <audio src>)
//   GET|PUT|PATCH|DELETE /v1/load    N requests per second in send or fill mode until DELETE; PATCH changes N
//   GET|POST /v1/voice               text only, the bundled sample voice, or an uploaded reference voice
//   GET /v1/texts/random             a random sample text
//   GET /v1/samples                  the request samples (samples/*.json) and the sample voice
//   GET /v1/samples/voice            the sample voice clip, to listen to
// Play and Start use the same voice: text only sends target_text (zero-shot); the sample voice or an
// uploaded clip also sends that clip's prompt latents and transcript. The clip is encoded once by
// POST /encode_latents on a machine of the service, through the router.
// Its dashboard panel is static/panel.js, served at /clients/voxcpm-tts/.
// The router imports this file as src/clients/voxcpm-tts/index.js and passes `core`; nothing here
// imports router code, so the example can live and be tested outside the router.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { LoadController } from './load.js';
import {
  generateBody, InputError, loadTexts, MAX_VOICE_BYTES, parseLoad, parseRate, parseSpeak, parseVoice, pickText, SAMPLE_FILES,
  SAMPLE_VOICE_FILE, SAMPLES_DIR, TEXTS_FILE, TTS_PATH, TTS_SERVICE,
} from './tts-input.js';

export const CLIENT_NAME = 'voxcpm-tts';
export const ENCODE_PATH = '/encode_latents';
const JSON_HEADERS = { 'content-type': 'application/json' };

class VoiceError extends Error {}

const readJsonFile = url => JSON.parse(readFileSync(url, 'utf8'));
// The request samples and the bundled voice: { samples: [...], voice: { prompt_text, format, ... , wavBase64 } }.
export function loadSamples() {
  const voice = readJsonFile(SAMPLE_VOICE_FILE);
  const wavBase64 = readFileSync(new URL(voice.clip, SAMPLE_VOICE_FILE)).toString('base64');
  return { samples: SAMPLE_FILES.map(name => readJsonFile(new URL(name, SAMPLES_DIR))), voice: { ...voice, wavBase64 } };
}

async function readAll(exchange) {
  const parts = [];
  for await (const chunk of exchange.chunks()) parts.push(chunk);
  return Buffer.concat(parts).toString('utf8');
}

// core: { proxy, pool (freeSlots, onSlotFree), respond: { readJson, ok, fail, relay }, log, isRoutingError }
export function voxcpmClient({ texts = loadTexts(TEXTS_FILE), samples = loadSamples(), random = Math.random } = {}) {
  const { wavBase64: sampleClip, ...sampleVoice } = samples.voice;
  const sampleClipBytes = Buffer.from(sampleClip, 'base64');
  return core => {
    const { proxy, pool, respond, log, isRoutingError } = core;
    let voice = null;   // { mode: sample | voice, latents, promptText, bytes, format, setAt } while a voice is set
    const forward = (path, body, source, id, meta) => proxy.forward({
      service: TTS_SERVICE, path, method: 'POST', headers: JSON_HEADERS, source, id, body, meta,
    });
    const speak = (text, source, id) => forward(TTS_PATH, generateBody(text, voice), source, id,
      { chars: text.length, voice: voice ? 'reference' : 'text' });
    const load = new LoadController({ speak, texts, log, isRoutingError,
      freeSlots: () => pool.freeSlots(TTS_SERVICE), onSlotFree: listener => pool.onSlotFree(listener) });

    const voiceStatus = () => (voice
      ? { mode: voice.mode, prompt_text: voice.promptText, clip_bytes: voice.bytes, format: voice.format, set_at: voice.setAt }
      : { mode: 'text' });

    async function setVoice(input) {
      const request = parseVoice(input);
      if (request.mode === 'text') {
        voice = null;
        return voiceStatus();
      }
      const parsed = request.mode === 'sample'
        ? { mode: 'sample', wavBase64: sampleClip, wavFormat: sampleVoice.format, promptText: sampleVoice.prompt_text }
        : request;
      const id = `voice-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      let exchange;
      try {
        exchange = await forward(ENCODE_PATH,
          Buffer.from(JSON.stringify({ wav_base64: parsed.wavBase64, wav_format: parsed.wavFormat })), 'browser', id, { voice: 'encode' });
      } catch (error) {
        // No machine took it (none healthy, or every attempt failed): the previous voice stays.
        if (isRoutingError(error)) throw new VoiceError(`encode_latents failed: ${error.message}`);
        throw error;
      }
      const reply = await readAll(exchange);
      if (!exchange.ok) throw new VoiceError(`encode_latents returned ${exchange.status}: ${reply.slice(0, 200)}`);
      const latents = JSON.parse(reply).prompt_latents_base64;
      if (typeof latents !== 'string' || !latents) throw new VoiceError('encode_latents returned no prompt_latents_base64');
      voice = { mode: parsed.mode, latents, promptText: parsed.promptText, bytes: Math.floor((parsed.wavBase64.length * 3) / 4),
        format: parsed.wavFormat, setAt: new Date().toISOString() };
      return voiceStatus();
    }

    async function speakTo(res, input) {
      const { text, clientRequestId } = parseSpeak(input);
      await respond.relay(res, await speak(text, 'browser', clientRequestId ?? randomUUID().replaceAll('-', '')));
    }

    async function handle(req, res, method, url) {
      const { pathname } = url;
      if (method === 'POST' && pathname === '/v1/tts') await speakTo(res, await respond.readJson(req));
      // For browsers without MediaSource MP3 support: <audio src> streams this natively.
      else if (method === 'GET' && pathname === '/v1/tts') await speakTo(res, Object.fromEntries(url.searchParams));
      else if (method === 'GET' && pathname === '/v1/load') respond.ok(res, load.status());
      else if (method === 'PUT' && pathname === '/v1/load') respond.ok(res, load.start(parseLoad(await respond.readJson(req))));
      else if (method === 'PATCH' && pathname === '/v1/load') {
        if (!load.setRate(parseRate(await respond.readJson(req)))) respond.fail(res, 409, 'no_run', 'no load run is running');
        else respond.ok(res, load.status());
      }
      else if (method === 'DELETE' && pathname === '/v1/load') respond.ok(res, load.stopRun());
      else if (method === 'GET' && pathname === '/v1/voice') respond.ok(res, voiceStatus());
      else if (method === 'POST' && pathname === '/v1/voice') respond.ok(res, await setVoice(await respond.readJson(req, MAX_VOICE_BYTES)));
      else if (method === 'GET' && pathname === '/v1/samples') respond.ok(res, { samples: samples.samples, voice: sampleVoice });
      else if (method === 'GET' && pathname === '/v1/samples/voice') {
        res.writeHead(200, { 'content-type': `audio/${sampleVoice.format}`, 'content-length': sampleClipBytes.length });
        res.end(sampleClipBytes);
      }
      else if (method === 'GET' && pathname === '/v1/texts/random') respond.ok(res, { text: pickText(texts, random), total: texts.length });
      else return false;
      return true;
    }

    async function route(req, res, method, url) {
      try {
        return await handle(req, res, method, url);
      } catch (error) {
        if (error instanceof InputError) respond.fail(res, 422, 'invalid_input', error.message);
        else if (error instanceof VoiceError) respond.fail(res, 502, 'voice_encode_failed', error.message);
        else throw error;
        return true;
      }
    }

    return {
      name: CLIENT_NAME, route, load, stop: () => load.stop(),
      snapshot: () => ({ service: TTS_SERVICE, voice: voiceStatus(), load: load.status() }),
    };
  };
}

// Loaded by the router's main.js: default export -> client factory.
export default async () => voxcpmClient();
