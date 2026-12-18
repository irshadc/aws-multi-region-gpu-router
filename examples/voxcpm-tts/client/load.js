// Server-side load: N requests per second in send or fill mode (rate-load.js), until stopped.
// Load runs in the router process so it is not capped by the browser's six connections per origin;
// it goes through the same generic proxy as every other request.
import { randomUUID } from 'node:crypto';
import { RateRun } from './rate-load.js';
import { MP3_KBPS } from './tts-input.js';

const audioSeconds = bytes => (bytes * 8) / (MP3_KBPS * 1000);

export class LoadController {
  // speak(text, source, id) -> Exchange. log(level, msg, fields). isRoutingError(error): an outcome the
  // router already recorded (no free machine, upstream failure), not a bug. freeSlots() and
  // onSlotFree(listener): the service's slots in the router pool, for fill mode.
  constructor({ speak, texts, log, isRoutingError, freeSlots, onSlotFree }) {
    Object.assign(this, { speak, texts, log, isRoutingError, freeSlots, onSlotFree });
    this.exchanges = new Set();
    this.run = null;
  }

  // A new run replaces the previous one; the previous one's in-flight requests still finish.
  start({ mode, rate }) {
    this.run?.stop();
    this.run = new RateRun(index => this.runOne(this.texts[index % this.texts.length]), { mode, rate },
      { freeSlots: this.freeSlots, onSlotFree: this.onSlotFree });
    this.run.start().catch(error => this.log('ERROR', 'rate run crashed', { mode, error: String(error) }));
    return this.status();
  }

  // Changes the running run's rate in place; false when no run is running.
  setRate(rate) {
    if (this.run?.phase !== 'running') return false;
    this.run.setRate(rate);
    return true;
  }

  // Stop: the backlog is dropped and in-flight requests finish.
  stopRun() {
    this.run?.stop();
    return this.status();
  }

  status() {
    return { texts_available: this.texts.length, run: this.run?.status() ?? null };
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

  // Router shutdown: in-flight requests are cancelled too.
  async stop() {
    this.run?.stop();
    for (const exchange of this.exchanges) exchange.cancel();
  }
}
