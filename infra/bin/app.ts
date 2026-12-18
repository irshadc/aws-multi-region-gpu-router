#!/usr/bin/env node
// One stack per synth, chosen by context `stage`:
//   1 network:      hub | net | peer-routes
//   2 router:       router
//   3 fleet:        fleet
//   4 registration: link
// The scripts in scripts/ pass the facts each layer needs from the layers below as context.
import { App, LegacyStackSynthesizer } from 'aws-cdk-lib';
import { ExistingSubnets, GpuNetStack, HubRef } from '../lib/1-network/gpu-net';
import { ExistingHubFacts, HubStack } from '../lib/1-network/hub';
import { HubPeer, HubPeerRoutesStack } from '../lib/1-network/hub-peer-routes';
import { RouterHub, RouterStack } from '../lib/2-router/router';
import { AsgSizes, FleetServiceHost, GpuFleetStack } from '../lib/3-fleet/gpu-fleet';
import { RouterLinkStack } from '../lib/4-registration/router-link';
import { existingCognito, fleetRegion, loadFleetConfig } from '../lib/config/fleet-config';
import { createdGroups, registeredAsgNames, servicePorts } from '../lib/config/fleet-plan';
import { names } from '../lib/config/naming';

const STAGES = 'hub, net, peer-routes, router, fleet, link';
const app = new App();
const account = process.env.CDK_DEFAULT_ACCOUNT;
if (!account) throw new Error('CDK_DEFAULT_ACCOUNT is required');
const stage = app.node.tryGetContext('stage') as string | undefined;
if (!stage) throw new Error(`context stage is required (${STAGES})`);
const required = (name: string): string => {
  const value = app.node.tryGetContext(name) as string | undefined;
  if (!value) throw new Error(`context ${name} is required for stage ${stage}`);
  return value;
};
const json = <T>(name: string): T => JSON.parse(required(name)) as T;
const config = loadFleetConfig();
const n = names(config.project.name);
const routerEnv = { account, region: config.router.region };
// No CDK bootstrap needed: templates are small and carry no file assets.
const synthesizer = () => new LegacyStackSynthesizer();
const regionEnv = (key: string) => ({ account, region: fleetRegion(config, key).region });

switch (stage) {
  case 'hub': {
    const net = config.hub.network;
    new HubStack(app, n.hubStack, {
      env: routerEnv, synthesizer: synthesizer(),
      network: net.mode === 'new'
        ? { mode: 'new', cidr: net.cidr, availabilityZones: required('availabilityZones').split(',') }
        : { mode: 'existing', ...json<ExistingHubFacts>('hubExisting') },
    });
    break;
  }
  case 'net': {
    const entry = fleetRegion(config, required('region'));
    new GpuNetStack(app, n.netStack(entry.key), {
      env: regionEnv(entry.key), synthesizer: synthesizer(), prefix: n.prefix, entry,
      ports: servicePorts(config),
      hub: { region: config.router.region, ...json<Omit<HubRef, 'region'>>('hub') },
      availabilityZones: entry.network.mode === 'new' ? required('availabilityZones').split(',') : undefined,
      existing: entry.network.mode === 'existing' ? json<ExistingSubnets>('existing') : undefined,
    });
    break;
  }
  case 'peer-routes':
    new HubPeerRoutesStack(app, n.peerRoutesStack, {
      env: routerEnv, synthesizer: synthesizer(),
      routerRouteTableIds: required('routerRouteTableIds').split(','), peers: json<HubPeer[]>('hubPeers'),
    });
    break;
  case 'router':
    new RouterStack(app, n.routerStack, {
      env: routerEnv, synthesizer: synthesizer(), names: n,
      hub: json<RouterHub>('hub'),
      artifactsBucket: required('artifactsBucket'), routerSourceKey: required('routerSourceKey'),
      amiId: required('routerAmiId'),
      instanceType: (app.node.tryGetContext('routerInstanceType') as string | undefined) ?? config.router.instanceType,
      port: config.router.port, scaling: config.router.scaling,
      nodeVersion: required('nodeVersion'), nodeSha256: required('nodeSha256'),
      originToken: required('originToken'), upstreamToken: required('upstreamToken'), routerEventKey: required('routerEventKey'),
      cloudfrontPrefixListId: required('cloudfrontPrefixListId'),
      cognito: existingCognito(config.router),
    });
    break;
  case 'fleet': {
    const key = required('region');
    new GpuFleetStack(app, n.fleetStack(key), {
      env: regionEnv(key), synthesizer: synthesizer(), names: n, regionKey: key,
      groups: createdGroups(config, key),
      services: json<FleetServiceHost[]>('services'),
      artifactsBucket: required('artifactsBucket'), artifactsRegion: config.router.region,
      securityGroupId: required('securityGroupId'),
      subnetsByType: json<Record<string, string[]>>('subnetsByType'),
      sizes: json<Record<string, AsgSizes>>('sizes'),
    });
    break;
  }
  case 'link': {
    const key = required('region');
    new RouterLinkStack(app, n.linkStack(key), {
      env: regionEnv(key), synthesizer: synthesizer(), names: n, regionKey: key,
      routerRegion: config.router.region, routerRoleName: required('routerRoleName'),
      asgNames: registeredAsgNames(config, key),
    });
    break;
  }
  default:
    throw new Error(`unknown stage ${stage} (${STAGES})`);
}
