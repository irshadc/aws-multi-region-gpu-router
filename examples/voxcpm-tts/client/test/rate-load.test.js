import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKLOG_SECONDS, RATE_WINDOW_MS, RateRun, SUMMARY_WINDOW, summarize } from '../rate-load.js';

const okResult = { ok: true, cancelled: false, chars: 100, audioS: 4, firstByteMs: 200, gpuTtfbMs: 150, totalMs: 2000 };

// A clock that only moves when the run waits, so launch times are exact. stopAt: the run stops once the
// clock reaches it (before that second's requests).
function fakeRun(mode, rate, { stopAt, freeSlots, onSlotFree, send } = {}) {
  const clock = { t: 0, launches: [] };
  let run;
  const options = {
    now: () => clock.t,
    wait: async ms => {
      clock.t += ms;
      if (stopAt != null && clock.t >= stopAt) run.stop();
    },
    defer: fn => fn(),
    freeSlots, onSlotFree,
  };
  run = new RateRun(async index => {
    clock.launches.push([index, clock.t]);
    return send ? send(index) : okResult;
  }, { mode, rate }, options);
  return { run, clock };
}

test('send starts all N requests at each second boundary until stopped', async () => {
  const { run, clock } = fakeRun('send', 3, { stopAt: 2000 });
  await run.start();
  assert.deepEqual(clock.launches, [[0, 0], [1, 0], [2, 0], [3, 1000], [4, 1000], [5, 1000]]);
  const status = run.status();
  assert.deepEqual([status.phase, status.sent, status.completed, status.in_flight], ['stopped', 6, 6, 0]);
});

test('fill sends from the backlog only while a slot is free, and drains on a slot event', async () => {
  let free = 1;
  let listener = null;
  let unsubscribed = false;
  const { run, clock } = fakeRun('fill', 3, {
    stopAt: 2000,
    freeSlots: () => free,
    onSlotFree: fn => { listener = fn; return () => { unsubscribed = true; }; },
    send: () => { free -= 1; return okResult; },
  });
  const done = run.start();
  assert.equal(clock.launches.length, 1, 'one free slot: one request at t=0');
  assert.equal(run.status().backlog, 2);
  free = 5;
  listener();
  assert.equal(clock.launches.length, 3, 'a freed slot drains the backlog at once');
  assert.equal(run.status().backlog, 0);
  await done;
  assert.equal(clock.launches.length, 6, 'second 1 adds 3 more, sent while slots last');
  assert.ok(unsubscribed, 'the slot listener is removed when the run ends');
});

test(`fill keeps at most ${BACKLOG_SECONDS} s of requests and counts the dropped ones; stop clears the backlog`, async () => {
  const { run, clock } = fakeRun('fill', 2, { stopAt: 12000, freeSlots: () => 0 });
  const done = run.start();
  await done;
  const status = run.status();
  assert.equal(clock.launches.length, 0);
  assert.equal(status.dropped, 12 * 2 - BACKLOG_SECONDS * 2);
  assert.equal(status.backlog, 0);
  assert.equal(status.phase, 'stopped');
});

test('summary: RTF = latency / audio, continuation RTF, p99 numbers and the run targets', () => {
  const s = summarize([okResult, { ...okResult, firstByteMs: 600, totalMs: 4400 }], 0);
  assert.deepEqual(s.ttfb_ms, { p50: 200, p95: 600, p99: 600 });
  assert.deepEqual(s.rtf, { p50: 0.5, p95: 1.1, p99: 1.1 });
  assert.deepEqual(s.rtf_continuation, { p50: 0.45, p95: 0.95, p99: 0.95 });
  assert.equal(s.passed, false, 'TTFB p99 600 ms and RTF p99 1.1 both miss');
  assert.equal(summarize([okResult], 0).passed, true);
  assert.equal(summarize([okResult], 1).passed, false, 'a failure fails the run');
});

test('failures count against the run, cancelled requests are left out', async () => {
  const results = [okResult, { ok: false, cancelled: false }, { ok: false, cancelled: true }];
  const { run } = fakeRun('send', 3, { stopAt: 1000, send: index => results[index] });
  await run.start();
  const s = run.status();
  assert.deepEqual([s.sent, s.completed, s.failed, s.passed], [3, 1, 1, false]);
});

test('setRate changes the rate from the next second; percentiles cover only the latest requests', async () => {
  const { run, clock } = fakeRun('send', 2, {
    stopAt: 3000,
    send: index => (index < 2 ? { ...okResult, firstByteMs: 900 } : okResult),
  });
  const done = run.start();
  run.setRate(4);
  await done;
  assert.deepEqual(clock.launches.map(([, t]) => t), [0, 0, 1000, 1000, 1000, 1000, 2000, 2000, 2000, 2000]);
  assert.equal(run.status().rate, 4);
  assert.equal(run.status().ttfb_ms.p99, 900, 'only 10 results: the slow ones are still inside the window');
});

test(`percentiles use the latest ${SUMMARY_WINDOW} completed requests; per second covers the last ${RATE_WINDOW_MS / 1000} s`, async () => {
  const total = SUMMARY_WINDOW + 50;
  const { run } = fakeRun('send', total, {
    stopAt: 20000,
    send: index => (index < 50 ? { ...okResult, firstByteMs: 900 } : okResult),
  });
  const done = run.start();
  run.setRate(1);
  await done;
  const s = run.status();
  assert.equal(s.completed, total + 19);
  assert.equal(s.ttfb_ms.p99, 200, 'the 50 slow first requests have left the window');
  assert.equal(s.sent_per_s, 1, `${s.sent_per_s}`);
});
