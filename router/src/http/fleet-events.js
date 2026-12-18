// POST /v1/fleet/events: EventBridge API destination deliveries. No Cognito; the connection sends the
// x-router-event-key header, compared in constant time with ROUTER_EVENT_KEY.
import { createHash, timingSafeEqual } from 'node:crypto';
import * as config from '../config.js';
import { EventError, parseFleetEvent } from '../fleet/lifecycle.js';
import { fail, readJson, sendJson } from './respond.js';

const digest = value => createHash('sha256').update(String(value)).digest();

// Hashing first gives equal-length buffers, so the comparison time does not depend on the key length.
export function eventKeyMatches(given, expected) {
  if (typeof given !== 'string' || !given) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

export function createFleetEventsHandler({ eventKey, fleet, drainer }) {
  if (!eventKey) throw new config.ConfigError(`set ${config.ROUTER_EVENT_KEY_ENV}`);
  return async function handleFleetEvent(req, res) {
    if (!eventKeyMatches(req.headers[config.EVENT_KEY_HEADER], eventKey)) {
      return fail(res, 401, 'unauthenticated', `send a valid ${config.EVENT_KEY_HEADER} header`);
    }
    let event;
    try {
      event = parseFleetEvent(await readJson(req));
    } catch (error) {
      if (error instanceof EventError) return fail(res, 422, 'invalid_event', error.message);
      throw error;
    }
    // Replying 2xx for a region or ASG the router does not scan stops EventBridge from retrying it.
    const reason = !fleet.regions.has(event.region) ? `region ${event.region} is not registered`
      : !fleet.isRegistered(event.region, event.asg) ? `ASG ${event.asg} is not registered in ${event.region}` : null;
    if (reason) {
      config.log('WARN', 'event ignored', { region: event.region, asg: event.asg, detail_type: event.detailType, reason });
      return sendJson(res, 202, { data: { accepted: false, reason }, error: null });
    }
    fleet.requestRescan(event.region);
    const drain = event.detailType === config.LIFECYCLE_ACTION_TYPE ? drainer.add(event) : null;
    config.log('INFO', 'fleet event', { region: event.region, detail_type: event.detailType, asg: event.asg,
      instance_id: event.instanceId, drain });
    return sendJson(res, 202, { data: { accepted: true, rescan: event.region, drain }, error: null });
  };
}
