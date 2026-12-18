// Every name the project gives AWS resources comes from fleet.json project.name, so two projects
// (or two copies of this sample) can live in one account without clashing.
import { typeShort } from './fleet-config';

export const pascal = (name: string) => name.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('');

export interface Names {
  readonly prefix: string;
  readonly hubStack: string;
  readonly peerRoutesStack: string;
  readonly routerStack: string;
  readonly netStack: (regionKey: string) => string;
  readonly fleetStack: (regionKey: string) => string;
  readonly linkStack: (regionKey: string) => string;
  readonly configKey: string;               // key prefix of the router config in the artifacts bucket
  readonly regionsKey: string;
  readonly servicesKey: string;
  readonly poolsKey: string;
  readonly drainKey: string;                // scale-in drain markers written by the routers
  readonly createdAsg: (regionKey: string, service: string, instanceType: string) => string;
  readonly launchTemplate: (regionKey: string, service: string) => string;
  readonly apiDestination: string;
  readonly routerEventsRule: string;
  readonly forwardRule: (regionKey: string) => string;
  readonly linkPolicy: (regionKey: string) => string;
  readonly routerArtifactsKey: string;      // key prefix in the artifacts bucket
  readonly gpuArtifactsKey: string;
}

export function names(prefix: string): Names {
  const stack = pascal(prefix);
  return {
    prefix,
    hubStack: `${stack}Hub`,
    peerRoutesStack: `${stack}HubPeerRoutes`,
    routerStack: `${stack}Router`,
    netStack: key => `${stack}Net-${key}`,
    fleetStack: key => `${stack}Fleet-${key}`,
    linkStack: key => `${stack}RouterLink-${key}`,
    configKey: 'config',
    regionsKey: 'config/regions.json',
    servicesKey: 'config/services.json',
    poolsKey: 'config/pools.json',
    drainKey: 'state/drain',
    createdAsg: (key, service, instanceType) => `${prefix}-${key}-${service}-${typeShort(instanceType)}`,
    launchTemplate: (key, service) => `${prefix}-${key}-${service}`,
    apiDestination: `${prefix}-router-events`,
    routerEventsRule: `${prefix}-router-asg-events`,
    forwardRule: key => `${prefix}-${key}-asg-events`,
    linkPolicy: key => `${prefix}-link-${key}`,
    routerArtifactsKey: 'router',
    gpuArtifactsKey: 'gpu',
  };
}
