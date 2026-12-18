// fleet.json for the deploy scripts (validated by lib/config/fleet-config.ts; no jq needed).
//   names                                 shell assignments: prefix, stack names, artifact keys
//   router                                shell assignments for the router and hub
//   keys                                  every region key
//   region <key>                          shell assignments for one region
//   groups <key>                          layer 3 ASGs: "<name> <instanceType> <max> <service>" per line
//   fleet-services <key>                  services with a fleet in the region, one per line
//   service-host <service>                shell assignments for the service's host profile
//   registered <key>                      layer 4 ASG names, one per line
//   regions-doc | services-doc | pools-doc   router config documents (config/*.json)
//   service-doc <service>                 one service as the router sees it
//   gpu-zones <offers>                    zones for a new GPU VPC        (offers: {"type":["az",...]})
//   hub-zones <routerZonesCsv> <offers>   zones for a new hub VPC
//   subnets-by-type <subnets> <offers>    {"type":["subnet-id"]}        (subnets: [{"id","az"}])
//   register <key> <asgName> <service>    add a registration to fleet.json
//   unregister <key> <asgName>            remove a registration from fleet.json
import * as fs from 'node:fs';
import { existingCognito, FLEET_FILE, FleetConfig, fleetRegion, loadFleetConfig, service, validateFleetConfig } from '../lib/config/fleet-config';
import {
  createdGroups, fleetServices, fleetStackNeeded, isRouterRegion, linkStackNeeded, pickGpuZones, pickHubZones,
  regionInstanceTypes, registeredAsgNames, routerPools, routerRegions, routerService, routerServices, servicePorts, subnetsByType,
} from '../lib/config/fleet-plan';
import { names } from '../lib/config/naming';

const quote = (value: unknown) => `'${String(value).replace(/'/g, "'\\''")}'`;
const assignments = (vars: Record<string, unknown>) =>
  Object.entries(vars).map(([key, value]) => `${key}=${quote(value)}`).join('\n');

function writeFleet(next: FleetConfig): void {
  validateFleetConfig(next);
  fs.writeFileSync(FLEET_FILE, `${JSON.stringify(next, null, 2)}\n`);
}

function register(config: FleetConfig, key: string, asg: string, serviceName: string): string {
  fleetRegion(config, key);
  service(config, serviceName);
  const existing = config.registrations.find(r => r.region === key && r.asg === asg);
  if (existing) {
    if (existing.service !== serviceName) throw new Error(`${asg} is already registered in ${key} for ${existing.service}`);
    return 'already registered';
  }
  writeFleet({ ...config, registrations: [...config.registrations, { region: key, asg, service: serviceName }] });
  return 'registered';
}

function unregister(config: FleetConfig, key: string, asg: string): string {
  const registrations = config.registrations.filter(r => !(r.region === key && r.asg === asg));
  if (registrations.length === config.registrations.length) throw new Error(`${asg} is not registered in ${key}`);
  writeFleet({ ...config, registrations });
  return 'unregistered';
}

