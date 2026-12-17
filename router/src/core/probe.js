// Health probe: GET http://<private-ip>:<port><health>. A machine takes traffic after its first 2xx;
// HEARTBEAT_FAILURES_TO_EVICT failures in a row turn a healthy machine unhealthy.
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import * as config from '../config.js';
import { HEALTH } from './machine.js';

const isSuccess = status => status >= 200 && status < 300;

function getStatus(url, agent, headers) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { agent, headers, signal: AbortSignal.timeout(config.HEARTBEAT_TIMEOUT_MS) }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
      response.on('error', reject);
    });
    request.on('error', reject);
  });
}

// Returns true when the machine just became healthy (so queued requests can be woken).
export async function probeMachine(machine) {
  const started = performance.now();
  let error = null;
  try {
    const status = await getStatus(`${machine.origin}${machine.spec.health}`, machine.agent, machine.headers);
    if (!isSuccess(status)) error = `health status ${status}`;
  } catch (failure) {
    error = `health ${failure.code ?? failure.name}`;
  }
  if (!error) {
    machine.recordHeartbeat(performance.now() - started);
    machine.heartbeatFailures = 0;
    machine.lastError = null;
    const recovered = machine.health !== HEALTH.healthy;
    machine.health = HEALTH.healthy;
    return recovered;
  }
  machine.heartbeatFailures += 1;
  machine.lastError = error;
  if (machine.health === HEALTH.healthy && machine.heartbeatFailures >= config.HEARTBEAT_FAILURES_TO_EVICT) {
    machine.health = HEALTH.unhealthy;
  }
  return false;
}
