import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ROUTER_ASG_ACTIONS, RouterLinkProps, RouterLinkStack } from '../lib/4-registration/router-link';
import { ASG_EVENT_DETAIL_TYPES } from '../lib/config/fleet-plan';
import { names } from '../lib/config/naming';

const account = '111111111111';
const props = (region: string, over: Partial<RouterLinkProps> = {}): RouterLinkProps => ({
  env: { account, region }, names: names('demo'), regionKey: 'ohio', routerRegion: 'us-east-1', routerRoleName: 'DemoRouter-RouterRole',
  asgNames: ['demo-ohio-tts-g7e', 'someone-elses-asg'], ...over,
});

test('every registered ASG gets the drain hook and router control on exactly that ASG', () => {
  const t = Template.fromStack(new RouterLinkStack(new App(), 'DemoLink-ohio', props('us-east-2')));
  t.resourceCountIs('AWS::AutoScaling::LifecycleHook', 2);
  t.hasResourceProperties('AWS::AutoScaling::LifecycleHook', {
    AutoScalingGroupName: 'someone-elses-asg', LifecycleHookName: 'router-drain',
    LifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING', HeartbeatTimeout: 300, DefaultResult: 'CONTINUE',
  });
  const control = Object.values(t.findResources('AWS::IAM::Policy')).find(p => p.Properties.PolicyName === 'demo-link-ohio');
  expect(control?.Properties.Roles).toEqual(['DemoRouter-RouterRole']);
  const statement = control?.Properties.PolicyDocument.Statement[0];
  expect(statement.Action).toEqual(ROUTER_ASG_ACTIONS);
  expect(JSON.stringify(statement.Resource)).toContain('autoScalingGroupName/demo-ohio-tts-g7e');
  expect(JSON.stringify(statement.Resource)).toContain('autoScalingGroupName/someone-elses-asg');
  expect(JSON.stringify(statement.Resource)).not.toContain('autoScalingGroupName/*');
  t.resourceCountIs('AWS::AutoScaling::AutoScalingGroup', 0);  // the ASGs themselves are not touched
});

test('outside the router region, the registered ASGs\' events are forwarded to the router region bus', () => {
  const t = Template.fromStack(new RouterLinkStack(new App(), 'DemoLink-ohio', props('us-east-2')));
  const rule = Object.values(t.findResources('AWS::Events::Rule'))[0].Properties;
  expect(rule.Name).toBe('demo-ohio-asg-events');
  expect(rule.EventPattern).toEqual({ source: ['aws.autoscaling'], 'detail-type': ASG_EVENT_DETAIL_TYPES,
    detail: { AutoScalingGroupName: ['demo-ohio-tts-g7e', 'someone-elses-asg'] } });
  expect(JSON.stringify(rule.Targets[0].Arn)).toContain(':events:us-east-1:');
  t.hasResourceProperties('AWS::IAM::Policy', { PolicyDocument: { Statement: [Match.objectLike({ Action: 'events:PutEvents' })] } });
});

test('in the router region there is no forwarding rule', () => {
  const t = Template.fromStack(new RouterLinkStack(new App(), 'DemoLink-virginia', props('us-east-1', { regionKey: 'virginia' })));
  t.resourceCountIs('AWS::Events::Rule', 0);
  t.resourceCountIs('AWS::AutoScaling::LifecycleHook', 2);
  expect(() => new RouterLinkStack(new App(), 'X', props('us-east-1', { asgNames: [] }))).toThrow(/no registered ASG/);
});
