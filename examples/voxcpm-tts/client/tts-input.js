// VoxCPM2 TTS test client settings, sample texts and input validation. The service is the nanovllm-voxcpm
// FastAPI server (deployment/app): POST /generate { target_text } streams MP3 (zero-shot voice).
import { readFileSync } from 'node:fs';
import { RATE_MODES } from './rate-load.js';

export const TTS_SERVICE = 'tts-voxcpm';
export const TTS_PATH = '/generate';
export const MP3_KBPS = 64;                // NANOVLLM_MP3_BITRATE_KBPS in fleet.json host.env (server default 192)
export const MAX_TEXT_CHARS = 1000;
export const MAX_LOAD_RATE = 100;          // requests per second
export const TEXTS_FILE = new URL('./texts/sample-texts.txt', import.meta.url);
export const SAMPLES_DIR = new URL('./samples/', import.meta.url);
export const SAMPLE_FILES = ['text-to-audio.json', 'text-audio-to-audio.json'];
export const SAMPLE_VOICE_FILE = new URL('./samples/voice/sample-voice.json', import.meta.url);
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

function text(value, field = 'text') {
  if (typeof value !== 'string') throw new InputError(`${field}: must be a string`);
  const trimmed = value.trim();
  if (!trimmed) throw new InputError(`${field}: must not be blank`);
  if ([...trimmed].length > MAX_TEXT_CHARS) throw new InputError(`text: at most ${MAX_TEXT_CHARS} characters`);
  if (trimmed.includes('\u0000')) throw new InputError('text: must not contain NUL characters');
  return trimmed;
}

// Body for the service, in the server's own field names. voice: null for text only (zero-shot), or
// { latents, promptText } from POST /encode_latents of the uploaded reference clip.
export function generateBody(targetText, voice = null) {
  const body = { target_text: targetText };
  if (voice) Object.assign(body, { prompt_latents_base64: voice.latents, prompt_text: voice.promptText });
  return Buffer.from(JSON.stringify(body));
}

export const VOICE_MODES = ['text', 'sample', 'voice'];
export const MAX_VOICE_BYTES = 4 * 1024 * 1024;     // request body of POST /v1/voice (base64 audio)
export const MAX_PROMPT_TEXT_CHARS = 500;
const AUDIO_FORMATS = ['wav', 'flac', 'mp3', 'ogg'];
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

// POST /v1/voice: { mode: 'text' } switches every request to text only; { mode: 'sample' } uses the bundled
// sample voice (samples/voice); { mode: 'voice', wav_base64, wav_format, prompt_text } sets an uploaded
// reference voice (the clip and what is said in it).
export function parseVoice(input) {
  if (!isObject(input)) throw new InputError('body must be a JSON object');
  if (!VOICE_MODES.includes(input.mode)) throw new InputError(`mode: one of ${VOICE_MODES.join(', ')}`);
  if (input.mode !== 'voice') {
    allowOnly(input, ['mode']);
    return { mode: input.mode };
  }
  allowOnly(input, ['mode', 'wav_base64', 'wav_format', 'prompt_text']);
  if (typeof input.wav_base64 !== 'string' || !input.wav_base64 || !BASE64_PATTERN.test(input.wav_base64)) {
    throw new InputError('wav_base64: the audio file as base64, without a data: prefix');
  }
  if (!AUDIO_FORMATS.includes(input.wav_format)) throw new InputError(`wav_format: one of ${AUDIO_FORMATS.join(', ')}`);
  const promptText = text(input.prompt_text ?? '', 'prompt_text');
  if ([...promptText].length > MAX_PROMPT_TEXT_CHARS) throw new InputError(`prompt_text: at most ${MAX_PROMPT_TEXT_CHARS} characters`);
  return { mode: 'voice', wavBase64: input.wav_base64, wavFormat: input.wav_format, promptText };
}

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

// PUT /v1/load: { mode: send | fill, rate } starts a run that lasts until DELETE /v1/load (sample texts in file order).
// PATCH /v1/load: { rate } changes the running run's rate.
export function parseLoad(input) {
  if (!isObject(input)) throw new InputError('body must be a JSON object');
  allowOnly(input, ['mode', 'rate']);
  if (!RATE_MODES.includes(input.mode)) throw new InputError(`mode: one of ${RATE_MODES.join(', ')}`);
  return { mode: input.mode, rate: integerIn(input.rate, 'rate', 1, MAX_LOAD_RATE) };
}

export function parseRate(input) {
  if (!isObject(input)) throw new InputError('body must be a JSON object');
  allowOnly(input, ['rate']);
  return integerIn(input.rate, 'rate', 1, MAX_LOAD_RATE);
}
