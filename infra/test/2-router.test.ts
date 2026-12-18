import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { RouterProps, RouterStack } from '../lib/2-router/router';
import { ASG_EVENT_DETAIL_TYPES } from '../lib/config/fleet-plan';
import { names } from '../lib/config/naming';

const account = '111111111111';
const props = (over: Partial<RouterProps> = {}): RouterProps => ({
  env: { account, region: 'us-east-1' }, names: names('demo'),
  hub: {
    vpcId: 'vpc-0a0a0a0a0a0a0a0a0', cidr: '10.60.0.0/16',
    routerSubnets: [{ id: 'subnet-0d0d0d0d0d0d0d0d1', az: 'us-east-1a', cidr: '10.60.48.0/20' }, { id: 'subnet-0d0d0d0d0d0d0d0d2', az: 'us-east-1b', cidr: '10.60.64.0/20' }],
    originSubnets: [{ id: 'subnet-0e0e0e0e0e0e0e0e1', az: 'us-east-1a', cidr: '10.60.96.0/27' }, { id: 'subnet-0e0e0e0e0e0e0e0e2', az: 'us-east-1b', cidr: '10.60.96.32/27' }],
  },
  artifactsBucket: 'artifacts', routerSourceKey: 'router/abc-router-source.tar.gz',
  amiId: 'ami-0aaaaaaaaaaaaaaaa', instanceType: 'm8g.large', port: 8080, scaling: { min: 2, max: 6, cpuTargetPercent: 50 },
  nodeVersion: 'v26.15.0', nodeSha256: 'a'.repeat(64),
  originToken: 'origin-token', upstreamToken: 'upstream-token', routerEventKey: 'event-key',
  cloudfrontPrefixListId: 'pl-0cf0cf0cf0cf0cf00', ...over,
});
const template = (over: Partial<RouterProps> = {}) => Template.fromStack(new RouterStack(new App(), 'DemoRouter', props(over)));

test('router group: min..max Graviton routers with CPU target tracking and one-at-a-time rolling updates', () => {
  const t = template();
  t.hasResourceProperties('AWS::EC2::LaunchTemplate', {
    LaunchTemplateData: Match.objectLike({ ImageId: 'ami-0aaaaaaaaaaaaaaaa', InstanceType: 'm8g.large',
      MetadataOptions: { HttpTokens: 'required' }, NetworkInterfaces: [Match.objectLike({ AssociatePublicIpAddress: false })] }),
  });
  const asg = Object.values(t.findResources('AWS::AutoScaling::AutoScalingGroup'))[0];
  expect(asg.Properties).toMatchObject({ MinSize: '2', MaxSize: '6', VPCZoneIdentifier: ['subnet-0d0d0d0d0d0d0d0d1', 'subnet-0d0d0d0d0d0d0d0d2'] });
  expect(asg.Properties.DesiredCapacity).toBeUndefined();
  expect(asg.UpdatePolicy).toEqual({ AutoScalingRollingUpdate: { MinInstancesInService: 1, MaxBatchSize: 1, PauseTime: 'PT0S' } });
  t.hasResourceProperties('AWS::AutoScaling::ScalingPolicy', {
    PolicyType: 'TargetTrackingScaling',
    TargetTrackingConfiguration: { PredefinedMetricSpecification: { PredefinedMetricType: 'ASGAverageCPUUtilization' }, TargetValue: 50 },
  });
  expect(() => template({ instanceType: 'm7i.large' })).toThrow(/not Graviton/);
});

test('edge: internal ALB open only to CloudFront, origin header rule, CloudFront VPC origin, Cognito pool', () => {
  const t = template();
  t.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', { Scheme: 'internal', Subnets: ['subnet-0e0e0e0e0e0e0e0e1', 'subnet-0e0e0e0e0e0e0e0e2'] });
  const albIngress = Object.values(t.findResources('AWS::EC2::SecurityGroup')).flatMap(sg => sg.Properties.SecurityGroupIngress ?? [])
    .concat(Object.values(t.findResources('AWS::EC2::SecurityGroupIngress')).map(r => r.Properties))
    .filter(rule => rule.FromPort === 80);
  expect(albIngress).toEqual([expect.objectContaining({ SourcePrefixListId: 'pl-0cf0cf0cf0cf0cf00' })]);
  t.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
    Conditions: [{ Field: 'http-header', HttpHeaderConfig: { HttpHeaderName: 'x-origin-verify', Values: ['origin-token'] } }],
  });
  t.hasResourceProperties('AWS::CloudFront::VpcOrigin', Match.anyValue());
  t.hasResourceProperties('AWS::Cognito::UserPool', { AdminCreateUserConfig: { AllowAdminCreateUserOnly: true } });
  t.hasResourceProperties('AWS::Cognito::UserPoolClient', { ExplicitAuthFlows: Match.arrayWith(['ALLOW_USER_PASSWORD_AUTH']), GenerateSecret: false });
});

