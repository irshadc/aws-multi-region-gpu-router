// Registered Auto Scaling groups from pools.json in the config store: which ASG in which region serves
// which service. Infra writes it (layer 4, 4-register-asg.sh); the router only reads it. The router
// discovers exactly these ASGs; port and health path come from the service config. An empty list is
// valid: the router runs before any ASG is registered.
import * as config from '../config.js';

export class PoolsError extends Error {}

// known: { regions: [region name], services: [service name] }, the current regions and services.
export function parsePools(text, known) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new PoolsError(`${config.POOLS_DOC} is not JSON`);
  }
  if (doc?.version !== config.POOLS_VERSION) throw new PoolsError(`${config.POOLS_DOC}: version must be ${config.POOLS_VERSION}`);
  if (!Array.isArray(doc.pools)) throw new PoolsError(`${config.POOLS_DOC}: pools must be a list`);
  const seen = new Set();
  return doc.pools.map((pool, index) => {
    const where = `${config.POOLS_DOC} pools[${index}]`;
    if (!pool || typeof pool !== 'object' || Array.isArray(pool)) throw new PoolsError(`${where} must be an object`);
    const { region, asg, service } = pool;
    if (typeof region !== 'string' || typeof asg !== 'string' || typeof service !== 'string') {
      throw new PoolsError(`${where}: region, asg and service must be strings`);
    }
    if (!config.ASG_NAME_PATTERN.test(asg)) throw new PoolsError(`${where}.asg: 1-255 characters, no control characters`);
    if (!known.regions.includes(region)) throw new PoolsError(`${where}.region: ${region} is not in ${config.REGIONS_DOC}`);
    if (!known.services.includes(service)) throw new PoolsError(`${where}.service: ${service} is not in ${config.SERVICES_DOC}`);
    const key = `${region}/${asg}`;
    if (seen.has(key)) throw new PoolsError(`${where}: duplicate ${key}`);
    seen.add(key);
    return { region, asg, service };
  });
}

// store: a ConfigStore.
export async function readPools(store, known) {
  return parsePools((await store.read(config.POOLS_DOC)).text, known);
}
