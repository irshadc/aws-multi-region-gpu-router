import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { CHUNK, routerWithMachines, SIGNED_IN, TOKEN, waitFor } from './helpers.js';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});
const setup = (behaviors, options = {}) => routerWithMachines(behaviors, { cleanup, ...options });
const svcUrl = (router, path) => `${router.base}/v1/svc/tts-voxcpm${path}`;

test('body, method, path and query pass through unchanged; response status, type and bytes come back', async () => {
  const { machines, router } = await setup([{ contentType: 'application/x-custom', chunks: 3 }]);
  const body = Buffer.from([0, 1, 2, 250, 251, 252]);
  const response = await fetch(svcUrl(router, '/any/model/path?b=2&a=1'), {
    method: 'PATCH', headers: { 'content-type': 'application/octet-stream' }, body,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/x-custom');
  assert.equal(response.headers.get('x-upstream-note'), 'kept');
  assert.equal(Buffer.from(await response.arrayBuffer()).length, CHUNK.length * 3);
  const seen = machines[0].state.requests[0];
  assert.equal(seen.method, 'PATCH');
  assert.equal(seen.url, '/any/model/path?b=2&a=1');
  assert.deepEqual(seen.body, body);
  assert.equal(router.pool.machines[0].active, 0);
});

test('client credentials and hop-by-hop headers are dropped; the upstream token is added', async () => {
  const { machines, router } = await setup([{}]);
  await new Promise((resolve, reject) => {
    const req = http.request(svcUrl(router, '/tts/generate'), { method: 'POST', headers: {
      cookie: 'vox_session=secret', authorization: 'Bearer secret', 'x-upstream-token': 'forged',
      'x-router-event-key': 'k', connection: 'keep-alive, x-drop-me', 'x-drop-me': '1', 'x-custom': 'yes',
      'proxy-authorization': 'p', te: 'trailers', 'content-type': 'application/json',
    } }, res => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end('{"a":1}');
  });
  const headers = machines[0].state.requests[0].headers;
  for (const name of ['cookie', 'authorization', 'x-router-event-key', 'x-drop-me', 'proxy-authorization', 'te']) {
    assert.equal(headers[name], undefined, name);
  }
  assert.equal(headers['x-upstream-token'], TOKEN, 'router token replaces a client-sent one');
  assert.equal(headers['x-custom'], 'yes');
  assert.equal(headers.host, `${machines[0].host}:${machines[0].port}`, 'host is the machine, not the router');
});

test('the response streams: the first chunk arrives before the upstream finishes', async () => {
  const { router } = await setup([{ chunks: 5, chunkDelayMs: 150 }]);
  const started = Date.now();
  const response = await fetch(svcUrl(router, '/stream'), { method: 'POST', body: 'x' });
  const reader = response.body.getReader();
  await reader.read();
  assert.ok(Date.now() - started < 500, 'first chunk well before the 750 ms total');
  while (!(await reader.read()).done);
});

test('timing headers use generic names', async () => {
  const { router } = await setup([{}]);
  const response = await fetch(svcUrl(router, '/x'), { method: 'POST', body: 'x' });
  await response.arrayBuffer();
  for (const name of ['x-router-request-id', 'x-router-machine', 'x-router-region', 'x-router-instance-type',
    'x-router-attempts', 'x-router-queue-ms', 'x-router-connect-ms', 'x-router-upstream-headers-ms', 'server-timing']) {
    assert.ok(response.headers.get(name) != null, name);
  }
  assert.equal(response.headers.get('x-router-instance-type'), 'g7e.2xlarge');
  const id = response.headers.get('x-router-request-id');
  await waitFor(() => router.proxy.recent.get(id));
  const record = (await (await fetch(`${router.base}/v1/requests/${id}`)).json()).data;
  assert.equal(record.outcome, 'completed');
  assert.equal(record.service, 'tts-voxcpm');
  assert.equal(typeof record.timings.upstream_ttfb_ms, 'number');
});

test('a 4xx is returned with the upstream status and body and no failover', async () => {
  const { machines, router } = await setup([{ status: 422, body: '{"detail":"bad text"}' }, {}]);
  const response = await fetch(svcUrl(router, '/tts/generate'), { method: 'POST', body: '{}' });
  assert.equal(response.status, 422);
  assert.equal(await response.text(), '{"detail":"bad text"}');
  assert.equal(machines[1].state.requests.length, 0);
  await waitFor(() => router.proxy.totals.failed === 1);
  assert.equal(router.pool.machines[0].failures, 0, 'a client error does not count against the machine');
  const replayable = await fetch(svcUrl(router, '/tts/generate'));
  assert.equal(replayable.status, 422, 'no failover even when the body could be replayed');
  await replayable.arrayBuffer();
  assert.equal(machines[1].state.requests.length, 0);
});

test('a refused connection marks the machine unhealthy and fails over, streamed body included', async () => {
  const { machines, router } = await setup([{}, {}]);
  await machines[0].close();
  const response = await fetch(svcUrl(router, '/tts/generate'), { method: 'POST', body: 'streamed body' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-router-attempts'), '2');
  await response.arrayBuffer();
  assert.equal(machines[1].state.requests[0].body.toString(), 'streamed body');
  assert.equal(router.pool.machines[0].health, 'unhealthy');
});

test('a 5xx after a streamed body was sent is returned as-is; without a body it fails over', async () => {
  const { machines, router } = await setup([{ status: 503 }, {}]);
  const withBody = await fetch(svcUrl(router, '/x'), { method: 'POST', body: 'payload' });
  assert.equal(withBody.status, 503);
  await withBody.arrayBuffer();
  assert.equal(machines[1].state.requests.length, 0);
  const noBody = await fetch(svcUrl(router, '/x'));
  assert.equal(noBody.status, 200);
  assert.equal(noBody.headers.get('x-router-attempts'), '2');
  await noBody.arrayBuffer();
});

test('unknown service is 404, no machine is 503 with Retry-After, signed out is 401', async () => {
  const { router } = await setup([{ ready: 500 }]);
  assert.equal((await fetch(`${router.base}/v1/svc/nope/x`)).status, 404);
  const none = await fetch(svcUrl(router, '/x'));
  assert.equal(none.status, 503);
  assert.equal(none.headers.get('retry-after'), '1');
  assert.equal((await fetch(`${router.base}/readyz`)).status, 503);
  const { router: signedOut } = await setup([{}], { routerOptions: { auth: { ...SIGNED_IN, authenticate: async () => null } } });
  assert.equal((await fetch(svcUrl(signedOut, '/x'))).status, 401);
});

test('upstream breaking mid-stream aborts the client and counts a failure', async () => {
  const { router } = await setup([{ chunks: 5, breakAfter: 2 }]);
  const response = await fetch(svcUrl(router, '/x'), { method: 'POST', body: 'x' });
  assert.equal(response.status, 200);
  await assert.rejects(response.arrayBuffer());
  await waitFor(() => router.proxy.totals.failed === 1);
  assert.equal(router.pool.machines[0].active, 0);
});

test('client disconnect mid-stream cancels and releases the slot', async () => {
  const { router } = await setup([{ chunks: 50, chunkDelayMs: 20 }]);
  await new Promise((resolve, reject) => {
    const req = http.request(svcUrl(router, '/x'), { method: 'POST' }, res => {
      res.once('data', () => { req.destroy(); resolve(); });
    });
    req.on('error', () => {});
    req.end('x');
    setTimeout(() => reject(new Error('no data')), 2000);
  });
  await waitFor(() => router.proxy.totals.cancelled === 1);
  assert.equal(router.pool.machines[0].active, 0);
});

test('requests queue when every slot is busy and run when one frees', async () => {
  const { router } = await setup([{ chunks: 3, chunkDelayMs: 50 }], {
    services: { version: 1, services: [{ name: 'tts-voxcpm', port: 5000, health: '/ready', maxPerMachine: 8, limits: { 'g7e.2xlarge': 1 } }] },
  });
  const [a, b] = await Promise.all([1, 2].map(() => fetch(svcUrl(router, '/x'), { method: 'POST', body: 'x' })));
  await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
  const queues = [a, b].map(r => Number(r.headers.get('x-router-queue-ms')));
  assert.ok(Math.max(...queues) >= 100, `second request waited: ${queues}`);
});

test('SSE sends a snapshot with machine state, then request events', async () => {
  const { router } = await setup([{}]);
  const controller = new AbortController();
  const response = await fetch(`${router.base}/v1/events`, { signal: controller.signal });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('\n\n')) text += decoder.decode((await reader.read()).value);
  const first = JSON.parse(text.split('\n\n')[0].slice('data: '.length))[0];
  assert.equal(first.type, 'snapshot');
  assert.equal(first.machines[0].state, 'healthy');
  assert.equal(first.services.services[0].name, 'tts-voxcpm');
  await (await fetch(svcUrl(router, '/x'), { method: 'POST', body: 'x' })).arrayBuffer();
  while (!text.includes('"stage":"completed"')) text += decoder.decode((await reader.read()).value);
  controller.abort();
});

test('static dashboard is served and path traversal is refused', async () => {
  const { router } = await setup([{}]);
  const index = await fetch(`${router.base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /text\/html/);
  const raw = await new Promise(resolve => {
    http.get(`${router.base}/..%2f..%2fpackage.json`, res => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(raw, 404);
});
