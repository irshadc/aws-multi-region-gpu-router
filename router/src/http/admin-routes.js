// Signed-in routes for the services config and the fleet: limits per service and instance type, the
// fleet view and ASG sizing.
import { awsErrorText } from '../aws.js';
import * as config from '../config.js';
import { ServicesError } from '../registry/services.js';
import { parseAsgSizes, parseStreamLimit } from '../validation.js';
import { fail, ok, readJson } from './respond.js';

const LIMIT_PATH = /^\/v1\/services\/([a-z][a-z0-9-]{0,62})\/limits\/([a-z0-9.-]+)$/;
const ASG_PATH = /^\/v1\/fleet\/asgs\/([a-z0-9-]+)\/([A-Za-z0-9._%-]+)$/;

// Services with their limits and the caps of their machines right now.
export function servicesView(services, pool) {
  const snapshot = services.snapshot();
  const machines = pool.snapshotMachines();
  return {
    ...snapshot,
    services: snapshot.services.map(s => ({
      ...s,
      machines: machines.filter(m => m.service === s.name).map(m => ({
        id: m.id, region: m.region, instance_type: m.instance_type, state: m.state, limit: m.limit, cap: m.cap, active: m.active,
      })),
    })),
  };
}

export function createAdminRoutes({ services, pool, fleet, bus }) {
  async function setLimit(req, res, serviceName, instanceType) {
    if (!services.service(serviceName)) return fail(res, 404, 'unknown_service', `no service ${serviceName}`);
    const maxStreams = parseStreamLimit(await readJson(req));
    try {
      await services.setLimit(serviceName, instanceType, maxStreams);
    } catch (error) {
      if (error instanceof ServicesError) return fail(res, 422, 'invalid_input', error.message);
      config.log('ERROR', 'services write failed', { service: serviceName, instance_type: instanceType, error: awsErrorText(error) });
      return fail(res, 502, 'config_write_failed', `could not save ${config.SERVICES_DOC} (or another router changed it); the limit is unchanged`);
    }
    pool.applyLimits();
    bus.publish({ type: 'stream_limit', service: serviceName, instance_type: instanceType, max_streams: maxStreams });
    return ok(res, servicesView(services, pool));
  }

  async function resize(req, res, region, name) {
    const sizes = parseAsgSizes(await readJson(req));
    const asg = await fleet.update(region, name, sizes);
    bus.publish({ type: 'asg', region: asg.region, name: asg.name, min: asg.min, desired: asg.desired, max: asg.max });
    return ok(res, asg);
  }

  // Returns true when the request was handled.
  return async function adminRoute(req, res, method, pathname) {
    const limit = pathname.match(LIMIT_PATH);
    const asg = pathname.match(ASG_PATH);
    if (method === 'GET' && pathname === '/v1/services') ok(res, servicesView(services, pool));
    else if (method === 'GET' && pathname === '/v1/fleet') ok(res, fleet.snapshot());
    else if (method === 'PUT' && limit) await setLimit(req, res, limit[1], limit[2]);
    else if (method === 'PUT' && asg) await resize(req, res, asg[1], decodeURIComponent(asg[2]));
    else return false;
    return true;
  };
}
