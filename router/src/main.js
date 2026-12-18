// Entry point: node src/main.js. Fails fast when an env var or config document is missing or invalid.
import { readdir } from 'node:fs/promises';
import { makeAws } from './aws.js';
import { CognitoAuth } from './auth.js';
import * as config from './config.js';
import { DrainMarkers } from './fleet/lifecycle.js';
import { RouterGroup } from './fleet/router-group.js';
import { createRouter } from './http/server.js';
import { ConfigStore, parseS3Uri } from './registry/config-store.js';
import { readPools } from './registry/pools.js';
import { readRegions } from './registry/regions.js';
import { ServicesStore } from './registry/services.js';

// Test clients: every src/clients/<name>/index.js (the deploy copies examples/<name>/client there). Each
// default-exports async () => factory, where factory(core) -> { name, route, snapshot, stop }.
async function loadClients() {
  const dir = new URL('./clients/', import.meta.url);
  const names = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(d => d.isDirectory()).map(d => d.name);
  return Promise.all(names.sort().map(async name => (await import(new URL(`${name}/index.js`, dir))).default()));
}

const routerRegion = config.requireEnv(config.ROUTER_REGION_ENV);
const vpcId = config.requireEnv(config.ROUTER_VPC_ID_ENV);
const instanceId = config.requireEnv(config.ROUTER_INSTANCE_ID_ENV);
const eventKey = config.requireEnv(config.ROUTER_EVENT_KEY_ENV);
const drainUri = parseS3Uri(config.requireEnv(config.ROUTER_DRAIN_URI_ENV));
const port = config.listenPort();
const aws = makeAws();
const store = new ConfigStore({ aws, region: routerRegion, uri: config.requireEnv(config.ROUTER_CONFIG_URI_ENV) });
const auth = new CognitoAuth(config.cognitoSettings());
const [services, regions, clients] = await Promise.all([
  ServicesStore.load(store),
  readRegions(store),
  loadClients(),
  auth.loadKeys(),
]);
const pools = await readPools(store, { regions: regions.map(r => r.region), services: services.names() });
const router = createRouter({
  services, auth, aws, store, routerRegion, routerVpcId: vpcId, regions, pools, eventKey, token: config.upstreamToken(),
  routerGroup: new RouterGroup({ aws, region: routerRegion, instanceId }),
  markers: new DrainMarkers({ aws, region: routerRegion, bucket: drainUri.bucket, prefix: drainUri.prefix }),
  clients,
});
await router.start();
router.server.listen(port, '0.0.0.0', () => {
  config.log('INFO', 'router listening', { port, region: routerRegion, vpc_id: vpcId, instance_id: instanceId,
    services: services.names(), regions: regions.map(r => r.region), pools: pools.length,
    clients: router.clients.map(c => c.name), machines: router.pool.machines.map(m => m.id) });
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    await router.stop();
    process.exit(0);
  });
}
