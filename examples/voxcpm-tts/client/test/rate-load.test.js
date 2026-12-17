import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RateRun, summarize } from '../rate-load.js';

// A clock that only moves when the run waits, so launch times are exact.
function fakeClock() {
  const clock = { t: 0, launches: [] };
  clock.now = () => clock.t;
  clock.wait = async ms => { clock.t += ms; };
  return clock;
}
const okResult = { ok: true, cancelled: false, chars: 100, audioS: 4, firstByteMs: 200, gpuTtfbMs: 150, totalMs: 2000 };

async function launchTimes(mode, rate, durationS) {
  const clock = fakeClock();
  const run = new RateRun(async index => { clock.launches.push([index, clock.t]); return okResult; },
    { mode, rate, durationS }, clock);
  await run.start();
  return { run, launches: clock.launches };
}

test('burst starts all N requests at each second boundary', async () => {
  const { run, launches } = await launchTimes('burst', 3, 2);
  assert.deepEqual(launches, [[0, 0], [1, 0], [2, 0], [3, 1000], [4, 1000], [5, 1000]]);
  assert.equal(run.status().phase, 'done');
});

test('paced spreads the same N per second evenly', async () => {
  const { launches } = await launchTimes('paced', 4, 2);
  assert.deepEqual(launches.map(([, t]) => t), [0, 250, 500, 750, 1000, 1250, 1500, 1750]);
});

test('summary: RTF = latency / audio, continuation RTF, p99 numbers and the run targets', () => {
  const s = summarize([okResult, { ...okResult, firstByteMs: 600, totalMs: 4400 }], 2);
  assert.deepEqual(s.ttfb_ms, { p50: 200, p95: 600, p99: 600 });
  assert.deepEqual(s.rtf, { p50: 0.5, p95: 1.1, p99: 1.1 });
  assert.deepEqual(s.rtf_continuation, { p50: 0.45, p95: 0.95, p99: 0.95 });
  assert.equal(s.completed_per_s, 1);
  assert.equal(s.passed, false, 'TTFB p99 600 ms and RTF p99 1.1 both miss');
  assert.equal(summarize([okResult], 1).passed, true);
});

test('summary: failures count against the run, cancelled requests are left out', () => {
  const s = summarize([okResult, { ok: false, cancelled: false }, { ok: false, cancelled: true }], 1);
  assert.deepEqual([s.completed, s.failed, s.passed], [1, 1, false]);
});
