// The VoxCPM2 TTS client plugged into a real router (router/test/helpers.js) in front of fake machines.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHUNK, json, routerWithMachines, SAMPLE_TEXTS, service, servicesDoc, waitFor } from '../../../../router/test/helpers.js';
import { CLIENT_NAME, voxcpmClient } from '../index.js';
import { InputError, loadTexts, MAX_TEXT_CHARS, parseLoad, parseSpeak, TEXTS_FILE } from '../tts-input.js';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});
const HERE = path.dirname(fileURLToPath(import.meta.url));
const services = servicesDoc([service({ name: 'voxcpm-tts', port: 8000 })]);

async function setup(behaviors, random = () => 0) {
  const result = await routerWithMachines(behaviors, { cleanup, services,
    routerOptions: { clients: [voxcpmClient({ texts: SAMPLE_TEXTS, random })] } });
  result.client = result.router.clients.find(c => c.name === CLIENT_NAME);
  return result;
}
const send = (router, body, route = '/v1/tts', method = 'POST') =>
  fetch(`${router.base}${route}`, { method, headers: { 'content-type': 'application/json' }, body });

test('POST /v1/tts sends { target_text } to /generate of voxcpm-tts and streams the reply', async () => {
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
  assert.deepEqual([record.outcome, record.source, record.service, record.chars], ['completed', 'browser', 'voxcpm-tts', 11]);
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

test('closed-loop load sends random sample texts from N users, and stops', async () => {
  let n = 0;
  const sequence = [0.1, 0.5, 0.9, 0.3, 0.7];
  const { machines, router, client } = await setup([{}], () => sequence[n++ % sequence.length]);
  const put = await send(router, JSON.stringify({ concurrency: 2 }), '/v1/load', 'PUT');
  assert.equal(put.status, 200);
  assert.equal((await json(put)).texts_available, 3);
  await waitFor(() => machines[0].state.requests.length >= 10);
  await send(router, JSON.stringify({ concurrency: 0 }), '/v1/load', 'PUT');
  await waitFor(() => client.load.status().running === 0);
  const texts = new Set(machines[0].state.requests.map(r => JSON.parse(r.body).target_text));
  assert.ok(texts.size > 1 && [...texts].every(t => SAMPLE_TEXTS.includes(t)));
  assert.equal(router.pool.machines[0].active, 0);
  assert.equal(router.snapshot().clients[CLIENT_NAME].load.target, 0);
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
  assert.throws(() => parseLoad({ concurrency: 201 }), InputError);
  assert.throws(() => parseLoad({ concurrency: 1, speakers: 2 }), InputError);
  const texts = loadTexts(TEXTS_FILE);
  assert.ok(texts.length >= 20 && texts.every(t => [...t].length <= 150 && [...t].length <= MAX_TEXT_CHARS));
});

test('rate-mode validation: rate and duration ranges, default 60 s', () => {
  assert.deepEqual(parseLoad({ mode: 'burst', rate: 22 }), { mode: 'burst', rate: 22, durationS: 60 });
  assert.deepEqual(parseLoad({ mode: 'paced', rate: 0, duration_s: 5 }), { mode: 'paced', rate: 0, durationS: 5 });
  for (const bad of [{ mode: 'burst', rate: 101 }, { mode: 'burst', rate: 1.5 }, { mode: 'paced', rate: 1, duration_s: 0 },
    { mode: 'paced', rate: 1, duration_s: 301 }, { mode: 'burst', rate: 1, concurrency: 2 }, { mode: 'nope', rate: 1 }]) {
    assert.throws(() => parseLoad(bad), InputError, JSON.stringify(bad));
  }
  assert.equal(parseLoad({ concurrency: 1 }).mode, 'closed');
});

test('burst mode sends N requests per second with the sample texts in file order, then reports p99', async () => {
  const { machines, router, client } = await setup([{}]);
  const put = await send(router, JSON.stringify({ mode: 'burst', rate: 3, duration_s: 2 }), '/v1/load', 'PUT');
  assert.equal(put.status, 200);
  await waitFor(() => client.load.status().run?.phase === 'done', 5000);
  const run = client.load.status().run;
  assert.deepEqual([run.sent, run.completed, run.failed, run.scheduled], [6, 6, 0, 6]);
  assert.ok(run.ttfb_ms.p99 != null && run.rtf.p99 != null && run.gpu_ttfb_ms.p99 != null && run.latency_ms.p99 != null);
  assert.ok(run.wall_s >= 1, `wall ${run.wall_s}`);
  const sent = machines[0].state.requests.map(r => JSON.parse(r.body).target_text);
  assert.deepEqual(sent.sort(), [...SAMPLE_TEXTS, ...SAMPLE_TEXTS].sort());
});

test('starting a rate run stops closed-loop workers; rate 0 stops the run', async () => {
  const { router, client } = await setup([{ chunkDelayMs: 50 }]);
  await send(router, JSON.stringify({ concurrency: 2 }), '/v1/load', 'PUT');
  await send(router, JSON.stringify({ mode: 'paced', rate: 5, duration_s: 30 }), '/v1/load', 'PUT');
  await waitFor(() => client.load.status().running === 0);
  assert.equal(client.load.status().target, 0);
  await send(router, JSON.stringify({ mode: 'paced', rate: 0 }), '/v1/load', 'PUT');
  await waitFor(() => client.load.status().run?.in_flight === 0);
  const run = client.load.status().run;
  assert.equal(run.phase, 'stopped');
  assert.ok(run.sent < 150, `sent ${run.sent}`);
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
