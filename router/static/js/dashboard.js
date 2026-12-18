// Wires telemetry (SSE), machine tiles, ASGs, limits, charts and tables. Test client panels (one per
// plugged client, e.g. a TTS player) load from /clients/<name>/panel.js when the snapshot lists them.
// Two tabs: Router and performance, and Benchmark (the client panels); the URL hash keeps the choice.
import { createAsgs } from './asgs.js';
import { signIn } from './auth.js';
import { createCharts } from './charts.js';
import { esc, ms, pair } from './format.js';
import { createLimits } from './limits.js';
import { createNodes } from './nodes.js';

const $ = id => document.getElementById(id);
await signIn(); // the dashboard and its API calls start only after sign-in
const FEED_ROWS = 120;
const FEED_KEEP = 500;
const state = { feed: [], feedFrozen: null, panels: new Map() };
const nodes = createNodes($('nodes'));
const charts = createCharts({ active: $('chart-active'), rate: $('chart-rate'), ttfb: $('chart-ttfb') });
const asgs = createAsgs({ rows: $('asg-rows'), machines: $('fleet-machine-rows'), error: $('asg-error'), meta: $('fleet-meta'),
  bulkInput: $('asg-bulk-desired'), bulkButton: $('asg-bulk-apply') });
const limits = createLimits({ rows: $('limit-rows'), error: $('limit-error'), meta: $('limits-meta') });
const stageClass = stage => (stage === 'completed' ? 'ok' : stage === 'failed' ? 'bad' : '');
const VIEWS = ['router', 'benchmark'];

function showView(name) {
  const view = VIEWS.includes(name) ? name : VIEWS[0];
  for (const tab of document.querySelectorAll('.tab')) tab.setAttribute('aria-selected', String(tab.dataset.view === view));
  for (const id of VIEWS) $(`view-${id}`).hidden = id !== view;
}
for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => { location.hash = tab.dataset.view; });
window.addEventListener('hashchange', () => showView(location.hash.slice(1)));
showView(location.hash.slice(1));

// force: redraw a paused table (filter change, pause/resume); live events skip it while paused.
function drawFeed(force = false) {
  if (state.feedFrozen && !force) return;
  const browserOnly = $('feed-browser-only').checked;
  const rows = (state.feedFrozen ?? state.feed).filter(e => !browserOnly || e.source === 'browser').slice(0, FEED_ROWS);
  $('feed-rows').innerHTML = rows.map(e => {
    const t = e.timings ?? {};
    return `<tr><td>${new Date(e.t ?? Date.now()).toLocaleTimeString()}</td><td>${esc((e.id ?? '').slice(0, 8))}</td>`
      + `<td>${esc(e.source ?? '—')}</td><td>${esc(e.service ?? '—')}</td><td>${esc(e.machine ?? '—')}</td>`
      + `<td class="${stageClass(e.stage)}">${esc(e.stage ?? '—')}</td><td>${e.attempts ?? '—'}</td>`
      + `<td>${ms(t.queue_ms)}</td><td>${t.select_ms == null ? '—' : t.select_ms.toFixed(2)}</td><td>${ms(t.failover_ms)}</td>`
      + `<td>${ms(t.connect_ms)}</td><td>${ms(t.upstream_headers_ms)}</td><td>${ms(t.upstream_ttfb_ms)}</td>`
      + `<td>${ms(t.first_byte_ms)}</td><td>${ms(t.stream_ms)}</td><td>${ms(t.total_ms)}</td>`
      + `<td>${e.bytes ?? '—'}</td><td>${esc(e.error ?? '—')}</td></tr>`;
  }).join('');
}

