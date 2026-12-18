// The fleet table (fleet.json): project name, router, hub network, services, regions, fleets and
// registrations. Every stack and deploy script reads it through loadFleetConfig, so a bad entry fails
// before anything is deployed.
import * as fs from 'node:fs';
import * as path from 'node:path';

export const REPO_ROOT = path.join(__dirname, '..', '..', '..');
// FLEET_FILE=<path> points every stack and script at another fleet file (one per deployment).
export const FLEET_FILE = process.env.FLEET_FILE ? path.resolve(process.env.FLEET_FILE) : path.join(__dirname, '..', '..', 'fleet.json');
export const MAX_GROUP_SIZE = 10;
export const MAX_ROUTERS = 20;
const PROJECT_PATTERN = /^[a-z][a-z0-9-]{1,14}[a-z0-9]$/;
const KEY_PATTERN = /^[a-z][a-z0-9-]{1,20}$/;
const SERVICE_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
const CLIENT_PATTERN = /^[a-z][a-z0-9-]{1,40}$/;
const ASG_NAME_PATTERN = /^[A-Za-z0-9._:/-]{1,255}$/;
const INSTANCE_TYPE_PATTERN = /^[a-z][a-z0-9-]*\.[a-z0-9]+$/;
const AWS_REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d$/;
const USER_POOL_ID_PATTERN = /^([a-z]{2}(-[a-z]+)+-\d)_[A-Za-z0-9]+$/;
const COGNITO_CLIENT_ID_PATTERN = /^[a-z0-9]{1,128}$/;
const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const ENV_VALUE_PATTERN = /^[A-Za-z0-9_./:,=+-]*$/;   // plain words, so the env file needs no quoting
const ARCHITECTURES = ['x86_64', 'arm64'];
const MIN_ROOT_VOLUME_GB = 30;
const MAX_ROOT_VOLUME_GB = 2000;

export type HubNetwork =
  | { readonly mode: 'new'; readonly cidr: string }
  | { readonly mode: 'existing'; readonly vpcId: string; readonly routerSubnetIds: readonly string[]; readonly originSubnetIds: readonly string[] };

// hub: machines in the hub VPC (router region only). new: a VPC with `cidr`. existing: a VPC you already run.
export type RegionNetwork =
  | { readonly mode: 'hub' }
  | { readonly mode: 'new'; readonly cidr: string }
  | { readonly mode: 'existing'; readonly vpcId: string; readonly subnetIds: readonly string[] };

// How layer 3 builds a machine for the service: AMI, first-boot setup script and its environment.
export interface ServiceHost {
  readonly setupScript: string;        // path from the repository root, uploaded to the artifacts bucket
  readonly ami: { readonly owner: string; readonly name: string; readonly architecture: string };
  readonly rootVolumeGb: number;
  readonly env: Readonly<Record<string, string>>;
}

export interface Service {
  readonly name: string;
  readonly port: number;
  readonly health: string;
  readonly maxPerMachine: number;
  readonly firstByteTargetMs: number;
  readonly limits: Readonly<Record<string, number>>;
  readonly host?: ServiceHost;         // needed only when layer 3 creates ASGs for the service
}

export interface FleetRegion {
  readonly key: string;
  readonly region: string;
  readonly priority: number;           // lower is preferred by the router
  readonly network: RegionNetwork;
}

// Layer 3: ASGs this project creates, one per instance type.
export interface Fleet {
  readonly service: string;
  readonly region: string;             // region key
  readonly types: Readonly<Record<string, { readonly max: number }>>;
}

// Layer 4: any ASG the router should send traffic to, created by layer 3 or not.
export interface Registration {
  readonly region: string;             // region key
  readonly asg: string;
  readonly service: string;
}

// Router ASG: min..max routers, scaled on average CPU.
export interface RouterScaling {
  readonly min: number;
  readonly max: number;
  readonly cpuTargetPercent: number;
}

// Dashboard sign-in. Both blank (or the block left out): the router stack creates a user pool and client.
// Both set: the router uses that pool and client (USER_PASSWORD_AUTH, no client secret) and creates none.
export interface RouterCognito {
  readonly userPoolId: string;
  readonly clientId: string;
}

export interface ExistingCognito extends RouterCognito {
  readonly region: string;             // from the pool ID, <region>_<id>
}

export interface RouterSettings {
  readonly region: string;
  readonly instanceType: string;
  readonly port: number;
  readonly scaling: RouterScaling;
  readonly clients: readonly string[];
  readonly cognito?: RouterCognito;
}

