import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { fleetRegion, FleetRegion, loadFleetConfig } from '../lib/config/fleet-config';
import { servicePorts } from '../lib/config/fleet-plan';
import { GpuNetStack } from '../lib/1-network/gpu-net';
import { HubStack } from '../lib/1-network/hub';
import { HubPeerRoutesStack } from '../lib/1-network/hub-peer-routes';

const account = '111111111111';
const config = loadFleetConfig();
const hub = { region: 'ap-south-1', vpcId: 'vpc-0a0a0a0a0a0a0a0a0', cidr: '10.60.0.0/16', routerSubnetIds: ['subnet-0d0d0d0d0d0d0d0d1', 'subnet-0d0d0d0d0d0d0d0d2'] };

const noEdgeOrLoadBalancer = (t: Template) => {
  t.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 0);
  t.resourceCountIs('AWS::CloudFront::Distribution', 0);
  t.resourceCountIs('AWS::CloudFront::VpcOrigin', 0);
};

test('VoxHub new: router-public/router-private/origin subnets, one NAT, S3 endpoint, BPA exclusion only on origin subnets', () => {
  const stack = new HubStack(new App(), 'VoxHub', {
    env: { account, region: 'ap-south-1' },
    network: { mode: 'new', cidr: '10.60.0.0/16', availabilityZones: ['ap-south-1a', 'ap-south-1b', 'ap-south-1c'] },
  });
  const t = Template.fromStack(stack);
  t.hasResourceProperties('AWS::EC2::VPC', { CidrBlock: '10.60.0.0/16' });
  t.resourceCountIs('AWS::EC2::NatGateway', 1);
  t.hasResourceProperties('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Gateway' });
  const subnets = t.findResources('AWS::EC2::Subnet');
  const originIds = Object.keys(subnets).filter(id => /origin/i.test(id));
  expect(originIds).toHaveLength(3);
  for (const id of originIds) expect(subnets[id].Properties.CidrBlock).toMatch(/\/27$/);
  const exclusions = Object.values(t.findResources('AWS::EC2::VPCBlockPublicAccessExclusion'));
  expect(exclusions).toHaveLength(3);
  for (const e of exclusions) expect(originIds).toContain(e.Properties.SubnetId.Ref);
  for (const key of ['VpcId', 'Cidr', 'RouterSubnetIds', 'RouterRouteTableIds', 'OriginSubnetIds', 'OriginSubnetCidrs', 'ArtifactsBucket']) {
    t.hasOutput(key, {});
  }
  t.hasResource('AWS::S3::Bucket', {
    DeletionPolicy: 'Retain',
    Properties: Match.objectLike({ PublicAccessBlockConfiguration: Match.objectLike({ BlockPublicAcls: true, RestrictPublicBuckets: true }) }),
  });
  t.hasResourceProperties('AWS::S3::BucketPolicy', Match.objectLike({
    PolicyDocument: Match.objectLike({ Statement: Match.arrayWith([Match.objectLike({ Effect: 'Deny',
      Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]) }),
  }));
  noEdgeOrLoadBalancer(t);
  expect(() => new HubStack(new App(), 'Bad', { env: { account, region: 'ap-south-1' },
    network: { mode: 'new', cidr: '10.60.0.0/16', availabilityZones: ['ap-south-1a'] } })).toThrow(/2 zones/);
});

test('VoxHub existing: no VPC, BPA exclusions on the named origin subnets, outputs from the facts', () => {
  const t = Template.fromStack(new HubStack(new App(), 'VoxHub', {
    env: { account, region: 'ap-south-1' },
    network: { mode: 'existing', vpcId: 'vpc-0b0b0b0b0b0b0b0b0', cidr: '10.90.0.0/16', routerSubnetIds: ['subnet-0d0d0d0d0d0d0d0d3'], routerRouteTableIds: ['rtb-0b0b0b0b0b0b0b0b0', 'rtb-0b0b0b0b0b0b0b0b0'],
      originSubnetIds: ['subnet-0e0e0e0e0e0e0e0e1', 'subnet-0e0e0e0e0e0e0e0e2'], originSubnetCidrs: ['10.90.9.0/27', '10.90.9.32/27'] },
  }));
  t.resourceCountIs('AWS::EC2::VPC', 0);
  t.hasResourceProperties('AWS::EC2::VPCBlockPublicAccessExclusion', { SubnetId: 'subnet-0e0e0e0e0e0e0e0e2' });
  t.resourceCountIs('AWS::EC2::VPCBlockPublicAccessExclusion', 2);
  t.hasOutput('RouterRouteTableIds', { Value: 'rtb-0b0b0b0b0b0b0b0b0' });
});

test('VoxNet new: GPU VPC with one NAT, SG ingress only from the hub CIDR, peering to the hub and return routes', () => {
  const entry = fleetRegion(config, 'ohio');
  const t = Template.fromStack(new GpuNetStack(new App(), 'VoxNet-malaysia', {
    env: { account, region: entry.region }, prefix: 'demo', entry, ports: servicePorts(config), hub,
    availabilityZones: ['us-east-2a', 'us-east-2b'],
  }));
  t.hasResourceProperties('AWS::EC2::VPC', { CidrBlock: '10.62.0.0/16' });
  t.resourceCountIs('AWS::EC2::NatGateway', 1);
  const sgs = Object.values(t.findResources('AWS::EC2::SecurityGroup'));
  expect(sgs).toHaveLength(1);
  expect(sgs[0].Properties.SecurityGroupIngress).toEqual([
    expect.objectContaining({ IpProtocol: 'tcp', FromPort: 8000, ToPort: 8000, CidrIp: '10.60.0.0/16' })]);
  t.hasResourceProperties('AWS::EC2::VPCPeeringConnection', { PeerVpcId: 'vpc-0a0a0a0a0a0a0a0a0', PeerRegion: 'ap-south-1' });
  expect(Object.values(t.findResources('AWS::EC2::Route')).filter(r => r.Properties.DestinationCidrBlock === '10.60.0.0/16')).toHaveLength(2);
  for (const key of ['VpcId', 'SubnetIds', 'SecurityGroupId', 'RoutedCidrs', 'PeeringId']) t.hasOutput(key, {});
  t.resourceCountIs('AWS::EC2::NetworkAclEntry', 0);
  noEdgeOrLoadBalancer(t);
});

test('VoxNet hub mode (router region): only the GPU SG, in the hub VPC, no peering', () => {
  const entry = fleetRegion(config, 'virginia');
  const t = Template.fromStack(new GpuNetStack(new App(), 'VoxNet-mumbai', {
    env: { account, region: entry.region }, prefix: 'demo', entry, ports: [5000, 6000], hub,
  }));
  t.resourceCountIs('AWS::EC2::VPC', 0);
  t.resourceCountIs('AWS::EC2::VPCPeeringConnection', 0);
  t.resourceCountIs('AWS::EC2::Route', 0);
  t.hasResourceProperties('AWS::EC2::SecurityGroup', {
    VpcId: 'vpc-0a0a0a0a0a0a0a0a0',
    SecurityGroupIngress: [Match.objectLike({ FromPort: 5000, CidrIp: '10.60.0.0/16' }), Match.objectLike({ FromPort: 6000, CidrIp: '10.60.0.0/16' })],
  });
  t.hasOutput('SubnetIds', { Value: 'subnet-0d0d0d0d0d0d0d0d1,subnet-0d0d0d0d0d0d0d0d2' });
  noEdgeOrLoadBalancer(t);
});

test('VoxNet existing: NACL rules both ways for custom NACLs, peering on their route tables, overlap with the hub refused', () => {
  const entry: FleetRegion = { key: 'ext', region: 'ap-southeast-1', priority: 50, network: { mode: 'existing', vpcId: 'vpc-0b0b0b0b0b0b0b0b0', subnetIds: ['subnet-0c0c0c0c0c0c0c0c1'] } };
  const existing = { vpcId: 'vpc-0b0b0b0b0b0b0b0b0', subnetIds: ['subnet-0c0c0c0c0c0c0c0c1'], subnetCidrs: ['10.80.1.0/24'], routeTableIds: ['rtb-0a0a0a0a0a0a0a0a0'], customNaclIds: ['acl-0c0c0c0c0c0c0c0c0'] };
  const t = Template.fromStack(new GpuNetStack(new App(), 'Ext', { env: { account, region: entry.region }, prefix: 'demo', entry, ports: [5000], hub, existing }));
  t.resourceCountIs('AWS::EC2::VPC', 0);
  t.hasResourceProperties('AWS::EC2::NetworkAclEntry', { Egress: false, PortRange: { From: 5000, To: 5000 }, CidrBlock: '10.60.0.0/16' });
  t.hasResourceProperties('AWS::EC2::NetworkAclEntry', { Egress: true, PortRange: { From: 1024, To: 65535 } });
  t.hasResourceProperties('AWS::EC2::Route', { RouteTableId: 'rtb-0a0a0a0a0a0a0a0a0', DestinationCidrBlock: '10.60.0.0/16' });
  t.hasOutput('RoutedCidrs', { Value: '10.80.1.0/24' });
  expect(() => new GpuNetStack(new App(), 'Bad', { env: { account, region: entry.region }, prefix: 'demo', entry, ports: [5000], hub,
    existing: { ...existing, subnetCidrs: ['10.60.5.0/24'] } })).toThrow(/overlaps the hub/);
});

test('VoxHubPeerRoutes: every router route table to every peered region CIDR', () => {
  const t = Template.fromStack(new HubPeerRoutesStack(new App(), 'VoxHubPeerRoutes', {
    env: { account, region: 'ap-south-1' }, routerRouteTableIds: ['rtb-01010101010101011', 'rtb-01010101010101012'],
    peers: [{ key: 'malaysia', peeringId: 'pcx-0a', cidrs: ['10.64.0.0/16'] }, { key: 'us-east-2', peeringId: 'pcx-0b', cidrs: ['10.62.0.0/16'] }],
  }));
  t.resourceCountIs('AWS::EC2::Route', 4);
  t.hasResourceProperties('AWS::EC2::Route', { RouteTableId: 'rtb-01010101010101012', DestinationCidrBlock: '10.62.0.0/16', VpcPeeringConnectionId: 'pcx-0b' });
});
