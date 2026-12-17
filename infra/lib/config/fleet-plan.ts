// Values derived from fleet.json that the stacks and the deploy scripts share: created ASGs, registered
// ASGs, event patterns, the router config documents and zone choices.
import { FleetConfig, fleetRegion, service } from './fleet-config';
import { names } from './naming';

export const ASG_EVENT_SOURCE = 'aws.autoscaling';
export const ASG_EVENT_DETAIL_TYPES = [
  'EC2 Instance Launch Successful',
  'EC2 Instance Launch Unsuccessful',
  'EC2 Instance Terminate Successful',
  'EC2 Instance-terminate Lifecycle Action',
];
export const DRAIN_HOOK = {
  name: 'router-drain',
  transition: 'autoscaling:EC2_INSTANCE_TERMINATING',
  heartbeatSeconds: 300,
  defaultResult: 'CONTINUE',
};
export const MAX_ZONES = 3;
export const CONFIG_DOCUMENT_VERSION = 1;

export interface CreatedGroup {
  readonly service: string;
  readonly instanceType: string;
  readonly name: string;
  readonly max: number;
}

// Layer 3: the ASGs created in a region, one per fleet instance type.
export function createdGroups(config: FleetConfig, regionKey: string): CreatedGroup[] {
  const n = names(config.project.name);
  return config.fleets.filter(f => f.region === regionKey).flatMap(fleet =>
    Object.entries(fleet.types).map(([instanceType, { max }]) => ({
      service: fleet.service, instanceType, name: n.createdAsg(regionKey, fleet.service, instanceType), max,
    })));
}

export const fleetServices = (config: FleetConfig, regionKey: string): string[] =>
  [...new Set(config.fleets.filter(f => f.region === regionKey).map(f => f.service))].sort();

// Layer 4: the ASGs registered in a region, whoever created them.
export const registeredAsgNames = (config: FleetConfig, regionKey: string): string[] =>
  config.registrations.filter(r => r.region === regionKey).map(r => r.asg);

// The GPU security group opens every service port to the hub, so any registered service can be reached.
export const servicePorts = (config: FleetConfig): number[] =>
  [...new Set(config.services.map(s => s.port))].sort((a, b) => a - b);

export const regionInstanceTypes = (config: FleetConfig, regionKey: string): string[] =>
  [...new Set(createdGroups(config, regionKey).map(g => g.instanceType))].sort();

export const isRouterRegion = (config: FleetConfig, regionKey: string) =>
  fleetRegion(config, regionKey).region === config.router.region;

export const fleetStackNeeded = (config: FleetConfig, regionKey: string) => createdGroups(config, regionKey).length > 0;
export const linkStackNeeded = (config: FleetConfig, regionKey: string) => registeredAsgNames(config, regionKey).length > 0;

// config/regions.json
export const routerRegions = (config: FleetConfig) => ({
  version: CONFIG_DOCUMENT_VERSION,
  regions: [...config.regions].sort((a, b) => a.priority - b.priority).map(r => ({ region: r.region, priority: r.priority })),
});

// config/pools.json: every registered ASG with its AWS region and service, sorted by region then ASG.
export function routerPools(config: FleetConfig) {
  const byCodeUnit = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  const pools = config.registrations.map(r => ({ region: fleetRegion(config, r.region).region, asg: r.asg, service: r.service }));
  pools.sort((a, b) => byCodeUnit(a.region, b.region) || byCodeUnit(a.asg, b.asg));
  return { version: CONFIG_DOCUMENT_VERSION, pools };
}

// config/services.json: what the router needs; the host profile stays with layer 3.
export const routerService = (config: FleetConfig, name: string) => {
  const { port, health, maxPerMachine, firstByteTargetMs, limits } = service(config, name);
  return { name, port, health, maxPerMachine, firstByteTargetMs, limits };
};
export const routerServices = (config: FleetConfig) =>
  ({ version: CONFIG_DOCUMENT_VERSION, services: config.services.map(s => routerService(config, s.name)) });

// Events for exactly these ASG names (the rule each GPU region forwards to the router region).
export function asgEventPattern(asgNames: readonly string[]) {
  if (asgNames.length === 0) throw new Error('event pattern needs at least one ASG name');
  return { source: [ASG_EVENT_SOURCE], 'detail-type': ASG_EVENT_DETAIL_TYPES, detail: { AutoScalingGroupName: [...asgNames] } };
}

// Every ASG event on the router region bus. The router ignores ASGs that are not in its pool list, so
// registering an ASG never needs a router deploy.
export const anyAsgEventPattern = () => ({ source: [ASG_EVENT_SOURCE], 'detail-type': ASG_EVENT_DETAIL_TYPES });

// Zones for a new GPU VPC: those offering any of the region's types, at most MAX_ZONES, by name.
export function pickGpuZones(offers: Readonly<Record<string, readonly string[]>>): string[] {
  for (const [type, zones] of Object.entries(offers)) if (zones.length === 0) throw new Error(`${type} is offered in no zone`);
  return [...new Set(Object.values(offers).flat())].sort().slice(0, MAX_ZONES);
}

// Zones for the hub VPC: each must offer the router type; zones offering more GPU types come first.
// The internal ALB needs two zones.
export function pickHubZones(routerZones: readonly string[], gpuOffers: Readonly<Record<string, readonly string[]>>): string[] {
  const score = (zone: string) => Object.values(gpuOffers).filter(zones => zones.includes(zone)).length;
  const zones = [...routerZones].sort((a, b) => score(b) - score(a) || a.localeCompare(b)).slice(0, MAX_ZONES);
  if (zones.length < 2) throw new Error(`the router type is offered in ${zones.length} zone(s); the ALB needs 2`);
  for (const [type, offered] of Object.entries(gpuOffers)) {
    if (!zones.some(z => offered.includes(z))) throw new Error(`no hub zone offers ${type}`);
  }
  return zones.sort();
}

export function subnetsByType(subnets: ReadonlyArray<{ id: string; az: string }>, offers: Readonly<Record<string, readonly string[]>>) {
  const grouped: Record<string, string[]> = {};
  for (const [type, zones] of Object.entries(offers)) {
    grouped[type] = subnets.filter(s => zones.includes(s.az)).map(s => s.id);
    if (grouped[type].length === 0) throw new Error(`no network subnet is in a zone that offers ${type}`);
  }
  return grouped;
}