export interface FleetConfig {
  readonly project: { readonly name: string };
  readonly router: RouterSettings;
  readonly hub: { readonly network: HubNetwork };
  readonly services: readonly Service[];
  readonly regions: readonly FleetRegion[];
  readonly fleets: readonly Fleet[];
  readonly registrations: readonly Registration[];
}

function cidrRange(cidr: string): [number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(cidr);
  if (!match) throw new Error(`bad CIDR ${cidr}`);
  const octets = match.slice(1, 5).map(Number);
  const bits = Number(match[5]);
  if (octets.some(o => o > 255) || bits < 16 || bits > 28) throw new Error(`bad CIDR ${cidr} (prefix /16 to /28)`);
  const base = octets.reduce((acc, o) => acc * 256 + o, 0);
  const size = 2 ** (32 - bits);
  if (base % size !== 0) throw new Error(`CIDR ${cidr} is not aligned to its prefix`);
  return [base, base + size - 1];
}

export const cidrsOverlap = (a: string, b: string): boolean => {
  const [aStart, aEnd] = cidrRange(a);
  const [bStart, bEnd] = cidrRange(b);
  return aStart <= bEnd && bStart <= aEnd;
};

const isPositiveInt = (value: unknown, max = Number.MAX_SAFE_INTEGER) =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= max;

// 'g7e.2xlarge' -> 'g7e'; used in ASG names, so it must be unique within a fleet.
export const typeShort = (instanceType: string) => instanceType.split('.')[0];

function validateHost(name: string, host: ServiceHost): void {
  const where = `${name}.host`;
  if (typeof host.setupScript !== 'string' || host.setupScript.startsWith('/') || host.setupScript.includes('..')) {
    throw new Error(`${where}.setupScript: a path inside the repository`);
  }
  if (!fs.existsSync(path.join(REPO_ROOT, host.setupScript))) throw new Error(`${where}.setupScript: ${host.setupScript} does not exist`);
  const ami = host.ami;
  if (!ami || typeof ami.owner !== 'string' || !ami.owner || typeof ami.name !== 'string' || !ami.name) {
    throw new Error(`${where}.ami: owner and name (an EC2 image name pattern)`);
  }
  if (!ARCHITECTURES.includes(ami.architecture)) throw new Error(`${where}.ami.architecture: one of ${ARCHITECTURES.join(', ')}`);
  if (!Number.isInteger(host.rootVolumeGb) || host.rootVolumeGb < MIN_ROOT_VOLUME_GB || host.rootVolumeGb > MAX_ROOT_VOLUME_GB) {
    throw new Error(`${where}.rootVolumeGb: ${MIN_ROOT_VOLUME_GB}-${MAX_ROOT_VOLUME_GB}`);
  }
  const env = host.env;
  if (env === null || typeof env !== 'object' || Array.isArray(env)) throw new Error(`${where}.env: an object of NAME: value`);
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_KEY_PATTERN.test(key)) throw new Error(`${where}.env: ${key} must be UPPER_SNAKE_CASE`);
    if (typeof value !== 'string' || !ENV_VALUE_PATTERN.test(value)) throw new Error(`${where}.env.${key}: letters, digits and _ . / : , = + -`);
  }
}

function validateServices(services: readonly Service[]): void {
  if (!Array.isArray(services) || services.length === 0) throw new Error('services: at least one service');
  const names = new Set<string>();
  for (const s of services) {
    if (!SERVICE_PATTERN.test(s.name)) throw new Error(`service ${s.name}: lowercase letters, digits, dashes`);
    if (names.has(s.name)) throw new Error(`duplicate service ${s.name}`);
    names.add(s.name);
    if (!isPositiveInt(s.port, 65535)) throw new Error(`${s.name}: port 1-65535`);
    if (typeof s.health !== 'string' || !s.health.startsWith('/')) throw new Error(`${s.name}: health must be a path starting with /`);
    if (!isPositiveInt(s.maxPerMachine)) throw new Error(`${s.name}: maxPerMachine must be an integer >= 1`);
    if (!isPositiveInt(s.firstByteTargetMs)) throw new Error(`${s.name}: firstByteTargetMs must be an integer >= 1`);
    for (const [type, limit] of Object.entries(s.limits ?? {})) {
      if (!INSTANCE_TYPE_PATTERN.test(type)) throw new Error(`${s.name}: bad instance type ${type} in limits`);
      if (!isPositiveInt(limit, s.maxPerMachine)) throw new Error(`${s.name}: limit for ${type} must be 1-${s.maxPerMachine}`);
    }
    if (s.host !== undefined) validateHost(s.name, s.host);
  }
}

