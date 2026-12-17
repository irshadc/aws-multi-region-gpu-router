// Fleet view: every registered region's registered ASGs (pools.json) and machines. A full scan runs
// every SCAN_INTERVAL_MS; EventBridge deliveries trigger a debounced rescan of one region. A failed region
// scan keeps that region's last known ASGs and machines and shows the error. A region with no pools is
// not scanned.
import { awsErrorText } from '../aws.js';
import * as config from '../config.js';
import { readPools } from '../registry/pools.js';
import { readRegions } from '../registry/regions.js';
import { AsgChangeError, resizeAsg } from './asg-sizing.js';
import { emptyAsgView, readPeerings, scanRegion } from './discovery.js';

export class Fleet {
  // regions, pools: the registry read at startup. store: the ConfigStore they come from. routerVpcId:
  // the router's own VPC (env ROUTER_VPC_ID). routerGroup: the in-service routers. drains: a DrainCoordinator.
  constructor({ aws, store, routerRegion, routerVpcId, regions, pools, pool, services, routerGroup, drains,
    onChange = () => {}, rescanDebounceMs = config.RESCAN_DEBOUNCE_MS }) {
    Object.assign(this, { aws, store, routerRegion, routerVpcId, pools, pool, services, routerGroup, drains, onChange, rescanDebounceMs });
    this.regions = new Map(regions.map(r => [r.region, this.emptyRegion(r)]));
    this.peered = new Map();
    this.errors = { registry: null, pools: null, peerings: null };
    this.scans = new Map();      // region -> running scan promise
    this.pending = new Set();    // regions to scan again once the running scan ends
    this.timers = new Map();     // region -> debounce timer
  }

  emptyRegion({ region, priority }) {
    return { region, priority, asgs: [], error: null, scanned_at: null };
  }

  // Services, the router group, regions, pools and peerings first (a failed read keeps the last good
  // value), then every region in parallel.
  async scanAll() {
    await this.services.refresh();
    await this.routerGroup.refresh();
    this.pool.setRouterCount(this.routerGroup.count);
    this.pool.applyLimits();
    await this.refreshRegistry();
    await this.refreshPeerings();
    await Promise.all([...this.regions.keys()].map(region => this.scanRegion(region)));
  }

  async refreshRegistry() {
    try {
      this.applyRegions(await readRegions(this.store));
      this.errors.registry = null;
    } catch (error) {
      this.errors.registry = awsErrorText(error);
    }
    try {
      this.pools = await readPools(this.store, { regions: [...this.regions.keys()], services: this.services.names() });
      this.errors.pools = null;
    } catch (error) {
      this.errors.pools = awsErrorText(error);
    }
  }

  applyRegions(list) {
    const wanted = new Set(list.map(r => r.region));
    for (const region of [...this.regions.keys()].filter(r => !wanted.has(r))) {
      this.regions.delete(region);
      this.publish(this.pool.syncRegion(region, []));
    }
    for (const entry of list) {
      const known = this.regions.get(entry.region);
      if (known) known.priority = entry.priority;
      else this.regions.set(entry.region, this.emptyRegion(entry));
    }
  }

  async refreshPeerings() {
    try {
      this.peered = await readPeerings(this.aws, this.routerRegion, this.routerVpcId);
      this.errors.peerings = null;
    } catch (error) {
      this.errors.peerings = awsErrorText(error);
    }
  }

  poolsIn(region) { return this.pools.filter(p => p.region === region); }
  isRegistered(region, name) { return this.pools.some(p => p.region === region && p.asg === name); }

  // One scan per region at a time; a request during a scan runs one more scan after it.
  scanRegion(region) {
    if (this.scans.has(region)) {
      this.pending.add(region);
      return this.scans.get(region);
    }
    const run = this.scanRegionOnce(region).finally(() => {
      this.scans.delete(region);
      if (this.pending.delete(region)) void this.scanRegion(region);
    });
    this.scans.set(region, run);
    return run;
  }

  async scanRegionOnce(region) {
    const state = this.regions.get(region);
    if (!state) return;
    const pools = this.poolsIn(region);
    if (!pools.length) {
      Object.assign(state, { asgs: [], error: null });
      this.publish(this.pool.syncRegion(region, []));
      return;
    }
    try {
      const network = { routerRegion: this.routerRegion, vpcId: this.routerVpcId, peered: this.peered, priority: state.priority };
      const { asgs, machines } = await scanRegion(this.aws, region, network, pools, this.services);
      state.asgs = asgs;
      state.error = null;
      this.publish(this.pool.syncRegion(region, machines));
      this.drains.noteScan(machines);
    } catch (error) {
      state.error = `scan: ${awsErrorText(error)}`;
      state.asgs = this.asgsAfterFailedScan(state.asgs, pools);
      config.log('WARN', 'region scan failed', { region, error: state.error });
    }
    state.scanned_at = new Date().toISOString();
  }

  // Every registered ASG shows 'scan error'; one seen before keeps its last known sizes and instances.
  asgsAfterFailedScan(previous, pools) {
    return pools.map(pool => {
      const known = previous.find(a => a.name === pool.asg);
      const view = known ?? emptyAsgView(pool, this.services.service(pool.service), config.ASG_STATE.scanError);
      return { ...view, state: config.ASG_STATE.scanError };
    });
  }

  // Event-driven rescan: deliveries within rescanDebounceMs share one scan. Peerings are re-read too,
  // so a peering that just became active is picked up.
  requestRescan(region) {
    if (!this.regions.has(region) || this.timers.has(region)) return;
    this.timers.set(region, setTimeout(async () => {
      this.timers.delete(region);
      await this.refreshPeerings();
      await this.scanRegion(region);
    }, this.rescanDebounceMs));
  }

  publish(changed) {
    if (changed.length) this.onChange({ machines: changed });
  }

  findAsg(region, name) {
    return this.regions.get(region)?.asgs.find(a => a.name === name) ?? null;
  }

  async update(region, name, sizes) {
    if (!this.isRegistered(region, name)) throw new AsgChangeError(404, 'unknown_asg', `${name} is not registered in ${config.POOLS_DOC}`);
    const asg = this.findAsg(region, name);
    if (asg?.min == null) throw new AsgChangeError(404, 'asg_not_found', `${name} was not found in ${region} (or not scanned yet)`);
    return resizeAsg(this.aws, asg, sizes);
  }

  snapshot() {
    const machines = this.pool.snapshotMachines();
    return {
      router: { region: this.routerRegion, vpc_id: this.routerVpcId, peered_vpcs: [...this.peered.keys()],
        group: this.routerGroup.snapshot(), drains: this.drains.snapshot() },
      errors: { ...this.errors },
      regions: [...this.regions.values()].map(r => ({
        ...r, machines: machines.filter(m => m.region === r.region),
      })),
    };
  }

  stop() {
    this.timers.forEach(clearTimeout);
    this.timers.clear();
  }
}
