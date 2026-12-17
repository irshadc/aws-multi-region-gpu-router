// VoxCPM2 TTS test client settings, sample texts and input validation. The service is the nanovllm-voxcpm
// FastAPI server (deployment/app): POST /generate { target_text } streams MP3 (zero-shot voice).
import { readFileSync } from 'node:fs';

export const TTS_SERVICE = 'voxcpm-tts';
export const TTS_PATH = '/generate';
export const MP3_KBPS = 192;               // the server's default NANOVLLM_MP3_BITRATE_KBPS
export const MAX_TEXT_CHARS = 1000;
export const MAX_LOAD_CONCURRENCY = 200;
export const LOAD_MODES = ['closed', 'burst', 'paced'];
export const MAX_LOAD_RATE = 100;          // requests per second
export const MAX_LOAD_DURATION_S = 300;
export const DEFAULT_LOAD_DURATION_S = 60;
export const LOAD_FAILURE_BACKOFF_MS = 500;
export const TEXTS_FILE = new URL('./texts/sample-texts.txt', import.meta.url);
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export class InputError extends Error {}

// One request text per line.
export function loadTexts(path) {
  const lines = readFileSync(path, 'utf8').split('\n').map(line => line.trim())
    .filter(line => line && [...line].length <= MAX_TEXT_CHARS && !line.includes('\u0000'));
  if (lines.length === 0) throw new InputError(`texts file ${path} has no usable lines`);
  return lines;
}

export const pickText = (texts, random = Math.random) => texts[Math.floor(random() * texts.length)];

const isObject = value => value != null && typeof value === 'object' && !Array.isArray(value);
function allowOnly(input, keys) {
  const extra = Object.keys(input).filter(key => !keys.includes(key));
  if (extra.length) throw new InputError(`unknown field(s): ${extra.join(', ')}`);
}

function text(value) {
  if (typeof value !== 'string') throw new InputError('text: must be a string');
  const trimmed = value.trim();
  if (!trimmed) throw new InputError('text: must not be blank');
  if ([...trimmed].length > MAX_TEXT_CHARS) throw new InputError(`text: at most ${MAX_TEXT_CHARS} characters`);
  if (trimmed.includes('\u0000')) throw new InputError('text: must not contain NUL characters');
  return trimmed;
}

// Body for the service: the server's own field name.
export const generateBody = targetText => Buffer.from(JSON.stringify({ target_text: targetText }));

export function parseSpeak(input) {
  if (!isObject(input)) throw new InputError('body must be a JSON object');
  allowOnly(input, ['text', 'client_request_id']);
  const id = input.client_request_id;
  if (id != null && (typeof id !== 'string' || !CLIENT_REQUEST_ID_PATTERN.test(id))) {
    throw new InputError('client_request_id: 8-64 letters, digits, _ or -');
  }
  return { text: text(input.text), clientRequestId: id ?? null };
}

const integerIn = (value, name, min, max) => {
  if (!Number.isInteger(value) || value < min || value > max) throw new InputError(`${name}: integer from ${min} to ${max}`);
  return value;
};

// closed: N users, each sends its next request when the last one ends (random sample texts).
// burst / paced: `rate` requests per second for duration_s seconds (sample texts in file order).
export function parseLoad(input) {
  if (!isObject(input)) throw new InputError('body must be a JSON object');
  const mode = input.mode ?? 'closed';
  if (!LOAD_MODES.includes(mode)) throw new InputError(`mode: one of ${LOAD_MODES.join(', ')}`);
  if (mode === 'closed') {
    allowOnly(input, ['mode', 'concurrency']);
    return { mode, concurrency: integerIn(input.concurrency, 'concurrency', 0, MAX_LOAD_CONCURRENCY) };
  }
  allowOnly(input, ['mode', 'rate', 'duration_s']);
  return {
    mode,
    rate: integerIn(input.rate, 'rate', 0, MAX_LOAD_RATE),
    durationS: integerIn(input.duration_s ?? DEFAULT_LOAD_DURATION_S, 'duration_s', 1, MAX_LOAD_DURATION_S),
  };
}
