// Layer 1, GPU region (<Prefix>Net-<key>): private GPU subnets with one NAT gateway and an S3 endpoint (new),
// or subnets you already run (existing); the GPU security group (every service port in fleet.json, from the hub CIDR only); NACL rules when the subnets use a custom NACL; VPC peering
// to the hub, requested from this side, with its return route. In the router region (mode hub) the
// GPUs share the hub VPC, so only the security group is created. No load balancer or CloudFront:
// the router dials each machine's private IP.
import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { cidrsOverlap, FleetRegion } from '../config/fleet-config';
import { pascal } from '../config/naming';

export const NACL_RULE_BASE = 150;
const EPHEMERAL_PORTS = { from: 1024, to: 65535 };

// Facts about existing subnets that the deploy script reads from EC2.
export interface ExistingSubnets {
  readonly vpcId: string;
  readonly subnetIds: readonly string[];
  readonly subnetCidrs: readonly string[];
  readonly routeTableIds: readonly string[];
  readonly customNaclIds: readonly string[];
}

export interface HubRef {
  readonly region: string;
  readonly vpcId: string;
  readonly cidr: string;
  readonly routerSubnetIds: readonly string[];
}

export interface GpuNetProps extends StackProps {
  readonly prefix: string;
  readonly entry: FleetRegion;
  readonly ports: readonly number[];
  readonly hub: HubRef;
  readonly availabilityZones?: readonly string[];   // new mode: zones offering the region's GPU types
  readonly existing?: ExistingSubnets;               // existing mode
}

export class GpuNetStack extends Stack {
  constructor(scope: Construct, id: string, props: GpuNetProps) {
    super(scope, id, props);
    const { entry, hub } = props;
    const net = entry.network;
    if (props.ports.length === 0) throw new Error(`${entry.key}: no service port`);
    let vpcId: string;
    let subnetIds: string[];
    let routeTableIds: string[] = [];
    let customNaclIds: readonly string[] = [];
    let routedCidrs: string[];

    if (net.mode === 'hub') {
      vpcId = hub.vpcId;
      subnetIds = [...hub.routerSubnetIds];
      routedCidrs = [hub.cidr];
    } else if (net.mode === 'new') {
      const zones = props.availabilityZones ?? [];
      if (zones.length === 0) throw new Error(`${entry.key}: availabilityZones is required for a new network`);
      const vpc = new ec2.Vpc(this, 'Vpc', {
        ipAddresses: ec2.IpAddresses.cidr(net.cidr), availabilityZones: [...zones], natGateways: 1,
        restrictDefaultSecurityGroup: false,
        subnetConfiguration: [
          { name: 'gpu', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 20 },
          { name: 'nat', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 28 },
        ],
      });
      vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 });
      vpcId = vpc.vpcId;
      subnetIds = vpc.privateSubnets.map(s => s.subnetId);
      routeTableIds = vpc.privateSubnets.map(s => s.routeTable.routeTableId);
      routedCidrs = [net.cidr];
    } else {
      const facts = props.existing;
      if (!facts) throw new Error(`${entry.key}: an existing network needs the subnet facts`);
      if (facts.vpcId !== net.vpcId) throw new Error(`${entry.key}: subnet facts are for ${facts.vpcId}, fleet.json names ${net.vpcId}`);
      for (const cidr of facts.subnetCidrs) {
        if (cidrsOverlap(cidr, hub.cidr)) throw new Error(`${entry.key}: subnet ${cidr} overlaps the hub ${hub.cidr}`);
      }
      vpcId = facts.vpcId;
      subnetIds = [...facts.subnetIds];
      routeTableIds = [...new Set(facts.routeTableIds)];
      customNaclIds = [...new Set(facts.customNaclIds)];
      routedCidrs = [...facts.subnetCidrs];
    }

    const gpuSg = new ec2.CfnSecurityGroup(this, 'GpuSecurityGroup', {
      // A description change replaces the security group, so this text must never change once deployed.
      groupDescription: `${pascal(props.prefix)} GPU ${entry.key}: service ports from the hub only`,
      vpcId,
      securityGroupIngress: props.ports.map(port => ({
        ipProtocol: 'tcp', fromPort: port, toPort: port, cidrIp: hub.cidr, description: `service port ${port} from the router hub`,
      })),
      securityGroupEgress: [{ ipProtocol: '-1', cidrIp: '0.0.0.0/0', description: 'setup downloads and SSM through NAT' }],
      tags: [{ key: 'Name', value: `${props.prefix}-gpu-${entry.key}` }],
    });

    // NACLs are stateless: allow each service port in and the replies out.
    customNaclIds.forEach((naclId, naclIndex) => {
      props.ports.forEach((port, portIndex) => new ec2.CfnNetworkAclEntry(this, `NaclServiceIn${naclIndex}x${portIndex}`, {
        networkAclId: naclId, ruleNumber: NACL_RULE_BASE + portIndex, egress: false, ruleAction: 'allow', protocol: 6,
        cidrBlock: hub.cidr, portRange: { from: port, to: port },
      }));
      new ec2.CfnNetworkAclEntry(this, `NaclReplyOut${naclIndex}`, {
        networkAclId: naclId, ruleNumber: NACL_RULE_BASE, egress: true, ruleAction: 'allow', protocol: 6,
        cidrBlock: hub.cidr, portRange: EPHEMERAL_PORTS,
      });
    });

    if (net.mode !== 'hub') {
      // Requested from this side so one deploy creates the link and its return route (same account, so
      // it is accepted). The hub-side routes are in <Prefix>HubPeerRoutes.
      const peering = new ec2.CfnVPCPeeringConnection(this, 'HubPeering', {
        vpcId, peerVpcId: hub.vpcId, peerRegion: hub.region,
        tags: [{ key: 'Name', value: `${props.prefix}-hub-${entry.key}` }],
      });
      routeTableIds.forEach((routeTableId, index) => {
        new ec2.CfnRoute(this, `HubRoute${index}`, {
          routeTableId, destinationCidrBlock: hub.cidr, vpcPeeringConnectionId: peering.ref,
        }).addResourceDependency(peering);
      });
      new CfnOutput(this, 'PeeringId', { value: peering.ref });
    }

    new CfnOutput(this, 'VpcId', { value: vpcId });
    new CfnOutput(this, 'SubnetIds', { value: subnetIds.join(',') });
    new CfnOutput(this, 'SecurityGroupId', { value: gpuSg.attrGroupId });
    new CfnOutput(this, 'RoutedCidrs', { value: routedCidrs.join(',') });
  }
}
