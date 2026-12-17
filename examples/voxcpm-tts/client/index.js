// VoxCPM2 TTS test client for the router dashboard, built on the generic proxy for service voxcpm-tts:
//   POST /v1/tts         { text }    streams MP3 (GET with ?text= for <audio src>)
//   GET|PUT /v1/load                 closed-loop users or N requests per second (burst / paced)
//   GET /v1/texts/random             a random sample text
// Its dashboard panel is static/panel.js, served at /clients/voxcpm-tts/.
// The router imports this file as src/clients/voxcpm-tts/index.js and passes `core`; nothing here
// imports router code, so the example can live and be tested outside the router.
import { randomUUID } from 'node:crypto';
import { LoadController } from './load.js';
import { generateBody, InputError, loadTexts, parseLoad, parseSpeak, pickText, TEXTS_FILE, TTS_PATH, TTS_SERVICE } from './tts-input.js';

export const CLIENT_NAME = 'voxcpm-tts';
const JSON_HEADERS = { 'content-type': 'application/json' };

// core: { proxy, respond: { readJson, ok, fail, relay }, log, isRoutingError }
export function voxcpmClient({ texts = loadTexts(TEXTS_FILE), random = Math.random } = {}) {
  return core => {
    const { proxy, respond, log, isRoutingError } = core;
    const speak = (text, source, id) => proxy.forward({
      service: TTS_SERVICE, path: TTS_PATH, method: 'POST', headers: JSON_HEADERS, source, id,
      body: generateBody(text), meta: { chars: text.length },
    });
    const load = new LoadController({ speak, texts, log, isRoutingError, random });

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
      else if (method === 'GET' && pathname === '/v1/texts/random') respond.ok(res, { text: pickText(texts, random), total: texts.length });
      else return false;
      return true;
    }

    async function route(req, res, method, url) {
      try {
        return await handle(req, res, method, url);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        respond.fail(res, 422, 'invalid_input', error.message);
        return true;
      }
    }

    return { name: CLIENT_NAME, route, snapshot: () => ({ service: TTS_SERVICE, load: load.status() }), stop: () => load.stop(), load };
  };
}

// Loaded by the router's main.js: default export -> client factory.
export default async () => voxcpmClient();
