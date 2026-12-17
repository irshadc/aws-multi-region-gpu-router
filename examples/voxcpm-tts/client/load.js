// Server-side load in three modes:
//   closed: N workers, each sends the next request as soon as its previous one ends.
//   burst / paced: open-loop N requests per second (rate-load.js).
// Load runs in the router process so it is not capped by the browser's six connections per origin;
// it goes through the same generic proxy as every other request.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { RateRun } from './rate-load.js';
import { LOAD_FAILURE_BACKOFF_MS, MP3_KBPS, pickText } from './tts-input.js';

const audioSeconds = bytes => (bytes * 8) / (MP3_KBPS * 1000);

export class LoadController {
  // speak(text, source, id) -> Exchange. log(level, msg, fields). isRoutingError(error): an outcome the
  // router already recorded (no free machine, upstream failure), not a bug.
  constructor({ speak, texts, log, isRoutingError, random = Math.random }) {
    Object.assign(this, { speak, texts, log, isRoutingError, random });
    this.workers = new Map();
    this.target = 0;
    this.exchanges = new Set();
    this.run = null;
  }

  configure(settings) {
    if (settings.mode === 'closed') {
      this.stopRun();
      this.target = settings.concurrency;
      // Workers at index >= target exit after their current request, so lowering load never cuts a stream.
      for (let index = 0; index < this.target; index += 1) {
        if (!this.workers.has(index)) this.workers.set(index, this.runWorker(index));
      }
    } else {
      this.target = 0; // modes are exclusive; closed-loop workers exit after their current request
      this.startRun(settings);
    }
    return this.status();
  }

  // A new run replaces the previous one; the previous one's in-flight requests still finish.
  startRun({ mode, rate, durationS }) {
    this.stopRun();
    if (rate === 0) return;
    this.run = new RateRun(index => this.runOne(this.texts[index % this.texts.length]), { mode, rate, durationS });
    this.run.start().catch(error => this.log('ERROR', 'rate run crashed', { mode, error: String(error) }));
  }

  stopRun() {
    this.run?.stop();
  }

  status() {
    return { target: this.target, running: this.workers.size, texts_available: this.texts.length, run: this.run?.status() ?? null };
  }

  // One request, read to its last byte. Returns its outcome and the timings the run summary needs.
  async runOne(text) {
    const id = `load-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    let exchange;
    try {
      exchange = await this.speak(text, 'load', id);
    } catch (error) {
      if (!this.isRoutingError(error)) throw error;
      return { ok: false, cancelled: false, chars: text.length, error: error.code ?? error.message };
    }
    this.exchanges.add(exchange);
    try {
      for await (const chunk of exchange.chunks()) void chunk;
    } catch (error) {
      if (!error.code) throw error;
    } finally {
      this.exchanges.delete(exchange);
    }
    const { outcome, bytes, error, timings: t } = exchange.record;
    return {
      ok: outcome === 'completed', cancelled: outcome === 'cancelled', chars: text.length, error,
      audioS: audioSeconds(bytes), firstByteMs: t.first_byte_ms, gpuTtfbMs: t.upstream_ttfb_ms, totalMs: t.total_ms, timings: t,
    };
  }

  async runWorker(index) {
    try {
      while (index < this.target) {
        const { ok } = await this.runOne(pickText(this.texts, this.random));
        if (!ok) await sleep(LOAD_FAILURE_BACKOFF_MS);
      }
    } catch (error) {
      this.log('ERROR', 'load worker crashed', { index, error: String(error) });
    } finally {
      this.workers.delete(index);
    }
  }

  async stop() {
    this.target = 0;
    this.stopRun();
    for (const exchange of this.exchanges) exchange.cancel();
    await Promise.all(this.workers.values());
  }
}
