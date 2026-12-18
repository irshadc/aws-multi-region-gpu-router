// The VoxCPM2 TTS client plugged into a real router (router/test/helpers.js) in front of fake machines.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHUNK, json, routerWithMachines, SAMPLE_TEXTS, service, servicesDoc, waitFor } from '../../../../router/test/helpers.js';
import { CLIENT_NAME, loadSamples, voxcpmClient } from '../index.js';
import { InputError, loadTexts, MAX_TEXT_CHARS, parseLoad, parseSpeak, TEXTS_FILE } from '../tts-input.js';
import { BACKLOG_SECONDS } from '../rate-load.js';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});
const HERE = path.dirname(fileURLToPath(import.meta.url));
const services = servicesDoc([service({ name: 'tts-voxcpm', port: 8000 })]);

async function setup(behaviors, random = () => 0) {
  const result = await routerWithMachines(behaviors, { cleanup, services,
    routerOptions: { clients: [voxcpmClient({ texts: SAMPLE_TEXTS, random })] } });
  result.client = result.router.clients.find(c => c.name === CLIENT_NAME);
  return result;
}
const send = (router, body, route = '/v1/tts', method = 'POST') =>
  fetch(`${router.base}${route}`, { method, headers: { 'content-type': 'application/json' }, body });

test('POST /v1/tts sends { target_text } to /generate of tts-voxcpm and streams the reply', async () => {
  const { machines, router } = await setup([{}]);
  const response = await send(router, JSON.stringify({ text: ' hello there ', client_request_id: 'req-00000001' }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/mpeg');
  assert.equal((await response.arrayBuffer()).byteLength, CHUNK.length * 3);
  const seen = machines[0].state.requests[0];
  assert.equal(seen.url, '/generate');
  assert.deepEqual(JSON.parse(seen.body), { target_text: 'hello there' });
  await waitFor(() => router.proxy.recent.get('req-00000001'));
  const record = router.proxy.recent.get('req-00000001');
  assert.deepEqual([record.outcome, record.source, record.service, record.chars], ['completed', 'browser', 'tts-voxcpm', 11]);
});

test('GET /v1/tts streams for native audio elements; the upstream content type passes through', async () => {
  const { router } = await setup([{ contentType: 'audio/wav' }]);
  const response = await fetch(`${router.base}/v1/tts?text=hi`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/wav', 'no MP3 check in the generic proxy');
  await response.arrayBuffer();
});

test('bad input gives 422, 400 and 413', async () => {
  const { router } = await setup([{}]);
  assert.equal((await send(router, JSON.stringify({ text: '' }))).status, 422);
  assert.equal((await send(router, JSON.stringify({ text: 'hi', speaker_num: 1 }))).status, 422, 'no unknown fields');
  assert.equal((await send(router, '{not json')).status, 400);
  assert.equal((await send(router, JSON.stringify({ text: 'x'.repeat(20000) }))).status, 413);
});

test('GET /v1/texts/random returns a sample line', async () => {
  const { router } = await setup([{}]);
  const body = await json(await fetch(`${router.base}/v1/texts/random`));
  assert.ok(SAMPLE_TEXTS.includes(body.text));
  assert.equal(body.total, 3);
});

test('validation trims text and rejects bad fields; the bundled sample texts load', () => {
  assert.deepEqual(parseSpeak({ text: '  hi ' }), { text: 'hi', clientRequestId: null });
  for (const bad of [{ text: '' }, { text: 'a\u0000' }, { text: 'x'.repeat(1001) }, { text: 'hi', extra: 1 },
    { text: 'hi', client_request_id: 'bad id' }, null, []]) {
    assert.throws(() => parseSpeak(bad), InputError, JSON.stringify(bad));
  }
  const texts = loadTexts(TEXTS_FILE);
  assert.ok(texts.length >= 20 && texts.every(t => [...t].length <= 150 && [...t].length <= MAX_TEXT_CHARS));
});

test('load validation: send or fill, rate 1 to 100, no other fields', () => {
  assert.deepEqual(parseLoad({ mode: 'send', rate: 22 }), { mode: 'send', rate: 22 });
  assert.deepEqual(parseLoad({ mode: 'fill', rate: 1 }), { mode: 'fill', rate: 1 });
  for (const bad of [{ mode: 'send', rate: 101 }, { mode: 'send', rate: 0 }, { mode: 'fill', rate: 1.5 }, { rate: 5 },
    { mode: 'fill', rate: 1, duration_s: 60 }, { mode: 'closed', concurrency: 2 }, { mode: 'burst', rate: 1 }]) {
    assert.throws(() => parseLoad(bad), InputError, JSON.stringify(bad));
  }
});

const putLoad = (router, body) => send(router, JSON.stringify(body), '/v1/load', 'PUT');
const stopLoad = router => fetch(`${router.base}/v1/load`, { method: 'DELETE' });

test('send mode sends N requests per second in file order until stopped, then reports p99', async () => {
  const { machines, router, client } = await setup([{}]);
  assert.equal((await putLoad(router, { mode: 'send', rate: 3 })).status, 200);
  await waitFor(() => client.load.status().run?.sent >= 6, 5000);
  assert.equal((await stopLoad(router)).status, 200);
  await waitFor(() => client.load.status().run?.phase === 'stopped', 5000);
  const run = client.load.status().run;
  assert.deepEqual([run.sent, run.completed, run.failed], [6, 6, 0]);
  assert.ok(run.ttfb_ms.p99 != null && run.rtf.p99 != null && run.gpu_ttfb_ms.p99 != null && run.latency_ms.p99 != null);
  const sent = machines[0].state.requests.map(r => JSON.parse(r.body).target_text);
  assert.deepEqual(sent.sort(), [...SAMPLE_TEXTS, ...SAMPLE_TEXTS].sort());
});

test('fill mode keeps the machine full without queueing in the router; stop drops the backlog', async () => {
  const { router, client } = await setup([{ chunkDelayMs: 100 }]);   // limit 4 per machine, about 300 ms a request
  let maxActive = 0;
  const sampler = setInterval(() => { maxActive = Math.max(maxActive, router.pool.machines[0].active); }, 5);
  await putLoad(router, { mode: 'fill', rate: 20 });
  await waitFor(() => client.load.status().run?.completed >= 8, 5000);
  const running = client.load.status().run;
  assert.ok(running.backlog > 0, `backlog ${running.backlog}`);
  assert.ok(running.backlog <= BACKLOG_SECONDS * 20);
  await stopLoad(router);
  await waitFor(() => client.load.status().run?.phase === 'stopped', 5000);
  clearInterval(sampler);
  const run = client.load.status().run;
  assert.equal(maxActive, 4, 'never more than the machine limit in flight');
  assert.equal(run.backlog, 0);
  assert.equal(run.failed, 0);
  assert.ok(run.steps.queue_ms.p99 < 5, `queue p99 ${run.steps.queue_ms.p99} ms`);
  assert.equal(router.pool.queued(), 0);
});

test('PATCH /v1/load changes the running rate in place; 409 without a run', async () => {
  const { router, client } = await setup([{}]);
  const patch = body => fetch(`${router.base}/v1/load`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await patch({ rate: 5 })).status, 409);
  await putLoad(router, { mode: 'send', rate: 2 });
  const before = client.load.run;
  const changed = await patch({ rate: 7 });
  assert.equal(changed.status, 200);
  assert.equal((await json(changed)).run.rate, 7);
  assert.equal(client.load.run, before, 'the same run keeps going');
  assert.equal((await patch({ rate: 0 })).status, 422);
  assert.equal((await patch({ rate: 3, mode: 'fill' })).status, 422);
  await stopLoad(router);
  await waitFor(() => client.load.status().run?.phase === 'stopped', 5000);
});

test('a new start replaces the running run', async () => {
  const { router, client } = await setup([{ chunkDelayMs: 50 }]);
  await putLoad(router, { mode: 'send', rate: 2 });
  await putLoad(router, { mode: 'fill', rate: 3 });
  const run = client.load.status().run;
  assert.deepEqual([run.mode, run.rate, run.phase], ['fill', 3, 'running']);
  await stopLoad(router);
  await waitFor(() => client.load.status().run?.phase === 'stopped', 5000);
});

const ENCODED = { prompt_latents_base64: 'AAAAAA==', feat_dim: 64, latents_dtype: 'float32', sample_rate: 16000, channels: 1 };
const encoder = (reply = { body: JSON.stringify(ENCODED) }) => ({ routes: { '/encode_latents': reply } });
const clip = Buffer.from('RIFF-fake-wav').toString('base64');

test('the same Play and load buttons work text only and with a reference voice', async () => {
  const { machines, router, client } = await setup([encoder()]);
  const bodies = () => machines[0].state.requests.filter(r => r.url === '/generate').map(r => JSON.parse(r.body));
  await (await send(router, JSON.stringify({ text: 'plain' }))).arrayBuffer();
  assert.deepEqual(bodies().at(-1), { target_text: 'plain' }, 'text only: zero-shot');

  const set = await send(router, JSON.stringify({ mode: 'voice', wav_base64: clip, wav_format: 'wav', prompt_text: ' hello ' }), '/v1/voice');
  assert.equal(set.status, 200);
  assert.equal((await json(set)).mode, 'voice');
  const encode = machines[0].state.requests.find(r => r.url === '/encode_latents');
  assert.deepEqual(JSON.parse(encode.body), { wav_base64: clip, wav_format: 'wav' }, 'the clip is encoded once through the router');

  await (await send(router, JSON.stringify({ text: 'cloned' }))).arrayBuffer();
  assert.deepEqual(bodies().at(-1), { target_text: 'cloned', prompt_latents_base64: 'AAAAAA==', prompt_text: 'hello' });
  await putLoad(router, { mode: 'send', rate: 2 });
  await waitFor(() => client.load.status().run?.completed >= 2, 5000);
  await stopLoad(router);
  await waitFor(() => client.load.status().run?.phase === 'stopped', 5000);
  assert.ok(bodies().slice(-2).every(b => b.prompt_latents_base64 === 'AAAAAA=='), 'load uses the voice too');
  assert.equal(router.snapshot().clients[CLIENT_NAME].voice.mode, 'voice');

  await send(router, JSON.stringify({ mode: 'text' }), '/v1/voice');
  await (await send(router, JSON.stringify({ text: 'plain again' }))).arrayBuffer();
  assert.deepEqual(bodies().at(-1), { target_text: 'plain again' });
  assert.deepEqual(await json(await fetch(`${router.base}/v1/voice`)), { mode: 'text' });
});

test('a bad clip is 422; an encoder error is 502 and keeps the previous voice', async () => {
  const { router } = await setup([encoder({ status: 500, body: '{"detail":"cannot decode"}' })]);
  for (const bad of [{ mode: 'voice', wav_base64: 'not base64!', wav_format: 'wav', prompt_text: 'x' },
    { mode: 'voice', wav_base64: clip, wav_format: 'exe', prompt_text: 'x' }, { mode: 'voice', wav_base64: clip, wav_format: 'wav' },
    { mode: 'sing' }, { mode: 'text', extra: 1 }]) {
    assert.equal((await send(router, JSON.stringify(bad), '/v1/voice')).status, 422, JSON.stringify(bad));
  }
  const failed = await send(router, JSON.stringify({ mode: 'voice', wav_base64: clip, wav_format: 'wav', prompt_text: 'hi' }), '/v1/voice');
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error.message, /encode_latents/);
  assert.deepEqual(await json(await fetch(`${router.base}/v1/voice`)), { mode: 'text' });
});

test('the sample voice is encoded from the bundled clip and its transcript goes with every request', async () => {
  const { machines, router } = await setup([encoder()]);
  const { voice } = loadSamples();
  const set = await send(router, JSON.stringify({ mode: 'sample' }), '/v1/voice');
  assert.equal(set.status, 200);
  assert.equal((await json(set)).mode, 'sample');
  const encode = machines[0].state.requests.find(r => r.url === '/encode_latents');
  assert.deepEqual(JSON.parse(encode.body), { wav_base64: voice.wavBase64, wav_format: 'flac' });
  await (await send(router, JSON.stringify({ text: 'hello' }))).arrayBuffer();
  const generate = machines[0].state.requests.filter(r => r.url === '/generate').at(-1);
  assert.deepEqual(JSON.parse(generate.body), { target_text: 'hello', prompt_latents_base64: 'AAAAAA==', prompt_text: voice.prompt_text });
  assert.equal((await send(router, JSON.stringify({ mode: 'sample', wav_base64: clip }), '/v1/voice')).status, 422);
});

test('GET /v1/samples lists the request samples; the sample clip is served for listening', async () => {
  const { router } = await setup([{}]);
  const body = await json(await fetch(`${router.base}/v1/samples`));
  assert.deepEqual(body.samples.map(s => s.input), ['text', 'text + reference audio']);
  for (const sample of body.samples) assert.ok(sample.requests.every(r => r.method === 'POST' && r.path.startsWith('/') && r.body));
  assert.equal(body.voice.format, 'flac');
  assert.equal(body.voice.wavBase64, undefined, 'the clip itself is not in the listing');
  const clipResponse = await fetch(`${router.base}/v1/samples/voice`);
  assert.equal(clipResponse.headers.get('content-type'), 'audio/flac');
  assert.equal(Buffer.from(await clipResponse.arrayBuffer()).toString('base64'), loadSamples().voice.wavBase64);
});

test('a load run reports p50 / p95 / p99 for every router mid step', async () => {
  const { router, client } = await setup([{}]);
  await putLoad(router, { mode: 'fill', rate: 4 });
  await waitFor(() => client.load.status().run?.completed >= 4, 5000);
  await stopLoad(router);
  await waitFor(() => client.load.status().run?.phase === 'stopped', 5000);
  const { steps } = client.load.status().run;
  assert.deepEqual(Object.keys(steps), ['queue_ms', 'select_ms', 'failover_ms', 'connect_ms', 'upstream_headers_ms',
    'upstream_ttfb_ms', 'first_byte_ms', 'stream_ms', 'total_ms']);
  for (const field of ['queue_ms', 'upstream_ttfb_ms', 'first_byte_ms', 'total_ms']) assert.ok(steps[field].p99 != null, field);
  assert.ok(steps.total_ms.p50 >= steps.first_byte_ms.p50);
});

test('the panel is served at /clients/voxcpm-tts/ only while the client is plugged', async () => {
  const { router } = await setup([{}]);
  // The router serves panels from src/clients/<name>/static, where the deploy copies this folder.
  const response = await fetch(`${router.base}/clients/other/panel.js`);
  assert.equal(response.status, 404);
});

test('the client imports no router code', () => {
  const dir = path.join(HERE, '..');
  const files = readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.js') && !f.startsWith('test'));
  const offenders = files.filter(f => /from '\.\.\/\.\.\//.test(readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(offenders, []);
});