function main(argv: string[]): string {
  const [command, ...args] = argv;
  const config = loadFleetConfig();
  const n = names(config.project.name);
  switch (command) {
    case 'names':
      return assignments({
        PREFIX: n.prefix, HUB_STACK: n.hubStack, PEER_ROUTES_STACK: n.peerRoutesStack, ROUTER_STACK: n.routerStack,
        REGIONS_KEY: n.regionsKey, SERVICES_KEY: n.servicesKey, POOLS_KEY: n.poolsKey,
        ROUTER_ARTIFACTS_KEY: n.routerArtifactsKey, GPU_ARTIFACTS_KEY: n.gpuArtifactsKey,
      });
    case 'router': {
      const net = config.hub.network;
      const hubRegion = config.regions.find(r => r.network.mode === 'hub');
      const cognito = existingCognito(config.router);
      return assignments({
        ROUTER_REGION: config.router.region, ROUTER_INSTANCE_TYPE_DEFAULT: config.router.instanceType, ROUTER_PORT: config.router.port,
        ROUTER_CLIENTS: config.router.clients.join(' '),
        COGNITO_REGION: cognito?.region ?? '', COGNITO_USER_POOL_ID: cognito?.userPoolId ?? '', COGNITO_CLIENT_ID: cognito?.clientId ?? '',
        HUB_MODE: net.mode, HUB_CIDR: net.mode === 'new' ? net.cidr : '',
        HUB_EXISTING_VPC_ID: net.mode === 'existing' ? net.vpcId : '',
        HUB_EXISTING_ROUTER_SUBNET_IDS: net.mode === 'existing' ? net.routerSubnetIds.join(',') : '',
        HUB_EXISTING_ORIGIN_SUBNET_IDS: net.mode === 'existing' ? net.originSubnetIds.join(',') : '',
        HUB_GPU_TYPES: hubRegion ? regionInstanceTypes(config, hubRegion.key).join(' ') : '',
      });
    }
    case 'keys':
      return config.regions.map(r => r.key).join(' ');
    case 'region': {
      const entry = fleetRegion(config, args[0]);
      const net = entry.network;
      return assignments({
        REGION: entry.region, MODE: net.mode, CIDR: net.mode === 'new' ? net.cidr : '', PRIORITY: entry.priority,
        EXISTING_VPC_ID: net.mode === 'existing' ? net.vpcId : '',
        EXISTING_SUBNET_IDS: net.mode === 'existing' ? net.subnetIds.join(',') : '',
        TYPES: regionInstanceTypes(config, entry.key).join(' '),
        PORTS: servicePorts(config).join(' '),
        NET_STACK: n.netStack(entry.key), FLEET_STACK: n.fleetStack(entry.key), LINK_STACK: n.linkStack(entry.key),
        IS_ROUTER_REGION: isRouterRegion(config, entry.key) ? 'yes' : 'no',
        FLEET_NEEDED: fleetStackNeeded(config, entry.key) ? 'yes' : 'no',
        LINK_NEEDED: linkStackNeeded(config, entry.key) ? 'yes' : 'no',
      });
    }
    case 'groups':
      return createdGroups(config, args[0]).map(g => `${g.name} ${g.instanceType} ${g.max} ${g.service}`).join('\n');
    case 'fleet-services':
      return fleetServices(config, args[0]).join('\n');
    case 'service-host': {
      const svc = service(config, args[0]);
      if (!svc.host) throw new Error(`service ${svc.name} has no host profile`);
      return assignments({
        SERVICE_PORT: svc.port, SETUP_SCRIPT: svc.host.setupScript, AMI_OWNER: svc.host.ami.owner, AMI_NAME_PATTERN: svc.host.ami.name,
        AMI_ARCH: svc.host.ami.architecture, ROOT_VOLUME_GB: svc.host.rootVolumeGb, SERVICE_ENV_JSON: JSON.stringify(svc.host.env),
      });
    }
    case 'registered':
      return registeredAsgNames(config, args[0]).join('\n');
    case 'regions-doc':
      return JSON.stringify(routerRegions(config));
    case 'services-doc':
      return JSON.stringify(routerServices(config));
    case 'service-doc':
      return JSON.stringify(routerService(config, args[0]));
    case 'pools-doc':
      return JSON.stringify(routerPools(config));
    case 'gpu-zones':
      return pickGpuZones(JSON.parse(args[0])).join(',');
    case 'hub-zones':
      return pickHubZones(args[0].split(',').filter(Boolean), JSON.parse(args[1] || '{}')).join(',');
    case 'subnets-by-type':
      return JSON.stringify(subnetsByType(JSON.parse(args[0]), JSON.parse(args[1])));
    case 'register':
      return register(config, args[0], args[1], args[2]);
    case 'unregister':
      return unregister(config, args[0], args[1]);
    default:
      throw new Error(`unknown command ${command ?? ''}`);
  }
}

try {
  const out = main(process.argv.slice(2));
  if (out) console.log(out);
} catch (error) {
  console.error(`fleet.json: ${(error as Error).message}`);
  process.exit(1);
}
