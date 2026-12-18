import { existingCognito, FleetConfig, loadFleetConfig, validateFleetConfig } from '../lib/config/fleet-config';
import {
  anyAsgEventPattern, asgEventPattern, createdGroups, fleetStackNeeded, linkStackNeeded, pickGpuZones, pickHubZones,
  registeredAsgNames, routerPools, routerRegions, routerServices, servicePorts, subnetsByType,
} from '../lib/config/fleet-plan';
import { names } from '../lib/config/naming';

const config = loadFleetConfig();

const host = {
  setupScript: 'examples/voxcpm-tts/gpu-setup.sh',
  ami: { owner: 'amazon', name: 'Deep Learning Base OSS Nvidia Driver GPU AMI (Ubuntu 26.04) *', architecture: 'x86_64' },
  rootVolumeGb: 150, env: { NANOVLLM_REPO_REF: 'main' },
};
// Small independent fixture for the negative cases, so they never depend on fleet.json.
const fixture = (): FleetConfig => JSON.parse(JSON.stringify({
  project: { name: 'demo' },
  router: { region: 'ap-south-1', instanceType: 'm8g.large', port: 8080, scaling: { min: 1, max: 4, cpuTargetPercent: 50 }, clients: [] },
  hub: { network: { mode: 'new', cidr: '10.60.0.0/16' } },
  services: [
    { name: 'tts', port: 8000, health: '/ready', maxPerMachine: 128, firstByteTargetMs: 300, limits: { 'g7.2xlarge': 25, 'g7e.2xlarge': 40 }, host },
    { name: 'llm', port: 9000, health: '/health', maxPerMachine: 64, firstByteTargetMs: 800, limits: { 'p5.48xlarge': 64 } },
  ],
  regions: [
    { key: 'mumbai', region: 'ap-south-1', priority: 0, network: { mode: 'hub' } },
    { key: 'malaysia', region: 'ap-southeast-5', priority: 10, network: { mode: 'new', cidr: '10.64.0.0/16' } },
  ],
  fleets: [
    { service: 'tts', region: 'mumbai', types: { 'g7.2xlarge': { max: 4 } } },
    { service: 'tts', region: 'malaysia', types: { 'g7e.2xlarge': { max: 4 } } },
  ],
  registrations: [
    { region: 'malaysia', asg: 'demo-malaysia-tts-g7e', service: 'tts' },
    { region: 'malaysia', asg: 'someone-elses-llm-asg', service: 'llm' },
  ],
})) as FleetConfig;
type Mutable = { -readonly [K in keyof FleetConfig]: any };  // eslint-disable-line @typescript-eslint/no-explicit-any
const withChange = (change: (c: Mutable) => void) => { const c = fixture() as Mutable; change(c); return c as FleetConfig; };
const addRegion = (entry: object) => withChange(c => { c.regions.push(entry); });

test('fleet.json is valid and generic: prefix, scalable router, a hub region and registrations start empty', () => {
  expect(config.project.name).toBe('gpu-router');
  expect(config.router.scaling.min).toBeGreaterThanOrEqual(1);
  expect(config.router.scaling.max).toBeGreaterThanOrEqual(config.router.scaling.min);
  expect(config.regions.filter(r => r.network.mode === 'hub').map(r => r.region)).toEqual([config.router.region]);
  expect(config.registrations).toEqual([]);
  expect(config.router.clients).toEqual(['voxcpm-tts']);
});

test('fixture is valid, and a non-overlapping new region is accepted', () => {
  expect(() => validateFleetConfig(fixture())).not.toThrow();
  expect(() => validateFleetConfig(addRegion({ key: 'sg', region: 'ap-southeast-1', priority: 13,
    network: { mode: 'new', cidr: '10.67.0.0/16' } }))).not.toThrow();
});

test('project name and router scaling', () => {
  for (const name of ['', 'ab', 'Demo', 'a-very-long-project-name', 'demo-']) {
    expect(() => validateFleetConfig(withChange(c => { c.project.name = name; }))).toThrow(/project.name/);
  }
  expect(() => validateFleetConfig(withChange(c => { c.router.scaling = { min: 2, max: 1, cpuTargetPercent: 50 }; }))).toThrow(/min <= max/);
  expect(() => validateFleetConfig(withChange(c => { c.router.scaling = { min: 0, max: 1, cpuTargetPercent: 50 }; }))).toThrow(/min <= max/);
  expect(() => validateFleetConfig(withChange(c => { c.router.scaling.cpuTargetPercent = 95; }))).toThrow(/cpuTargetPercent/);
  expect(() => validateFleetConfig(withChange(c => { c.router.clients = ['no-such-example']; }))).toThrow(/does not exist/);
});

