// Router HTTP server: sign-in, the generic proxy (/v1/svc/<service>/<path>), services and fleet routes,
// EventBridge deliveries, SSE telemetry and the static dashboard. Test clients (src/clients/) plug in
// through `clients`; the core never imports them.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import * as config from '../config.js';
import { AuthError } from '../auth.js';
import { EventBus } from '../events.js';
import { MachinePool, upstreamHeaders } from '../core/pool.js';
import { Proxy, RoutingError } from '../core/proxy.js';
import { AsgChangeError } from '../fleet/asg-sizing.js';
import { Fleet } from '../fleet/fleet.js';
import { DrainCoordinator } from '../fleet/lifecycle.js';
import { ValidationError } from '../validation.js';
import { createAdminRoutes } from './admin-routes.js';
import { createFleetEventsHandler } from './fleet-events.js';
import path from 'node:path';
import { CLIENTS_DIR, fail, HttpError, ok, readJson, relay, serveStatic } from './respond.js';
import { SseHub } from './sse.js';

const PROXY_PATH = /^\/v1\/svc\/([a-z][a-z0-9-]{0,62})(\/.*)?$/;
// A plugged test client's dashboard panel: /clients/<name>/<file> from src/clients/<name>/static.
const CLIENT_STATIC_PATH = /^\/clients\/([a-z][a-z0-9-]{0,40})(\/.+)$/;

// HttpOnly so page scripts cannot read it; it rides on fetch, EventSource and <audio src> alike.
const sessionCookie = (value, maxAgeS) =>
  `${config.SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAgeS}; HttpOnly; Secure; SameSite=Strict`;

function routeError(res, error, req) {
  if (res.headersSent) return void res.destroy();
  if (error instanceof ValidationError) return fail(res, 422, 'invalid_input', error.message);
  if (error instanceof HttpError || error instanceof AsgChangeError) return fail(res, error.status, error.code, error.message);
  if (error instanceof RoutingError) {
    return fail(res, error.status, error.code, error.message, error.status === 503 ? { 'retry-after': '1' } : {});
  }
  config.log('ERROR', 'unhandled', { path: req.url, error: String(error?.stack ?? error) });
  return fail(res, 500, 'internal_error', 'something went wrong');
}

