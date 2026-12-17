// Services config from services.json in the config store: what each service listens on and how many
// streams each instance type gets. Loaded at startup (fail fast), re-read on every fleet scan, and
// written back (store first, then memory) when a signed-in user changes a limit. The write carries the
// ETag of the last read, so with several routers a change made by another router is never overwritten.
import * as config from '../config.js';

export class ServicesError extends Error {}

const isInt = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

function checkLimits(limits, maxPerMachine, where) {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) throw new ServicesError(`${where}.limits must be an object`);
  for (const [type, value] of Object.entries(limits)) {
    if (!config.INSTANCE_TYPE_PATTERN.test(type)) throw new ServicesError(`${where}.limits: ${type} is not an instance type`);
    if (!isInt(value, 1, maxPerMachine)) throw new ServicesError(`${where}.limits.${type}: integer from 1 to ${maxPerMachine}`);
  }
}

function checkService(raw, index) {
  const where = `${config.SERVICES_DOC} services[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ServicesError(`${where} must be an object`);
  if (typeof raw.name !== 'string' || !config.SERVICE_NAME_PATTERN.test(raw.name)) {
    throw new ServicesError(`${where}.name must match ${config.SERVICE_NAME_PATTERN}`);
  }
  if (!isInt(raw.port, 1, config.MAX_PORT)) throw new ServicesError(`${where}.port: integer from 1 to ${config.MAX_PORT}`);
  if (typeof raw.health !== 'string' || !raw.health.startsWith('/')) throw new ServicesError(`${where}.health must start with /`);
  if (!isInt(raw.maxPerMachine, 1, config.MAX_PER_MACHINE_LIMIT)) {
    throw new ServicesError(`${where}.maxPerMachine: integer from 1 to ${config.MAX_PER_MACHINE_LIMIT}`);
  }
  if (raw.firstByteTargetMs != null && !isInt(raw.firstByteTargetMs, 1, config.MAX_FIRST_BYTE_TARGET_MS)) {
    throw new ServicesError(`${where}.firstByteTargetMs: integer from 1 to ${config.MAX_FIRST_BYTE_TARGET_MS}`);
  }
  checkLimits(raw.limits, raw.maxPerMachine, where);
}

// Validates the parameter value. Unknown fields are kept so a write-back never drops what infra seeded.
export function parseServices(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ServicesError(`${config.SERVICES_DOC} is not JSON`);
  }
  if (doc?.version !== config.SERVICES_VERSION) throw new ServicesError(`${config.SERVICES_DOC}: version must be ${config.SERVICES_VERSION}`);
  if (!Array.isArray(doc.services) || doc.services.length === 0) throw new ServicesError(`${config.SERVICES_DOC}: services must be a non-empty list`);
  doc.services.forEach(checkService);
  const names = doc.services.map(s => s.name);
  if (new Set(names).size !== names.length) throw new ServicesError(`${config.SERVICES_DOC}: duplicate service name`);
  return doc;
}

async function readDocument(store) {
  const { text, etag } = await store.read(config.SERVICES_DOC);
  return { doc: parseServices(text), etag };
}

export class ServicesStore {
  constructor({ store, doc, etag }) {
    this.store = store;
    this.doc = doc;
    this.etag = etag;
    this.writes = 0;          // a re-read that started before a write must not undo it
    this.lastError = null;
    this.refreshedAt = new Date().toISOString();
  }

  static async load(store) {
    return new ServicesStore({ store, ...(await readDocument(store)) });
  }

  // After startup a failed or invalid read keeps the config in memory and shows the error.
  async refresh() {
    const writesBefore = this.writes;
    try {
      const { doc, etag } = await readDocument(this.store);
      if (this.writes === writesBefore) Object.assign(this, { doc, etag });
      this.lastError = null;
    } catch (error) {
      this.lastError = (error.stderr?.trim() || error.message).slice(0, config.ERROR_TEXT_MAX);
    }
    this.refreshedAt = new Date().toISOString();
  }

  service(name) { return this.doc.services.find(s => s.name === name) ?? null; }
  names() { return this.doc.services.map(s => s.name); }

  // undefined when the service has no limit for the type: such machines get no traffic.
  limit(serviceName, instanceType) { return this.service(serviceName)?.limits[instanceType]; }

  async setLimit(serviceName, instanceType, value) {
    const service = this.service(serviceName);
    if (!service) throw new ServicesError(`unknown service ${serviceName}`);
    if (!config.INSTANCE_TYPE_PATTERN.test(instanceType)) throw new ServicesError(`${instanceType} is not an instance type`);
    if (!isInt(value, 1, service.maxPerMachine)) throw new ServicesError(`max_streams: integer from 1 to ${service.maxPerMachine}`);
    const next = structuredClone(this.doc);
    next.services.find(s => s.name === serviceName).limits[instanceType] = value;
    this.writes += 1;
    // A failed write (including another router's change since our read) leaves memory unchanged; the
    // next scan re-reads the document.
    const etag = await this.store.write(config.SERVICES_DOC, JSON.stringify(next), this.etag);
    Object.assign(this, { doc: next, etag });
    return service.name;
  }

  snapshot() {
    return {
      services: this.doc.services.map(s => ({
        name: s.name, port: s.port, health: s.health, max_per_machine: s.maxPerMachine,
        first_byte_target_ms: s.firstByteTargetMs ?? null, limits: { ...s.limits },
      })),
      refreshed_at: this.refreshedAt,
      error: this.lastError,
    };
  }
}
