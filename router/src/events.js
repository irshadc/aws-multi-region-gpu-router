// In-process telemetry fan-out. Publishing never blocks the audio path.

export const nowMs = () => Math.round(Date.now() * 10) / 10;

export class EventBus {
  constructor(queueSize) {
    this.queueSize = queueSize;
    this.subscribers = new Set();
    this.dropped = 0;
  }

  // Each subscriber gets a bounded queue; a slow dashboard loses events instead of slowing audio.
  subscribe() {
    const subscriber = { queue: [] };
    this.subscribers.add(subscriber);
    return subscriber;
  }

  unsubscribe(subscriber) {
    this.subscribers.delete(subscriber);
  }

  publish(event) {
    event.t ??= nowMs();
    for (const subscriber of this.subscribers) {
      if (subscriber.queue.length >= this.queueSize) this.dropped += 1;
      else subscriber.queue.push(event);
    }
  }
}
