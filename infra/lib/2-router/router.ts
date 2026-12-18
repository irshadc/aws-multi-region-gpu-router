// Layer 2, router region (<Prefix>Router), deployed once: an ASG of Graviton routers (min..max, scaled
// on CPU) in the hub router subnets. Every router reads its config from the artifacts bucket
// (config/*.json) on each scan, so routers are interchangeable and any of them can take a request. Also an internal ALB in the origin subnets that forwards only requests carrying x-origin-verify,
// CloudFront with a VPC origin on that ALB, a Cognito user pool for the dashboard (or an existing one), and the EventBridge
// path for ASG events: one rule for every ASG event on the default bus -> API destination
// POST https://<CloudFront>/v1/fleet/events with the x-router-event-key header. The router drops events
// for ASGs that are not registered, so layer 4 adds ASGs without touching this stack.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CfnOutput, Duration, Fn, Stack, StackProps } from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { anyAsgEventPattern } from '../config/fleet-plan';
import { ExistingCognito, RouterScaling } from '../config/fleet-config';
import { Names } from '../config/naming';

export const EVENT_KEY_HEADER = 'x-router-event-key';
export const ORIGIN_HEADER = 'x-origin-verify';
export const EVENTS_PATH = '/v1/fleet/events';
// Graviton families carry a 'g' after the generation digit (m8g, c7gn, r8gd, t4g). 2-deploy-router.sh
// checks the architecture with EC2 itself; this guard stops an x86 type reaching an arm64 AMI.
const GRAVITON_TYPE = /^[a-z]+\d+[a-z]*g[a-z]*\.[a-z0-9]+$/;
const EVENTS_RATE_PER_SECOND = 20;
const EVENT_MAX_AGE_SECONDS = 600;
const ROUTER_ROOT_VOLUME_GB = 30;

export interface HubSubnet {
  readonly id: string;
  readonly az: string;
  readonly cidr: string;
}

export interface RouterHub {
  readonly vpcId: string;
  readonly cidr: string;
  readonly routerSubnets: readonly HubSubnet[];
  readonly originSubnets: readonly HubSubnet[];
}

export interface RouterProps extends StackProps {
  readonly names: Names;
  readonly hub: RouterHub;
  readonly artifactsBucket: string;     // <Prefix>Hub ArtifactsBucket
  readonly routerSourceKey: string;     // key of the router tarball in that bucket (content-hashed)
  readonly amiId: string;
  readonly instanceType: string;
  readonly port: number;
  readonly scaling: RouterScaling;
  readonly nodeVersion: string;         // e.g. v26.15.0
  readonly nodeSha256: string;          // SHA-256 of node-<version>-linux-arm64.tar.xz from SHASUMS256.txt
  readonly originToken: string;
  readonly upstreamToken: string;
  readonly routerEventKey: string;
  readonly cloudfrontPrefixListId: string;  // com.amazonaws.global.cloudfront.origin-facing in the router region
  readonly cognito?: ExistingCognito;       // set: use this pool and client; unset: create a pool and client
}

interface DashboardSignIn {
  readonly region: string;
  readonly userPoolId: string;
  readonly clientId: string;
}

export class RouterStack extends Stack {
  constructor(scope: Construct, id: string, props: RouterProps) {
    super(scope, id, props);
    if (!GRAVITON_TYPE.test(props.instanceType)) throw new Error(`router instance type ${props.instanceType} is not Graviton (arm64)`);
    if (props.hub.originSubnets.length < 2) throw new Error('the internal ALB needs 2 origin subnets');
    if (props.hub.routerSubnets.length === 0) throw new Error('no router subnets');
    const { hub, names } = props;
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'HubVpc', {
      vpcId: hub.vpcId, vpcCidrBlock: hub.cidr,
      availabilityZones: [...new Set([...hub.routerSubnets, ...hub.originSubnets].map(s => s.az))],
    });
    const originSubnets = hub.originSubnets.map((s, i) =>
      ec2.Subnet.fromSubnetAttributes(this, `OriginSubnet${i}`, { subnetId: s.id, availabilityZone: s.az, ipv4CidrBlock: s.cidr }));

    const albSg = new ec2.SecurityGroup(this, 'AlbSecurityGroup', { vpc, allowAllOutbound: true });
    // CloudFront VPC origin traffic keeps CloudFront's origin-facing source addresses (not the managed
    // ENIs' subnet CIDRs), so the ALB allows that managed prefix list only.
    albSg.addIngressRule(ec2.Peer.prefixList(props.cloudfrontPrefixListId), ec2.Port.tcp(80), 'CloudFront VPC origin');
    const routerSg = new ec2.SecurityGroup(this, 'RouterSecurityGroup', { vpc, allowAllOutbound: true });
    routerSg.addIngressRule(albSg, ec2.Port.tcp(props.port), 'ALB to router');