test('existing Cognito pool: no pool or client created, its IDs and region in the user data and outputs', () => {
  const t = template({ cognito: { region: 'ap-south-1', userPoolId: 'ap-south-1_Abc123', clientId: 'client123' } });
  t.resourceCountIs('AWS::Cognito::UserPool', 0);
  t.resourceCountIs('AWS::Cognito::UserPoolClient', 0);
  const userData = JSON.stringify(t.findResources('AWS::EC2::LaunchTemplate'));
  for (const text of ['COGNITO_REGION=ap-south-1', 'COGNITO_USER_POOL_ID=ap-south-1_Abc123', 'COGNITO_CLIENT_ID=client123']) expect(userData).toContain(text);
  t.hasOutput('UserPoolId', { Value: 'ap-south-1_Abc123' });
  t.hasOutput('UserPoolRegion', { Value: 'ap-south-1' });
  expect(JSON.stringify(template().findResources('AWS::EC2::LaunchTemplate'))).toContain('COGNITO_REGION=us-east-1');
});

test('user data: S3 config and drain URIs, instance ID from cloud-init, no SSM and no placeholders left', () => {
  const userData = JSON.stringify(template().findResources('AWS::EC2::LaunchTemplate'));
  for (const text of ['linux-arm64', 'ROUTER_REGION=us-east-1', 'ROUTER_VPC_ID=vpc-0a0a0a0a0a0a0a0a0', 'ROUTER_EVENT_KEY=event-key',
    'ROUTER_CONFIG_URI=s3://artifacts/config', 'ROUTER_DRAIN_URI=s3://artifacts/state/drain',
    's3://artifacts/router/abc-router-source.tar.gz', '/var/lib/cloud/data/instance-id', 'PORT=8080', 'v26.15.0', 'demo-router']) {
    expect(userData).toContain(text);
  }
  expect(userData).not.toMatch(/__[A-Z_]+__/);
  expect(userData).not.toMatch(/ssm|169\.254/i);
});

test('router role: config and source reads, services.json and drain-marker writes, read-only discovery; no ASG changes', () => {
  const policies = JSON.stringify(template().findResources('AWS::IAM::Policy'));
  for (const text of ['artifacts/config/*', 'artifacts/router/*', 'artifacts/config/services.json', 'artifacts/state/drain/*',
    'autoscaling:DescribeAutoScalingInstances', 'ec2:DescribeVpcPeeringConnections']) {
    expect(policies).toContain(text);
  }
  for (const action of ['autoscaling:UpdateAutoScalingGroup', 'autoscaling:CompleteLifecycleAction', 'ssm:']) expect(policies).not.toContain(action);
});

test('events: API key connection, API destination to CloudFront /v1/fleet/events, one rule for any ASG event', () => {
  const t = template();
  t.hasResourceProperties('AWS::Events::Connection', {
    AuthorizationType: 'API_KEY',
    AuthParameters: { ApiKeyAuthParameters: { ApiKeyName: 'x-router-event-key', ApiKeyValue: 'event-key' } },
  });
  const destination = Object.values(t.findResources('AWS::Events::ApiDestination'))[0].Properties;
  expect(destination.Name).toBe('demo-router-events');
  expect(JSON.stringify(destination.InvocationEndpoint)).toContain('/v1/fleet/events');
  const rule = Object.values(t.findResources('AWS::Events::Rule'))[0].Properties;
  expect(rule.Name).toBe('demo-router-asg-events');
  expect(rule.EventPattern).toEqual({ source: ['aws.autoscaling'], 'detail-type': ASG_EVENT_DETAIL_TYPES });
  expect(JSON.stringify(rule.Targets[0].RoleArn)).toContain('EventsRole');
  t.hasResourceProperties('AWS::IAM::Policy', { PolicyDocument: { Statement: [Match.objectLike({ Action: 'events:InvokeApiDestination' })] } });
});