// The pool and client the router should use, or undefined when the router stack creates its own.
export function existingCognito(router: RouterSettings): ExistingCognito | undefined {
  const cognito = router.cognito;
  if (cognito === undefined) return undefined;
  const { userPoolId, clientId } = cognito;
  if (userPoolId === '' && clientId === '') return undefined;
  const match = USER_POOL_ID_PATTERN.exec(userPoolId ?? '');
  if (!match || !COGNITO_CLIENT_ID_PATTERN.test(clientId ?? '')) {
    throw new Error('router.cognito: userPoolId (<region>_<id>) and clientId both set, or both blank to create a new pool');
  }
  return { userPoolId, clientId, region: match[1] };
}

function validateProjectAndRouter(config: FleetConfig, ranges: Array<{ owner: string; cidr: string }>): void {
  if (!PROJECT_PATTERN.test(config.project?.name ?? '')) throw new Error('project.name: 3-16 lowercase letters, digits, dashes');
  const { router, hub } = config;
  if (!router || !AWS_REGION_PATTERN.test(router.region)) throw new Error('router.region must be an AWS region');
  if (!INSTANCE_TYPE_PATTERN.test(router.instanceType)) throw new Error(`router.instanceType ${router.instanceType} is not an instance type`);
  if (!isPositiveInt(router.port, 65535)) throw new Error('router.port 1-65535');
  const scaling = router.scaling;
  if (!scaling || !isPositiveInt(scaling.min, MAX_ROUTERS) || !isPositiveInt(scaling.max, MAX_ROUTERS) || scaling.max < scaling.min) {
    throw new Error(`router.scaling: integers with 1 <= min <= max <= ${MAX_ROUTERS}`);
  }
  if (!isPositiveInt(scaling.cpuTargetPercent, 90)) throw new Error('router.scaling.cpuTargetPercent: 1-90');
  if (!Array.isArray(router.clients) || router.clients.some(c => !CLIENT_PATTERN.test(c))) {
    throw new Error('router.clients: a list of example names (lowercase letters, digits, dashes)');
  }
  for (const client of router.clients) {
    if (!fs.existsSync(path.join(REPO_ROOT, 'examples', client, 'client', 'index.js'))) {
      throw new Error(`router.clients: examples/${client}/client/index.js does not exist`);
    }
  }
  existingCognito(router);
  const net = hub?.network;
  if (net?.mode === 'new') {
    ranges.push({ owner: 'hub', cidr: net.cidr });
  } else if (net?.mode === 'existing') {
    if (!/^vpc-[0-9a-f]+$/.test(net.vpcId)) throw new Error('hub.network.vpcId must be a VPC ID');
    if (!net.routerSubnetIds?.length) throw new Error('hub.network.routerSubnetIds is empty');
    if ((net.originSubnetIds?.length ?? 0) < 2) throw new Error('hub.network.originSubnetIds needs 2 subnets in 2 zones (ALB)');
  } else {
    throw new Error('hub.network.mode must be new or existing');
  }
}

function validateRegions(config: FleetConfig, ranges: Array<{ owner: string; cidr: string }>): void {
  if (!Array.isArray(config.regions) || config.regions.length === 0) throw new Error('regions: at least one region');
  const keys = new Set<string>();
  const awsRegions = new Set<string>();
  for (const entry of config.regions) {
    if (!KEY_PATTERN.test(entry.key)) throw new Error(`region key ${entry.key}: lowercase letters, digits, dashes (2-21)`);
    if (keys.has(entry.key)) throw new Error(`duplicate region key ${entry.key}`);
    keys.add(entry.key);
    if (!AWS_REGION_PATTERN.test(entry.region)) throw new Error(`${entry.key}: ${entry.region} is not an AWS region`);
    if (awsRegions.has(entry.region)) throw new Error(`${entry.key}: region ${entry.region} is listed twice`);
    awsRegions.add(entry.region);
    if (!Number.isInteger(entry.priority) || entry.priority < 0) throw new Error(`${entry.key}: priority must be an integer >= 0`);
    const net = entry.network;
    const isRouterRegion = entry.region === config.router.region;
    if (net?.mode === 'hub') {
      if (!isRouterRegion) throw new Error(`${entry.key}: network mode hub is only for the router region (${config.router.region})`);
    } else if (net?.mode === 'new') {
      if (isRouterRegion) throw new Error(`${entry.key}: the router region uses network mode hub`);
      ranges.push({ owner: entry.key, cidr: net.cidr });
    } else if (net?.mode === 'existing') {
      if (isRouterRegion) throw new Error(`${entry.key}: the router region uses network mode hub`);
      if (!/^vpc-[0-9a-f]+$/.test(net.vpcId)) throw new Error(`${entry.key}: vpcId must be a VPC ID`);
      if (!net.subnetIds?.length) throw new Error(`${entry.key}: subnetIds is empty`);
    } else {
      throw new Error(`${entry.key}: network mode must be hub, new or existing`);
    }
  }
}

