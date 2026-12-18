// Shared formatting helpers for dashboard components.
export const ms = value => (value == null ? '—' : String(Math.round(value)));
export const pair = metric => (metric == null ? '—' : `${ms(metric.p50)} / ${ms(metric.p95)}`);

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ESCAPES[c]);

// Stable colour per machine id so tiles and chart lines match.
const PALETTE = ['#e46a21', '#2f6fb3', '#257a55', '#8c4fff', '#b53f3f', '#a86b00', '#0f8b8d', '#6b4f2a'];
const assigned = new Map();
export function machineColor(id) {
  if (!assigned.has(id)) assigned.set(id, PALETTE[assigned.size % PALETTE.length]);
  return assigned.get(id);
}
