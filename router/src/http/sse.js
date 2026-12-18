// Server-sent events: a snapshot on connect, then batched bus events. A slow client loses events
// (bounded queue in the bus) instead of slowing the proxy path.
import * as config from '../config.js';

export class SseHub {
  constructor(bus, snapshot) {
    this.bus = bus;
    this.snapshot = snapshot;
    this.clients = new Set();
  }

  open(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const subscriber = this.bus.subscribe();
    res.write(`data: ${JSON.stringify([this.snapshot()])}\n\n`);
    let lastWrite = Date.now();
    let blocked = false;
    const flush = setInterval(() => {
      if (blocked) return;
      if (subscriber.queue.length === 0) {
        if (Date.now() - lastWrite < config.SSE_PING_MS) return;
        blocked = !res.write(': ping\n\n');
      } else {
        const batch = subscriber.queue.splice(0, config.SSE_MAX_BATCH);
        blocked = !res.write(`data: ${JSON.stringify(batch)}\n\n`);
      }
      lastWrite = Date.now();
    }, config.SSE_FLUSH_MS);
    res.on('drain', () => { blocked = false; });
    const client = { res, flush, subscriber };
    this.clients.add(client);
    req.on('close', () => {
      clearInterval(flush);
      this.bus.unsubscribe(subscriber);
      this.clients.delete(client);
    });
  }

  close() {
    for (const client of this.clients) {
      clearInterval(client.flush);
      client.res.end();
    }
  }
}
