// Layer 1, router region (<Prefix>HubPeerRoutes): routes from every router route table to each peered
// region's GPU CIDRs. Kept out of <Prefix>Hub so adding a region never touches the hub VPC stack.
import { Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

export interface HubPeer {
  readonly key: string;
  readonly peeringId: string;
  readonly cidrs: readonly string[];
}

export interface HubPeerRoutesProps extends StackProps {
  readonly routerRouteTableIds: readonly string[];
  readonly peers: readonly HubPeer[];
}

export class HubPeerRoutesStack extends Stack {
  constructor(scope: Construct, id: string, props: HubPeerRoutesProps) {
    super(scope, id, props);
    if (props.routerRouteTableIds.length === 0) throw new Error('no router route tables');
    if (props.peers.length === 0) throw new Error('no peered regions');
    for (const peer of props.peers) {
      if (!/^pcx-[0-9a-f]+$/.test(peer.peeringId)) throw new Error(`${peer.key}: bad peering ID ${peer.peeringId}`);
      props.routerRouteTableIds.forEach((routeTableId, tableIndex) => peer.cidrs.forEach((cidr, cidrIndex) => {
        new ec2.CfnRoute(this, `Route-${peer.key}-${tableIndex}-${cidrIndex}`, {
          routeTableId, destinationCidrBlock: cidr, vpcPeeringConnectionId: peer.peeringId,
        });
      }));
    }
  }
}
