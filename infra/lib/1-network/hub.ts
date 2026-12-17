// Layer 1, router region: the hub VPC. router-public holds the NAT gateway, router-private holds the
// router (and the router region's GPUs), origin holds only the internal ALB that CloudFront reaches
// through a VPC origin. The account blocks internet ingress (VPC Block Public Access); only the origin
// subnets are excluded, because CloudFront VPC origins cannot attach to blocked subnets.
// Also the artifacts bucket: the router source and each service's GPU setup script, read at first boot.
import { CfnOutput, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

// Facts the deploy script reads from EC2 for an existing hub VPC.
export interface ExistingHubFacts {
  readonly vpcId: string;
  readonly cidr: string;
  readonly routerSubnetIds: readonly string[];
  readonly originSubnetIds: readonly string[];
  readonly originSubnetCidrs: readonly string[];
  readonly routerRouteTableIds: readonly string[];
}

export type HubStackNetwork =
  | { readonly mode: 'new'; readonly cidr: string; readonly availabilityZones: readonly string[] }
  | ({ readonly mode: 'existing' } & ExistingHubFacts);

export interface HubProps extends StackProps {
  readonly network: HubStackNetwork;
}

export class HubStack extends Stack {
  constructor(scope: Construct, id: string, props: HubProps) {
    super(scope, id, props);
    const net = props.network;
    let facts: ExistingHubFacts;
    if (net.mode === 'new') {
      if (net.availabilityZones.length < 2) throw new Error('hub: the internal ALB needs 2 zones');
      // Subnet group order fixes CIDR allocation: keep it stable so subnets are never replaced.
      const vpc = new ec2.Vpc(this, 'Vpc', {
        ipAddresses: ec2.IpAddresses.cidr(net.cidr), availabilityZones: [...net.availabilityZones], natGateways: 1,
        restrictDefaultSecurityGroup: false,
        subnetConfiguration: [
          { name: 'router-public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 20 },
          { name: 'router-private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 20 },
          { name: 'origin', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 27 },
        ],
      });
      vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 });
      const router = vpc.selectSubnets({ subnetGroupName: 'router-private' }).subnets;
      const origin = vpc.selectSubnets({ subnetGroupName: 'origin' }).subnets;
      facts = {
        vpcId: vpc.vpcId, cidr: net.cidr,
        routerSubnetIds: router.map(s => s.subnetId), routerRouteTableIds: router.map(s => s.routeTable.routeTableId),
        originSubnetIds: origin.map(s => s.subnetId), originSubnetCidrs: origin.map(s => s.ipv4CidrBlock),
      };
    } else {
      facts = net;
    }
    facts.originSubnetIds.forEach((subnetId, index) => new ec2.CfnVPCBlockPublicAccessExclusion(this, `OriginBpaExclusion${index}`, {
      subnetId, internetGatewayExclusionMode: 'allow-bidirectional',
    }));

    // Retained on stack delete: it holds the source of running machines.
    const artifacts = new s3.Bucket(this, 'Artifacts', {
      encryption: s3.BucketEncryption.S3_MANAGED, blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true, objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED, removalPolicy: RemovalPolicy.RETAIN,
    });

    new CfnOutput(this, 'ArtifactsBucket', { value: artifacts.bucketName });
    new CfnOutput(this, 'VpcId', { value: facts.vpcId });
    new CfnOutput(this, 'Cidr', { value: facts.cidr });
    new CfnOutput(this, 'RouterSubnetIds', { value: facts.routerSubnetIds.join(',') });
    new CfnOutput(this, 'RouterRouteTableIds', { value: [...new Set(facts.routerRouteTableIds)].join(',') });
    new CfnOutput(this, 'OriginSubnetIds', { value: facts.originSubnetIds.join(',') });
    new CfnOutput(this, 'OriginSubnetCidrs', { value: facts.originSubnetCidrs.join(',') });
  }
}