// services: a ServicesStore. auth: { publicConfig(), verify(token), authenticate(req) }, normally CognitoAuth.
// aws: AWS CLI runner. store: the ConfigStore. regions, pools: registry read at startup.
// routerGroup: a RouterGroup. markers: DrainMarkers. clients: [core => { name, route, snapshot, stop }].
export function createRouter({ services, auth, aws, store, routerRegion, routerVpcId, regions, pools, routerGroup, markers,
  eventKey, token = '', random, clients = [], drain = {}, rescanDebounceMs } = {}) {
  for (const [name, value] of Object.entries({ services, auth, aws, store, routerRegion, routerVpcId, regions, pools, routerGroup, markers })) {
    if (!value) throw new config.ConfigError(`${name} is required`);
  }
  const bus = new EventBus(config.SUBSCRIBER_QUEUE_SIZE);
  const pool = new MachinePool({ services, headers: upstreamHeaders(token), random,
    onCapChange: change => bus.publish({ type: 'cap', ...change }) });
  const proxy = new Proxy(pool, bus);
  const drainer = new DrainCoordinator({ aws, pool, routerGroup, markers, ...drain });
  const fleet = new Fleet({ aws, store, routerRegion, routerVpcId, regions, pools, pool, services, routerGroup, drains: drainer,
    rescanDebounceMs, onChange: change => bus.publish({ type: 'fleet', ...change }) });
  const handleFleetEvent = createFleetEventsHandler({ eventKey, fleet, drainer });
  const adminRoute = createAdminRoutes({ services, pool, fleet, bus });
  // Everything a test client may use; clients import no router code.
  const core = {
    proxy, pool, bus, respond: { readJson, ok, fail, relay }, log: config.log,
    isRoutingError: error => error instanceof RoutingError || Boolean(error?.code),
  };
  const plugged = clients.map(factory => factory(core));
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  const startedAt = Date.now();
  const timers = [];

  const snapshot = () => ({
    type: 'snapshot',
    regions: pool.snapshotRegions(),
    machines: pool.snapshotMachines(),
    totals: { ...proxy.totals },
    queued: pool.queued(),
    fleet: fleet.snapshot(),
    services: services.snapshot(),
    clients: Object.fromEntries(plugged.filter(c => c.snapshot).map(c => [c.name, c.snapshot()])),
    dropped_events: bus.dropped,
    router: {
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      rss_mb: Math.round(process.memoryUsage.rss() / 1048576),
      event_loop_p99_ms: Math.round(loopDelay.percentile(99) / 1e4) / 100,
    },
  });
  const sse = new SseHub(bus, snapshot);

  // Browser signed in with Cognito: exchange its ID token ({ id_token } body) for the session cookie.
  async function startSession(req, res) {
    const idToken = (await readJson(req))?.id_token;
    if (typeof idToken !== 'string' || !idToken) return fail(res, 401, 'unauthenticated', 'send the Cognito ID token as id_token');
    let claims;
    try {
      claims = await auth.verify(idToken);
    } catch (error) {
      if (error instanceof AuthError) return fail(res, 401, 'unauthenticated', error.message);
      throw error;
    }
    const maxAgeS = Math.max(0, Math.floor(claims.exp - Date.now() / 1000));
    return ok(res, { email: claims.email ?? null, expires_at: claims.exp }, { 'set-cookie': sessionCookie(idToken, maxAgeS) });
  }

  // ANY /v1/svc/<service>/<path>: body, headers and response pass through unchanged.
  async function forward(req, res, url, match) {
    const service = match[1];
    if (!services.service(service)) return fail(res, 404, 'unknown_service', `no service ${service}`);
    const exchange = await proxy.forward({
      service, path: `${match[2] ?? '/'}${url.search}`, method: req.method, headers: req.headers, body: req,
      source: 'proxy', id: randomUUID().replaceAll('-', ''), meta: {},
    });
    return relay(res, exchange);
  }

  async function publicRoute(req, res, method, pathname) {
    if (method === 'GET' && pathname === '/healthz') return ok(res, { status: 'ok' });
    if (method === 'GET' && pathname === '/readyz') {
      const ready = pool.healthyMachines();
      if (!ready.length) return fail(res, 503, 'no_healthy_machine', 'no machine passed its health probe');
      return ok(res, { ready: true, healthy_machines: ready });
    }
    if (method === 'GET' && pathname === '/v1/auth/config') return ok(res, auth.publicConfig());
    if (method === 'POST' && pathname === '/v1/session') return startSession(req, res);
    if (method === 'DELETE' && pathname === '/v1/session') return ok(res, { signed_out: true }, { 'set-cookie': sessionCookie('', 0) });
    if (method === 'POST' && pathname === '/v1/fleet/events') return handleFleetEvent(req, res);
    return false;
  }

  async function signedInRoute(req, res, method, url, user) {
    const { pathname } = url;
    if (method === 'GET' && pathname === '/v1/session') {
      return ok(res, { email: user.email ?? null, username: user['cognito:username'] ?? null, expires_at: user.exp ?? null });
    }
    const proxyMatch = pathname.match(PROXY_PATH);
    if (proxyMatch) return forward(req, res, url, proxyMatch);
    if (await adminRoute(req, res, method, pathname)) return true;
    if (method === 'GET' && pathname === '/v1/events') return sse.open(req, res);
    if (method === 'GET' && pathname.startsWith('/v1/requests/')) {
      const record = proxy.recent.get(pathname.slice('/v1/requests/'.length));
      if (!record) return fail(res, 404, 'not_found', 'request not found or still running');
      return ok(res, record);
    }
    for (const client of plugged) {
      if (await client.route(req, res, method, url)) return true;
    }
    return fail(res, 404, 'not_found', 'not found');
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://router');
    const { method } = req;
    if ((await publicRoute(req, res, method, url.pathname)) !== false) return;
    if (url.pathname.startsWith('/v1/')) {
      const user = await auth.authenticate(req);
      if (!user) return fail(res, 401, 'unauthenticated', 'sign in required');
      return signedInRoute(req, res, method, url, user);
    }
    if (method !== 'GET' && method !== 'HEAD') return fail(res, 405, 'method_not_allowed', 'method not allowed');
    const clientMatch = url.pathname.match(CLIENT_STATIC_PATH);
    if (clientMatch) {
      if (!plugged.some(c => c.name === clientMatch[1])) return fail(res, 404, 'not_found', 'not found');
      return serveStatic(res, clientMatch[2], path.join(CLIENTS_DIR, clientMatch[1], 'static'));
    }
    return serveStatic(res, url.pathname);
  }

  const server = http.createServer((req, res) => route(req, res).catch(error => routeError(res, error, req)));
  server.keepAliveTimeout = config.SERVER_KEEP_ALIVE_MS;
  server.headersTimeout = config.SERVER_HEADERS_TIMEOUT_MS;

  // The first scan and probe finish before the server listens, so readiness is real from the first request.
  async function start() {
    loopDelay.enable();
    await fleet.scanAll();
    await pool.probeOnce();
    const repeat = (fn, every) => timers.push(setInterval(fn, every));
    repeat(() => void pool.probeOnce(), config.HEARTBEAT_INTERVAL_MS);
    repeat(() => pool.adjustCaps(), config.CAP_ADJUST_INTERVAL_MS);
    repeat(() => bus.publish(snapshot()), config.SNAPSHOT_INTERVAL_MS);
    repeat(() => void fleet.scanAll(), config.SCAN_INTERVAL_MS);
    drainer.start();
  }

  async function stop() {
    timers.forEach(clearInterval);
    drainer.stop();
    fleet.stop();
    loopDelay.disable();
    sse.close();
    await Promise.all(plugged.map(c => c.stop?.()));
    pool.close();
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }

  return { server, start, stop, pool, proxy, fleet, drainer, bus, snapshot, clients: plugged };
}