test('router.cognito: blank or left out creates a pool, both IDs use the existing pool, one alone fails', () => {
  expect(existingCognito(fixture().router)).toBeUndefined();
  expect(existingCognito(withChange(c => { c.router.cognito = { userPoolId: '', clientId: '' }; }).router)).toBeUndefined();
  expect(existingCognito(withChange(c => { c.router.cognito = { userPoolId: 'eu-west-2_Abc123', clientId: 'abc123' }; }).router))
    .toEqual({ region: 'eu-west-2', userPoolId: 'eu-west-2_Abc123', clientId: 'abc123' });
  for (const cognito of [{ userPoolId: 'ap-south-1_Abc123', clientId: '' }, { userPoolId: '', clientId: 'abc123' }, { userPoolId: 'Abc123', clientId: 'abc123' }]) {
    expect(() => validateFleetConfig(withChange(c => { c.router.cognito = cognito; }))).toThrow(/router.cognito/);
  }
});

test('service host profile: setup script in the repo, AMI, root volume and plain env values', () => {
  const svc = (change: (h: any) => void) => withChange(c => { change(c.services[0].host); });  // eslint-disable-line @typescript-eslint/no-explicit-any
  expect(() => validateFleetConfig(svc(h => { h.setupScript = '/etc/passwd'; }))).toThrow(/inside the repository/);
  expect(() => validateFleetConfig(svc(h => { h.setupScript = '../x.sh'; }))).toThrow(/inside the repository/);
  expect(() => validateFleetConfig(svc(h => { h.setupScript = 'examples/none.sh'; }))).toThrow(/does not exist/);
  expect(() => validateFleetConfig(svc(h => { h.ami.architecture = 'sparc'; }))).toThrow(/architecture/);
  expect(() => validateFleetConfig(svc(h => { h.rootVolumeGb = 10; }))).toThrow(/rootVolumeGb/);
  expect(() => validateFleetConfig(svc(h => { h.env = { lower: '1' }; }))).toThrow(/UPPER_SNAKE_CASE/);
  expect(() => validateFleetConfig(svc(h => { h.env = { X: '1\nY=2' }; }))).toThrow(/letters, digits/);
  expect(() => validateFleetConfig(withChange(c => { c.fleets.push({ service: 'llm', region: 'mumbai', types: { 'p5.48xlarge': { max: 1 } } }); })))
    .toThrow(/no host profile/);
});

test('CIDR overlaps are rejected, including the hub', () => {
  const sg = (cidr: string) => addRegion({ key: 'sg', region: 'ap-southeast-1', priority: 13, network: { mode: 'new', cidr } });
  expect(() => validateFleetConfig(sg('10.64.128.0/17'))).toThrow(/10.64.0.0\/16 \(malaysia\) overlaps 10.64.128.0\/17 \(sg\)/);
  expect(() => validateFleetConfig(sg('10.60.4.0/24'))).toThrow(/\(hub\) overlaps .*\(sg\)/);
  expect(() => validateFleetConfig(sg('10.60.0.1/16'))).toThrow(/not aligned/);
  expect(() => validateFleetConfig(sg('10.70.0.0/8'))).toThrow(/prefix/);
});

test('network modes: hub only in the router region, the router region only hub, existing needs subnets', () => {
  expect(() => validateFleetConfig(addRegion({ key: 'sg', region: 'ap-southeast-1', priority: 13, network: { mode: 'hub' } })))
    .toThrow(/hub is only for the router region/);
  expect(() => validateFleetConfig(withChange(c => { c.regions[0].network = { mode: 'new', cidr: '10.70.0.0/16' }; })))
    .toThrow(/router region uses network mode hub/);
  expect(() => validateFleetConfig(addRegion({ key: 'sg', region: 'ap-southeast-1', priority: 13,
    network: { mode: 'existing', vpcId: 'vpc-0abc', subnetIds: [] } }))).toThrow(/subnetIds is empty/);
  expect(() => validateFleetConfig(withChange(c => { c.hub.network = { mode: 'existing', vpcId: 'vpc-0abc', routerSubnetIds: ['subnet-1'],
    originSubnetIds: ['subnet-2'] }; }))).toThrow(/originSubnetIds needs 2/);
});

