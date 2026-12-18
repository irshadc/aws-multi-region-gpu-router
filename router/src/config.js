// Router constants and environment readers. Generic defaults live here; account-specific values come
// from the environment (set by the router launch template) and the config documents in S3 (ROUTER_CONFIG_URI).

export class ConfigError extends Error {}

// Environment.
export const ROUTER_REGION_ENV = 'ROUTER_REGION';
export const ROUTER_VPC_ID_ENV = 'ROUTER_VPC_ID';   // hub VpcId, set by the router launch template
export const ROUTER_INSTANCE_ID_ENV = 'ROUTER_INSTANCE_ID';  // this router machine (drain markers, router group)
export const ROUTER_CONFIG_URI_ENV = 'ROUTER_CONFIG_URI';    // s3://<bucket>/config
export const ROUTER_DRAIN_URI_ENV = 'ROUTER_DRAIN_URI';      // s3://<bucket>/state/drain
export const ROUTER_EVENT_KEY_ENV = 'ROUTER_EVENT_KEY';
export const UPSTREAM_TOKEN_ENV = 'UPSTREAM_TOKEN';
export const AWS_CLI_ENV = 'ROUTER_AWS_CLI';
export const DEFAULT_AWS_CLI = 'aws';            // resolved through PATH; ROUTER_AWS_CLI overrides it
export const PORT_ENV = 'PORT';
export const DEFAULT_PORT = 8080;
export const COGNITO_REGION_ENV = 'COGNITO_REGION';
export const COGNITO_USER_POOL_ID_ENV = 'COGNITO_USER_POOL_ID';
export const COGNITO_CLIENT_ID_ENV = 'COGNITO_CLIENT_ID';

export function requireEnv(name, env = process.env) {
  if (!env[name]) throw new ConfigError(`set ${name}`);
  return env[name];
}

export const awsCli = (env = process.env) => env[AWS_CLI_ENV] ?? DEFAULT_AWS_CLI;
export const upstreamToken = (env = process.env) => env[UPSTREAM_TOKEN_ENV] ?? '';

export function listenPort(env = process.env) {
  if (env[PORT_ENV] == null) return DEFAULT_PORT;
  const port = Number(env[PORT_ENV]);
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) throw new ConfigError(`${PORT_ENV} must be 1..${MAX_PORT}`);
  return port;
}

export function cognitoSettings(env = process.env) {
  return {
    region: requireEnv(COGNITO_REGION_ENV, env),
    userPoolId: requireEnv(COGNITO_USER_POOL_ID_ENV, env),
    clientId: requireEnv(COGNITO_CLIENT_ID_ENV, env),
  };
}

// AWS CLI.
export const AWS_CALL_TIMEOUT_MS = 60_000;
export const AWS_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

// Config documents under ROUTER_CONFIG_URI (written by the infra scripts; services.json also by routers).
export const REGIONS_DOC = 'regions.json';
export const REGIONS_VERSION = 1;
export const SERVICES_DOC = 'services.json';
export const SERVICES_VERSION = 1;
export const POOLS_DOC = 'pools.json';
export const POOLS_VERSION = 1;
export const CONFIG_CONTENT_TYPE = 'application/json';
export const ASG_NAME_PATTERN = /^[^\u0000-\u001f\u007f]{1,255}$/; // AWS: 1-255 chars, no control characters
export const SERVICE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
export const INSTANCE_TYPE_PATTERN = /^[a-z0-9-]+\.[a-z0-9-]+$/; // shape only: any instance type is allowed
export const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d+$/;
export const MAX_PORT = 65_535;
export const MAX_PER_MACHINE_LIMIT = 1024;
export const MAX_FIRST_BYTE_TARGET_MS = 60_000;

// Fleet discovery: a full scan of the registered ASGs (pools.json); events trigger an earlier rescan.
export const SCAN_INTERVAL_MS = 15_000;
export const RESCAN_DEBOUNCE_MS = 1_000;
export const ASG_NAMES_PER_CALL = 50;        // describe-auto-scaling-groups --auto-scaling-group-names limit
export const ASG_STATE = { ok: 'ok', notFound: 'not found', scanError: 'scan error' };
export const MAX_ASG_SIZE = 10;