function validateFleets(config: FleetConfig): void {
  const regionKeys = new Set(config.regions.map(r => r.key));
  const services = new Map(config.services.map(s => [s.name, s]));
  const seen = new Set<string>();
  if (!Array.isArray(config.fleets)) throw new Error('fleets: a list (may be empty)');
  for (const fleet of config.fleets) {
    const where = `fleet ${fleet.service}@${fleet.region}`;
    if (!regionKeys.has(fleet.region)) throw new Error(`${where}: unknown region key ${fleet.region}`);
    const svc = services.get(fleet.service);
    if (!svc) throw new Error(`${where}: unknown service ${fleet.service}`);
    if (!svc.host) throw new Error(`${where}: service ${svc.name} has no host profile, so layer 3 cannot build its machines`);
    const id = `${fleet.region}/${fleet.service}`;
    if (seen.has(id)) throw new Error(`${where}: only one fleet per service and region`);
    seen.add(id);
    if (!fleet.types || typeof fleet.types !== 'object') throw new Error(`${where}: types must be an object`);
    const types = Object.entries(fleet.types) as Array<[string, { readonly max: number }]>;
    if (types.length === 0) throw new Error(`${where}: at least one instance type`);
    const shorts = new Set<string>();
    for (const [type, { max }] of types) {
      if (!INSTANCE_TYPE_PATTERN.test(type)) throw new Error(`${where}: bad instance type ${type}`);
      if (svc.limits?.[type] === undefined) throw new Error(`${where}: service ${svc.name} has no limit for ${type}`);
      if (shorts.has(typeShort(type))) throw new Error(`${where}: two types share the family ${typeShort(type)}`);
      shorts.add(typeShort(type));
      if (!isPositiveInt(max, MAX_GROUP_SIZE)) throw new Error(`${where}: ${type} max 1-${MAX_GROUP_SIZE}`);
    }
  }
}

function validateRegistrations(config: FleetConfig): void {
  const regionKeys = new Set(config.regions.map(r => r.key));
  const services = new Set(config.services.map(s => s.name));
  const seen = new Set<string>();
  if (!Array.isArray(config.registrations)) throw new Error('registrations: a list (may be empty)');
  for (const reg of config.registrations) {
    const where = `registration ${reg.asg}@${reg.region}`;
    if (!regionKeys.has(reg.region)) throw new Error(`${where}: unknown region key ${reg.region}`);
    if (!services.has(reg.service)) throw new Error(`${where}: unknown service ${reg.service}`);
    if (!ASG_NAME_PATTERN.test(reg.asg ?? '')) throw new Error(`${where}: bad ASG name`);
    const id = `${reg.region}/${reg.asg}`;
    if (seen.has(id)) throw new Error(`${where}: registered twice`);
    seen.add(id);
  }
}

export function validateFleetConfig(config: FleetConfig): FleetConfig {
  const ranges: Array<{ owner: string; cidr: string }> = [];
  validateServices(config.services);
  validateProjectAndRouter(config, ranges);
  validateRegions(config, ranges);
  validateFleets(config);
  validateRegistrations(config);
  for (let i = 0; i < ranges.length; i += 1) {
    for (let j = i + 1; j < ranges.length; j += 1) {
      if (cidrsOverlap(ranges[i].cidr, ranges[j].cidr)) {
        throw new Error(`CIDR ${ranges[i].cidr} (${ranges[i].owner}) overlaps ${ranges[j].cidr} (${ranges[j].owner})`);
      }
    }
  }
  return config;
}

export function loadFleetConfig(file = FLEET_FILE): FleetConfig {
  return validateFleetConfig(JSON.parse(fs.readFileSync(file, 'utf8')) as FleetConfig);
}

export function fleetRegion(config: FleetConfig, key: string): FleetRegion {
  const entry = config.regions.find(r => r.key === key);
  if (!entry) throw new Error(`no region ${key} in fleet.json (${config.regions.map(r => r.key).join(', ')})`);
  return entry;
}

export function service(config: FleetConfig, name: string): Service {
  const entry = config.services.find(s => s.name === name);
  if (!entry) throw new Error(`no service ${name} in fleet.json`);
  return entry;
}
