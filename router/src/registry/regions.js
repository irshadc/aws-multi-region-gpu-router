// Regions to scan and their preference (lower priority is preferred), from regions.json in the config
// store. Infra writes it (2-deploy-router.sh, 4-register-asg.sh); the router only reads it.
import * as config from '../config.js';

export class RegionsError extends Error {}

export function parseRegions(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new RegionsError(`${config.REGIONS_DOC} is not JSON`);
  }
  if (doc?.version !== config.REGIONS_VERSION) throw new RegionsError(`${config.REGIONS_DOC}: version must be ${config.REGIONS_VERSION}`);
  const list = doc.regions;
  if (!Array.isArray(list) || list.length === 0) throw new RegionsError(`${config.REGIONS_DOC}: regions must be a non-empty list`);
  for (const item of list) {
    if (typeof item?.region !== 'string' || !config.REGION_PATTERN.test(item.region)
      || !Number.isInteger(item.priority) || item.priority < 0) {
      throw new RegionsError(`${config.REGIONS_DOC}: each entry needs a region name and an integer priority >= 0`);
    }
  }
  if (new Set(list.map(r => r.region)).size !== list.length) throw new RegionsError(`${config.REGIONS_DOC}: duplicate region`);
  return list.map(({ region, priority }) => ({ region, priority }));
}

// store: a ConfigStore.
export async function readRegions(store) {
  return parseRegions((await store.read(config.REGIONS_DOC)).text);
}
