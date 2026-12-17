// VoxCPM2 TTS test client for the router dashboard, built on the generic proxy for service voxcpm-tts:
//   POST /v1/tts         { text }    streams MP3 (GET with ?text= for <audio src>)
//   GET|PUT /v1/load                 closed-loop users or N requests per second (burst / paced)
//   GET|POST /v1/voice               text only, or a reference voice every request then uses
//   GET /v1/texts/random             a random sample text
// The same Play and Start buttons work in both voice modes: text only sends target_text (zero-shot);
// voice sends the reference clip's prompt latents and transcript with it. The clip is encoded once by
// POST /encode_latents on a machine of the service, through the router.
// Its dashboard panel is static/panel.js, served at /clients/voxcpm-tts/.
// The router imports this file as src/clients/voxcpm-tts/index.js and passes `core`; nothing here
// imports router code, so the example can live and be tested outside the router.
import { randomUUID } from 'node:crypto';
import { LoadController } from './load.js';
import {
  generateBody, InputError, loadTexts, MAX_VOICE_BYTES, parseLoad, parseSpeak, parseVoice, pickText, TEXTS_FILE, TTS_PATH,
  TTS_SERVICE,
} from './tts-input.js';

export const CLIENT_NAME = 'voxcpm-tts';
export const ENCODE_PATH = '/encode_latents';
const JSON_HEADERS = { 'content-type': 'application/json' };

class VoiceError extends Error {}

async function readAll(exchange) {
  const parts = [];
  for await (const chunk of exchange.chunks()) parts.push(chunk);
  return Buffer.concat(parts).toString('utf8');
}

// core: { proxy, respond: { readJson, ok, fail, relay }, log, isRoutingError }
export function voxcpmClient({ texts = loadTexts(TEXTS_FILE), random = Math.random } = {}) {
  return core => {
    const { proxy, respond, log, isRoutingError } = core;
    let voice = null;   // { latents, promptText, bytes, format, setAt } while a reference voice is set
    const forward = (path, body, source, id, meta) => proxy.forward({
      service: TTS_SERVICE, path, method: 'POST', headers: JSON_HEADERS, source, id, body, meta,
    });
    const speak = (text, source, id) => forward(TTS_PATH, generateBody(text, voice), source, id,
      { chars: text.length, voice: voice ? 'reference' : 'text' });
    const load = new LoadController({ speak, texts, log, isRoutingError, random });

    const voiceStatus = () => (voice
      ? { mode: 'voice', prompt_text: voice.promptText, clip_bytes: voice.bytes, format: voice.format, set_at: voice.setAt }
      : { mode: 'text' });

    async function setVoice(input) {
      const parsed = parseVoice(input);
      if (parsed.mode === 'text') {
        voice = null;
        return voiceStatus();
      }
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
      voice = { latents, promptText: parsed.promptText, bytes: Math.floor((parsed.wavBase64.length * 3) / 4),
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
      else if (method === 'PUT' && pathname === '/v1/load') respond.ok(res, load.configure(parseLoad(await respond.readJson(req))));
      else if (method === 'GET' && pathname === '/v1/voice') respond.ok(res, voiceStatus());
      else if (method === 'POST' && pathname === '/v1/voice') respond.ok(res, await setVoice(await respond.readJson(req, MAX_VOICE_BYTES)));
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