test('fleets and registrations reference known regions and services', () => {
  expect(() => validateFleetConfig(withChange(c => { c.fleets[1].types = { 'g6.2xlarge': { max: 2 } }; }))).toThrow(/no limit for g6.2xlarge/);
  expect(() => validateFleetConfig(withChange(c => { c.fleets[1].types = { 'g7e.2xlarge': { max: 11 } }; }))).toThrow(/max 1-10/);
  expect(() => validateFleetConfig(withChange(c => { c.fleets.push({ ...c.fleets[1] }); }))).toThrow(/one fleet per service and region/);
  const reg = (r: object) => withChange(c => { c.registrations.push(r); });
  expect(() => validateFleetConfig(reg({ region: 'nowhere', asg: 'a', service: 'tts' }))).toThrow(/unknown region key nowhere/);
  expect(() => validateFleetConfig(reg({ region: 'mumbai', asg: 'a', service: 'asr' }))).toThrow(/unknown service asr/);
  expect(() => validateFleetConfig(reg({ region: 'mumbai', asg: 'bad name!', service: 'tts' }))).toThrow(/bad ASG name/);
  expect(() => validateFleetConfig(reg({ region: 'malaysia', asg: 'demo-malaysia-tts-g7e', service: 'tts' }))).toThrow(/registered twice/);
  expect(() => validateFleetConfig(reg({ region: 'mumbai', asg: 'demo-malaysia-tts-g7e', service: 'tts' }))).not.toThrow();
});

test('plan: created ASGs (layer 3) and registered ASGs (layer 4) are separate', () => {
  const c = fixture();
  expect(createdGroups(c, 'mumbai')).toEqual([{ service: 'tts', instanceType: 'g7.2xlarge', name: 'demo-mumbai-tts-g7', max: 4 }]);
  expect(registeredAsgNames(c, 'mumbai')).toEqual([]);
  expect(registeredAsgNames(c, 'malaysia')).toEqual(['demo-malaysia-tts-g7e', 'someone-elses-llm-asg']);
  expect(fleetStackNeeded(c, 'mumbai')).toBe(true);
  expect(linkStackNeeded(c, 'mumbai')).toBe(false);
  expect(linkStackNeeded(c, 'malaysia')).toBe(true);
  expect(servicePorts(c)).toEqual([8000, 9000]);
});

test('plan: router config documents', () => {
  const c = fixture();
  expect(routerRegions(c)).toEqual({ version: 1, regions: [{ region: 'ap-south-1', priority: 0 }, { region: 'ap-southeast-5', priority: 10 }] });
  expect(routerPools(c)).toEqual({ version: 1, pools: [
    { region: 'ap-southeast-5', asg: 'demo-malaysia-tts-g7e', service: 'tts' },
    { region: 'ap-southeast-5', asg: 'someone-elses-llm-asg', service: 'llm' },
  ] });
  const services = routerServices(c).services;
  expect(services.map(s => s.name)).toEqual(['tts', 'llm']);
  expect(services[0]).not.toHaveProperty('host');
  expect(routerPools(withChange(x => { x.registrations = []; }))).toEqual({ version: 1, pools: [] });
});

test('event patterns: GPU regions forward exact names, the router region rule matches any ASG', () => {
  expect(asgEventPattern(['a', 'b']).detail.AutoScalingGroupName).toEqual(['a', 'b']);
  expect(() => asgEventPattern([])).toThrow(/at least one/);
  expect(anyAsgEventPattern()).not.toHaveProperty('detail');
  expect(anyAsgEventPattern().source).toEqual(['aws.autoscaling']);
});

test('names come from the project prefix', () => {
  const n = names('my-router');
  expect([n.hubStack, n.routerStack, n.netStack('x'), n.fleetStack('x'), n.linkStack('x'), n.peerRoutesStack])
    .toEqual(['MyRouterHub', 'MyRouterRouter', 'MyRouterNet-x', 'MyRouterFleet-x', 'MyRouterRouterLink-x', 'MyRouterHubPeerRoutes']);
  expect(n.createdAsg('ohio', 'tts', 'g7e.2xlarge')).toBe('my-router-ohio-tts-g7e');
  expect([n.regionsKey, n.servicesKey, n.poolsKey, n.drainKey]).toEqual(['config/regions.json', 'config/services.json', 'config/pools.json', 'state/drain']);
});

test('zones come from offerings: hub zones need the router type and cover every GPU type', () => {
  expect(pickGpuZones({ 'g7e.2xlarge': ['b', 'a'], 'g7.2xlarge': ['c', 'd'] })).toEqual(['a', 'b', 'c']);
  expect(() => pickGpuZones({ 'g7e.2xlarge': [] })).toThrow(/no zone/);
  expect(pickHubZones(['z1', 'z2', 'z3', 'z4'], { g7: ['z4'], g7e: ['z3', 'z4'] })).toEqual(['z1', 'z3', 'z4']);
  expect(() => pickHubZones(['z1'], {})).toThrow(/ALB needs 2/);
  expect(() => pickHubZones(['z1', 'z2'], { g7: ['z9'] })).toThrow(/no hub zone offers g7/);
  expect(subnetsByType([{ id: 's1', az: 'a' }, { id: 's2', az: 'b' }], { g7: ['b'] })).toEqual({ g7: ['s2'] });
  expect(() => subnetsByType([{ id: 's1', az: 'a' }], { g7: ['b'] })).toThrow(/no network subnet/);
});
