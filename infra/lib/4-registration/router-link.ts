// Layer 4, every region with a registered ASG (<Prefix>RouterLink-<key>). For each registered ASG, created by
// layer 3 or not:
//   - a router-drain terminate lifecycle hook, so the router finishes running streams before scale-in;
//   - router permission to act on exactly that ASG (complete the hook, protect instances, set sizes);
//   - outside the router region, a rule forwarding the ASG's events to the router region default bus,
//     where the <Prefix>Router rule picks them up.
// The ASG itself (sizes, launch template, subnets, scaling policies) is not changed.
import { Stack, StackProps } from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { DRAIN_HOOK, asgEventPattern } from '../config/fleet-plan';
import { Names } from '../config/naming';

export interface RouterLinkProps extends StackProps {
  readonly names: Names;
  readonly regionKey: string;
  readonly routerRegion: string;
  readonly routerRoleName: string;        // <Prefix>Router RouterRoleName
  readonly asgNames: readonly string[];   // registered ASGs in this region
}

export const ROUTER_ASG_ACTIONS = [
  'autoscaling:CompleteLifecycleAction', 'autoscaling:SetInstanceProtection', 'autoscaling:UpdateAutoScalingGroup',
];

export class RouterLinkStack extends Stack {
  constructor(scope: Construct, id: string, props: RouterLinkProps) {
    super(scope, id, props);
    if (props.asgNames.length === 0) throw new Error(`${props.regionKey}: no registered ASG, nothing to deploy`);
    for (const asgName of props.asgNames) {
      new autoscaling.CfnLifecycleHook(this, `DrainHook${asgName.replace(/[^A-Za-z0-9]/g, '')}`, {
        autoScalingGroupName: asgName,
        lifecycleHookName: DRAIN_HOOK.name,
        lifecycleTransition: DRAIN_HOOK.transition,
        heartbeatTimeout: DRAIN_HOOK.heartbeatSeconds,
        defaultResult: DRAIN_HOOK.defaultResult,
      });
    }
    // IAM is global: this region's policy on the router role covers only this region's registered ASGs.
    new iam.CfnPolicy(this, 'RouterAsgControl', {
      policyName: props.names.linkPolicy(props.regionKey),
      roles: [props.routerRoleName],
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{
          Effect: 'Allow', Action: ROUTER_ASG_ACTIONS,
          Resource: props.asgNames.map(name =>
            `arn:${this.partition}:autoscaling:${this.region}:${this.account}:autoScalingGroup:*:autoScalingGroupName/${name}`),
        }],
      },
    });
    if (this.region === props.routerRegion) return;
    const routerBus = `arn:${this.partition}:events:${props.routerRegion}:${this.account}:event-bus/default`;
    const forwardRole = new iam.Role(this, 'ForwardRole', { assumedBy: new iam.ServicePrincipal('events.amazonaws.com') });
    forwardRole.addToPolicy(new iam.PolicyStatement({ actions: ['events:PutEvents'], resources: [routerBus] }));
    new events.CfnRule(this, 'ForwardAsgEvents', {
      name: props.names.forwardRule(props.regionKey),
      description: 'Registered ASG events to the router region default bus',
      eventBusName: 'default',
      eventPattern: asgEventPattern(props.asgNames),
      targets: [{ id: 'RouterRegionBus', arn: routerBus, roleArn: forwardRole.roleArn }],
    });
  }
}