function drawTraffic(s) {
  const t = s.totals ?? {};
  const machines = s.machines ?? [];
  const healthy = machines.filter(m => m.state === 'healthy');
  const inFlight = machines.reduce((sum, m) => sum + m.active, 0);
  const capacity = healthy.reduce((sum, m) => sum + m.cap, 0);
  const group = s.fleet?.router?.group;
  const stat = (label, value, bad = false) => `<div class="stat${bad ? ' bad' : ''}">${label}<strong>${value}</strong></div>`;
  $('traffic-stats').innerHTML = [
    stat('Machines ready', `${healthy.length} / ${machines.length}`, healthy.length === 0),
    stat('In flight (this router)', `${inFlight} / ${capacity}`),
    stat('Queued', s.queued ?? 0),
    stat('Completed', t.completed ?? 0),
    stat('Failed', t.failed ?? 0, (t.failed ?? 0) > 0),
    stat('Routers', group?.routers?.length ?? 1, Boolean(group?.error)),
  ].join('');
  $('router-group').textContent = group
    ? `(served by ${group.instance_id}; each router admits limit / ${group.routers.length} streams per machine)` : '';
}

// One panel per plugged client; its module default-exports mount(container) -> { update(clientSnapshot), onEvent(e) }.
async function syncPanels(clients = {}) {
  $('no-clients').hidden = Object.keys(clients).length > 0;
  for (const name of Object.keys(clients)) {
    if (state.panels.has(name)) continue;
    state.panels.set(name, null);
    const container = document.createElement('div');
    container.className = 'client-panel';
    $('client-panels').append(container);
    try {
      const { default: mount } = await import(`/clients/${encodeURIComponent(name)}/panel.js`);
      state.panels.set(name, await mount(container));
    } catch (error) {
      container.textContent = `Client panel ${name} failed to load: ${error.message}`;
    }
  }
  for (const [name, panel] of state.panels) panel?.update?.(clients[name]);
}

function drawSnapshot(s) {
  drawTraffic(s);
  void syncPanels(s.clients);
  nodes.render(s.machines ?? []);
  asgs.render(s.fleet);
  limits.render(s.services, s.machines ?? []);
  charts.add(s);
  $('region-rows').innerHTML = (s.regions ?? []).map(r => `<tr><td>${esc(r.region)}</td><td class="${r.healthy ? 'ok' : 'bad'}">${r.machines}</td>`
    + `<td>${ms(r.heartbeat_ms)}</td><td>${r.active} / ${r.max_inflight}</td><td>${r.completed}</td><td>${r.failures}</td>`
    + ['queue_ms', 'select_ms', 'connect_ms', 'upstream_headers_ms', 'upstream_ttfb_ms', 'first_byte_ms', 'stream_ms', 'total_ms']
      .map(f => `<td>${pair(r.metrics?.[f])}</td>`).join('') + '</tr>').join('');
  $('feed-dropped').textContent = s.dropped_events ? `${s.dropped_events} telemetry events dropped` : '';
  if (s.router) $('router-health').textContent = `Router loop p99 ${s.router.event_loop_p99_ms} ms · ${s.router.rss_mb} MB`;
}

function onEvents(batch) {
  let feedChanged = false;
  for (const e of batch) {
    if (e.type === 'snapshot') {
      drawSnapshot(e);
      continue;
    }
    if (e.type !== 'request') continue;
    if (e.stage === 'routed') nodes.flash(e.machine);
    state.feed.unshift(e);
    feedChanged = true;
    for (const panel of state.panels.values()) panel?.onEvent?.(e);
  }
  if (feedChanged) {
    state.feed.length = Math.min(state.feed.length, FEED_KEEP);
    drawFeed();
  }
}

const events = new EventSource('/v1/events');
events.onopen = () => { $('telemetry-status').textContent = 'Live'; $('telemetry-status').dataset.state = 'ok'; };
events.onerror = () => { $('telemetry-status').textContent = 'Reconnecting'; $('telemetry-status').dataset.state = 'bad'; };
events.onmessage = e => onEvents(JSON.parse(e.data));

$('feed-browser-only').addEventListener('change', () => drawFeed(true));
// Pause freezes the table on a snapshot for analysis; events keep arriving and show on Resume.
$('feed-pause').addEventListener('click', () => {
  state.feedFrozen = state.feedFrozen ? null : state.feed.slice();
  $('feed-pause').textContent = state.feedFrozen ? 'Resume' : 'Pause';
  $('feed-pause').setAttribute('aria-pressed', String(Boolean(state.feedFrozen)));
  drawFeed(true);
});