// EventBridge deliveries on POST /v1/fleet/events.
export const EVENT_KEY_HEADER = 'x-router-event-key';
export const EVENT_SOURCE = 'aws.autoscaling';
export const LIFECYCLE_ACTION_TYPE = 'EC2 Instance-terminate Lifecycle Action';
export const LAUNCH_UNSUCCESSFUL_TYPE = 'EC2 Instance Launch Unsuccessful';
export const EVENT_DETAIL_TYPES = ['EC2 Instance Launch Successful', LAUNCH_UNSUCCESSFUL_TYPE,
  'EC2 Instance Terminate Successful', LIFECYCLE_ACTION_TYPE];
export const DRAIN_TIMEOUT_MS = 240_000;     // below the 300 s heartbeat timeout of the router-drain hook
export const DRAIN_POLL_MS = 1_000;
export const DRAINS_REMEMBERED = 1_000;      // finished drains kept so duplicate deliveries do nothing
export const DRAIN_HOOK_NAME = 'router-drain'; // the terminate hook layer 4 adds to every registered ASG

// Cognito sign-in for the dashboard and API (the router stack's user pool; ID tokens in an HttpOnly cookie).
export const SESSION_COOKIE = 'router_session';
export const JWKS_TIMEOUT_MS = 5_000;
export const JWKS_REFRESH_MIN_MS = 60_000;

// HTTP.
export const MAX_BODY_BYTES = 16 * 1024;     // router JSON bodies; proxied bodies stream without a limit
export const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
export const SERVER_KEEP_ALIVE_MS = 65_000;  // longer than the ALB idle timeout so the ALB closes first
export const SERVER_HEADERS_TIMEOUT_MS = 66_000;

// Routing.
export const QUEUE_TIMEOUT_MS = 10_000;       // how long a request may wait for a free slot
export const MAX_ATTEMPTS = 2;                // first machine plus one failover before any byte is sent
export const UPSTREAM_CONNECT_TIMEOUT_MS = 2_000;
export const UPSTREAM_IDLE_TIMEOUT_MS = 30_000; // max gap between upstream chunks
export const EXTRA_SOCKETS_FOR_HEARTBEAT = 2;
export const UPSTREAM_TOKEN_HEADER = 'x-upstream-token';

// Heartbeats (health probes).
export const HEARTBEAT_INTERVAL_MS = 2_000;
export const HEARTBEAT_TIMEOUT_MS = 2_000;
export const HEARTBEAT_FAILURES_TO_EVICT = 2;

// Adaptive per-machine cap, only for services with firstByteTargetMs: lower it when upstream TTFB p95
// is over target (plus the machine's network RTT), raise it slowly when under.
export const CAP_ADJUST_INTERVAL_MS = 10_000;
export const CAP_MIN_SAMPLES = 20;
export const CAP_DECREASE_FACTOR = 0.9;
export const CAP_INCREASE_STEP = 1;
export const CAP_FLOOR = 1;

// Latency steering: a machine whose recent TTFB p95 is over target is skipped while any other machine
// under target has a free slot.
export const STEER_WINDOW_MS = 15_000;
export const STEER_MIN_SAMPLES = 10;

// Telemetry.
export const STATS_WINDOW = 100;     // latest completed requests behind each machine's and region's p50 / p95
export const SNAPSHOT_INTERVAL_MS = 1_000;
export const SUBSCRIBER_QUEUE_SIZE = 2_000;
export const SSE_PING_MS = 15_000;
export const SSE_FLUSH_MS = 100;
export const SSE_MAX_BATCH = 200;
export const RECENT_REQUESTS = 500;
export const ERROR_TEXT_MAX = 160;

export const log = (level, msg, fields = {}) =>
  console.log(JSON.stringify({ level, msg, t: new Date().toISOString(), ...fields }));