    const signIn = props.cognito ?? this.dashboardUserPool();
    const role = this.routerRole(props);

    const launchTemplate = new ec2.CfnLaunchTemplate(this, 'LaunchTemplate', {
      launchTemplateData: {
        imageId: props.amiId,
        instanceType: props.instanceType,
        iamInstanceProfile: { arn: new iam.CfnInstanceProfile(this, 'RouterProfile', { roles: [role.roleName] }).attrArn },
        metadataOptions: { httpTokens: 'required' },
        networkInterfaces: [{ deviceIndex: 0, associatePublicIpAddress: false, groups: [routerSg.securityGroupId] }],
        userData: Fn.base64(this.userData(props, signIn)),
        blockDeviceMappings: [{ deviceName: '/dev/sda1',
          ebs: { volumeSize: ROUTER_ROOT_VOLUME_GB, volumeType: 'gp3', encrypted: true, deleteOnTermination: true } }],
      },
    });
    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'RouterTargets', {
      vpc, port: props.port, protocol: elbv2.ApplicationProtocol.HTTP, targetType: elbv2.TargetType.INSTANCE,
      healthCheck: { path: '/healthz', healthyHttpCodes: '200', interval: Duration.seconds(15) },
      deregistrationDelay: Duration.seconds(30),
    });
    // Routers share each GPU's stream limit (each admits limit / in-service routers), so the group can
    // grow and shrink at any time. A launch template change rolls through the group one router at a time.
    const { min, max, cpuTargetPercent } = props.scaling;
    const asg = new autoscaling.CfnAutoScalingGroup(this, 'RouterAsg', {
      minSize: String(min), maxSize: String(max),
      vpcZoneIdentifier: hub.routerSubnets.map(s => s.id),
      launchTemplate: { launchTemplateId: launchTemplate.ref, version: launchTemplate.attrLatestVersionNumber },
      targetGroupArns: [targetGroup.targetGroupArn],
      healthCheckType: 'ELB', healthCheckGracePeriod: 600,
      tags: [{ key: 'Name', value: `${names.prefix}-router`, propagateAtLaunch: true }],
    });
    asg.cfnOptions.updatePolicy = {
      autoScalingRollingUpdate: { minInstancesInService: Math.max(min - 1, 0), maxBatchSize: 1, pauseTime: 'PT0S' },
    };
    new autoscaling.CfnScalingPolicy(this, 'RouterCpuTarget', {
      autoScalingGroupName: asg.ref, policyType: 'TargetTrackingScaling',
      targetTrackingConfiguration: {
        predefinedMetricSpecification: { predefinedMetricType: 'ASGAverageCPUUtilization' }, targetValue: cpuTargetPercent,
      },
    });

    const alb = new elbv2.ApplicationLoadBalancer(this, 'InternalAlb', {
      vpc, internetFacing: false, securityGroup: albSg, vpcSubnets: { subnets: originSubnets }, idleTimeout: Duration.seconds(300),
    });
    // open: false keeps the ALB reachable only through the security group above, not 0.0.0.0/0.
    const listener = alb.addListener('Http', { port: 80, open: false, defaultAction: elbv2.ListenerAction.fixedResponse(403) });
    listener.addTargetGroups('Router', {
      priority: 10,
      conditions: [elbv2.ListenerCondition.httpHeader(ORIGIN_HEADER, [props.originToken])],
      targetGroups: [targetGroup],
    });
    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      defaultBehavior: {
        origin: origins.VpcOrigin.withApplicationLoadBalancer(alb, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          customHeaders: { [ORIGIN_HEADER]: props.originToken },
          readTimeout: Duration.seconds(60), keepaliveTimeout: Duration.seconds(60),
        }),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        compress: true,
      },
      comment: `${names.prefix} multi-region GPU router: dashboard and API`,
    });

    this.eventPath(props, distribution.distributionDomainName);

    new CfnOutput(this, 'DashboardUrl', { value: `https://${distribution.distributionDomainName}` });
    new CfnOutput(this, 'RouterRoleName', { value: role.roleName });
    new CfnOutput(this, 'UserPoolId', { value: signIn.userPoolId });
    new CfnOutput(this, 'UserPoolRegion', { value: signIn.region });
    new CfnOutput(this, 'RouterAsgName', { value: asg.ref });
  }

  // Read-only fleet discovery, the config documents, its source and the drain markers. The calls that change an
  // ASG (complete-lifecycle-action, set-instance-protection, update-auto-scaling-group) are granted per
  // registered ASG by layer 4, so the router can only act on ASGs you registered.
  private routerRole(props: RouterProps): iam.Role {
    const { names } = props;
    const role = new iam.Role(this, 'RouterRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    const object = (key: string) => `arn:${this.partition}:s3:::${props.artifactsBucket}/${key}`;
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [object(`${names.routerArtifactsKey}/*`), object(`${names.configKey}/*`), object(`${names.drainKey}/*`)],
    }));
    // Dashboard limit edits (services.json) and this router's drain markers.
    role.addToPolicy(new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [object(names.servicesKey), object(`${names.drainKey}/*`)] }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [`arn:${this.partition}:s3:::${props.artifactsBucket}`],
      conditions: { StringLike: { 's3:prefix': [`${names.drainKey}/*`] } },
    }));
    role.addToPolicy(new iam.PolicyStatement({
      // Describe calls support no resource-level permissions. DescribeAutoScalingInstances finds the
      // router's own group, whose in-service count splits each GPU's stream limit.
      actions: ['autoscaling:DescribeAutoScalingGroups', 'autoscaling:DescribeAutoScalingInstances',
        'ec2:DescribeInstances', 'ec2:DescribeVpcPeeringConnections'],
      resources: ['*'],
    }));
    return role;
  }

  private eventPath(props: RouterProps, domainName: string): void {
    const { names } = props;
    const connection = new events.CfnConnection(this, 'RouterEventsConnection', {
      name: names.apiDestination,
      authorizationType: 'API_KEY',
      authParameters: { apiKeyAuthParameters: { apiKeyName: EVENT_KEY_HEADER, apiKeyValue: props.routerEventKey } },
    });
    const destination = new events.CfnApiDestination(this, 'RouterEventsDestination', {
      name: names.apiDestination,
      connectionArn: connection.attrArn,
      httpMethod: 'POST',
      invocationEndpoint: `https://${domainName}${EVENTS_PATH}`,
      invocationRateLimitPerSecond: EVENTS_RATE_PER_SECOND,
    });
    const eventsRole = new iam.Role(this, 'EventsRole', { assumedBy: new iam.ServicePrincipal('events.amazonaws.com') });
    eventsRole.addToPolicy(new iam.PolicyStatement({ actions: ['events:InvokeApiDestination'], resources: [destination.attrArn] }));
    new events.CfnRule(this, 'RouterAsgEvents', {
      name: names.routerEventsRule,
      description: 'Every ASG event on this bus (local and forwarded from GPU regions) to the router',
      eventBusName: 'default',
      eventPattern: anyAsgEventPattern(),
      targets: [{
        id: 'RouterApi', arn: destination.attrArn, roleArn: eventsRole.roleArn,
        retryPolicy: { maximumEventAgeInSeconds: EVENT_MAX_AGE_SECONDS },
      }],
    });
  }

  private dashboardUserPool(): DashboardSignIn {
    const userPool = new cognito.UserPool(this, 'DashboardUsers', {
      selfSignUpEnabled: false, signInAliases: { username: true, email: true },
      passwordPolicy: { minLength: 12, requireDigits: true, requireLowercase: true, requireUppercase: true, requireSymbols: false },
    });
    const client = userPool.addClient('Dashboard', { authFlows: { userPassword: true }, generateSecret: false });
    return { region: this.region, userPoolId: userPool.userPoolId, clientId: client.userPoolClientId };
  }

  private userData(props: RouterProps, signIn: DashboardSignIn): string {
    let script = fs.readFileSync(path.join(__dirname, '..', '..', 'assets', 'router-setup.sh'), 'utf8');
    const replacements: Record<string, string> = {
      __PREFIX__: props.names.prefix,
      __ROUTER_SOURCE_URI__: `s3://${props.artifactsBucket}/${props.routerSourceKey}`,
      __NODE_VERSION__: props.nodeVersion,
      __NODE_SHA256__: props.nodeSha256,
      __ROUTER_REGION__: this.region,
      __ROUTER_VPC_ID__: props.hub.vpcId,
      __ROUTER_CONFIG_URI__: `s3://${props.artifactsBucket}/${props.names.configKey}`,
      __ROUTER_DRAIN_URI__: `s3://${props.artifactsBucket}/${props.names.drainKey}`,
      __ROUTER_EVENT_KEY__: props.routerEventKey,
      __UPSTREAM_TOKEN__: props.upstreamToken,
      __COGNITO_REGION__: signIn.region,
      __COGNITO_USER_POOL_ID__: signIn.userPoolId,
      __COGNITO_CLIENT_ID__: signIn.clientId,
      __ROUTER_PORT__: String(props.port),
    };
    for (const [key, value] of Object.entries(replacements)) script = script.split(key).join(value);
    return script;
  }
}
