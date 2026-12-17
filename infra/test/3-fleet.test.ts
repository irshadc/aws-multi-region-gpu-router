import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { GpuFleetProps, GpuFleetStack } from '../lib/3-fleet/gpu-fleet';
import { names } from '../lib/config/naming';

const account = '111111111111';
const n = names('demo');
const props = (over: Partial<GpuFleetProps> = {}): GpuFleetProps => ({
  env: { account, region: 'us-east-2' }, names: n, regionKey: 'ohio',
  groups: [
    { service: 'tts', instanceType: 'g7.2xlarge', name: 'demo-ohio-tts-g7', max: 4 },
    { service: 'tts', instanceType: 'g7e.2xlarge', name: 'demo-ohio-tts-g7e', max: 4 },
    { service: 'llm', instanceType: 'p5.48xlarge', name: 'demo-ohio-llm-p5', max: 2 },
  ],
  services: [
    { name: 'tts', port: 8000, amiId: 'ami-0aaaaaaaaaaaaaaa1', setupKey: 'gpu/tts/abc-setup.sh', rootVolumeGb: 150, env: { NANOVLLM_REPO_REF: 'main' } },
    { name: 'llm', port: 9000, amiId: 'ami-0aaaaaaaaaaaaaaa2', setupKey: 'gpu/llm/def-setup.sh', rootVolumeGb: 500, env: {} },
  ],
  artifactsBucket: 'artifacts', artifactsRegion: 'us-east-1', securityGroupId: 'sg-01010101010101010',
  subnetsByType: { 'g7.2xlarge': ['subnet-1'], 'g7e.2xlarge': ['subnet-2'], 'p5.48xlarge': ['subnet-3'] },
  sizes: { 'demo-ohio-tts-g7': { min: 0, desired: 1, max: 4 }, 'demo-ohio-tts-g7e': { min: 0, desired: 0, max: 4 },
    'demo-ohio-llm-p5': { min: 0, desired: 0, max: 2 } },
  ...over,
});

test('one launch template per service from its host profile, one plain ASG per type', () => {
  const t = Template.fromStack(new GpuFleetStack(new App(), 'DemoFleet-ohio', props()));
  const templates = Object.values(t.findResources('AWS::EC2::LaunchTemplate')).map(r => r.Properties);
  expect(templates.map(lt => lt.LaunchTemplateName).sort()).toEqual(['demo-ohio-llm', 'demo-ohio-tts']);
  const tts = templates.find(lt => lt.LaunchTemplateName === 'demo-ohio-tts');
  expect(tts.LaunchTemplateData.ImageId).toBe('ami-0aaaaaaaaaaaaaaa1');
  expect(tts.LaunchTemplateData.BlockDeviceMappings[0].Ebs.VolumeSize).toBe(150);
  const userData = JSON.stringify(tts.LaunchTemplateData.UserData);
  for (const text of ['SERVICE_NAME=tts', 'SERVICE_PORT=8000', 'NANOVLLM_REPO_REF=main', 's3://artifacts/gpu/tts/abc-setup.sh', '--region \'us-east-1\'']) {
    expect(userData).toContain(text);
  }
  expect(userData).not.toMatch(/__[A-Z_]+__/);
  const asgs = Object.values(t.findResources('AWS::AutoScaling::AutoScalingGroup')).map(r => r.Properties);
  expect(asgs.map(a => [a.AutoScalingGroupName, a.MinSize, a.DesiredCapacity, a.MaxSize, a.VPCZoneIdentifier[0]])).toEqual([
    ['demo-ohio-tts-g7', '0', '1', '4', 'subnet-1'], ['demo-ohio-tts-g7e', '0', '0', '4', 'subnet-2'], ['demo-ohio-llm-p5', '0', '0', '2', 'subnet-3']]);
  for (const a of asgs) expect(a.NewInstancesProtectedFromScaleIn).toBe(true);
  // Registration is layer 4: no hooks, rules or router permissions here.
  t.resourceCountIs('AWS::AutoScaling::LifecycleHook', 0);
  t.resourceCountIs('AWS::Events::Rule', 0);
  t.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 0);
});

test('machine role reads only the GPU setup scripts', () => {
  const t = Template.fromStack(new GpuFleetStack(new App(), 'DemoFleet-ohio', props()));
  const statements = Object.values(t.findResources('AWS::IAM::Policy')).flatMap(p => p.Properties.PolicyDocument.Statement);
  expect(statements.map(s => s.Action)).toEqual(['s3:GetObject']);
  expect(JSON.stringify(statements[0].Resource)).toContain(':::artifacts/gpu/*');
});

test('bad sizes, missing subnets or a service without a host are refused', () => {
  const build = (over: Partial<GpuFleetProps>) => () => new GpuFleetStack(new App(), 'X', props(over));
  expect(build({ sizes: { ...props().sizes, 'demo-ohio-tts-g7': { min: 2, desired: 1, max: 4 } } })).toThrow(/0 <= min <= desired <= max/);
  expect(build({ subnetsByType: { 'g7.2xlarge': [], 'g7e.2xlarge': ['subnet-2'], 'p5.48xlarge': ['subnet-3'] } })).toThrow(/no layer 1 subnet/);
  expect(build({ services: [props().services[0]] })).toThrow(/no host for service llm/);
  expect(build({ groups: [] })).toThrow(/no fleet/);
});
