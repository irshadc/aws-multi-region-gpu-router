// Rolling latency windows with nearest-rank percentiles.

export const TIMING_FIELDS = ['queue_ms', 'select_ms', 'connect_ms', 'upstream_headers_ms', 'upstream_ttfb_ms',
  'first_byte_ms', 'stream_ms', 'total_ms'];

export function percentile(values, pct) {
  if (values.length === 0) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((pct / 100) * ordered.length));
  return ordered[rank - 1];
}

class Ring {
  constructor(size) {
    this.size = size;
    this.items = [];
    this.next = 0;
  }

  push(value) {
    if (this.items.length < this.size) this.items.push(value);
    else this.items[this.next] = value;
    this.next = (this.next + 1) % this.size;
  }
}

export class RollingStats {
  constructor(window) {
    this.rings = Object.fromEntries(TIMING_FIELDS.map(field => [field, new Ring(window)]));
  }

  add(timings) {
    for (const field of TIMING_FIELDS) {
      const value = timings[field];
      if (value != null) this.rings[field].push(value);
    }
  }

  summary() {
    return Object.fromEntries(TIMING_FIELDS.map(field => {
      const values = this.rings[field].items;
      return [field, { p50: percentile(values, 50), p95: percentile(values, 95), p99: percentile(values, 99), n: values.length }];
    }));
  }
}
