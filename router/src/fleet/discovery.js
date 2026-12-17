// Finds the router's machines: the registered Auto Scaling groups of a region (pools.json), their
// instances, and whether the router reaches each one by private IP (same VPC, or an active VPC peering
// with the router VPC). Port and health path come from the pool's service config. Read-only describe
// calls through the AWS CLI.
import * as config from '../config.js';

const peerKey = (region, vpcId) => `${region}/${vpcId}`;
const LIVE_EC2_STATES = new Set(['pending', 'running']);

// Active peerings of the router VPC: `${region}/${vpcId}` of the other side -> peering id.
export async function readPeerings(aws, routerRegion, vpcId) {
  const result = await aws(routerRegion, 'ec2', 'describe-vpc-peering-connections',
    '--filters', 'Name=status-code,Values=active');
  const peered = new Map();
  for (const p of result?.VpcPeeringConnections ?? []) {
    const sides = [p.RequesterVpcInfo, p.AccepterVpcInfo];
    if (!sides.some(s => s?.VpcId === vpcId)) continue;
    const other = sides.find(s => s?.VpcId !== vpcId);
    if (other) peered.set(peerKey(other.Region, other.VpcId), p.VpcPeeringConnectionId);
  }
  return peered;
}

// A registered ASG without describe data yet: state 'not found' or 'scan error', no sizes or instances.
export function emptyAsgView(pool, serviceConfig, state) {
  return {
    name: pool.asg, region: pool.region, service: pool.service, port: serviceConfig?.port ?? null,
    health: serviceConfig?.health ?? null, state, min: null, desired: null, max: null, instance_types: [], instances: [],
  };
}

function asgView(pool, serviceConfig, group) {
  if (!group) return emptyAsgView(pool, serviceConfig, config.ASG_STATE.notFound);
  const overrides = group.MixedInstancesPolicy?.LaunchTemplate?.Overrides?.map(o => o.InstanceType) ?? [];
  const instances = (group.Instances ?? []).map(i => ({
    id: i.InstanceId, type: i.InstanceType, state: i.LifecycleState, health: i.HealthStatus,
  }));
  return {
    ...emptyAsgView(pool, serviceConfig, config.ASG_STATE.ok), min: group.MinSize, desired: group.DesiredCapacity,
    max: group.MaxSize, instance_types: [...new Set([...overrides, ...instances.map(i => i.type)])].filter(Boolean),
    instances,
  };
}

// Only the registered names, at most ASG_NAMES_PER_CALL per call. A name that does not exist is simply absent.
async function describeGroups(aws, region, names) {
  const groups = new Map();
  for (let start = 0; start < names.length; start += config.ASG_NAMES_PER_CALL) {
    const chunk = names.slice(start, start + config.ASG_NAMES_PER_CALL);
    const result = await aws(region, 'autoscaling', 'describe-auto-scaling-groups', '--auto-scaling-group-names', ...chunk);
    for (const group of result?.AutoScalingGroups ?? []) groups.set(group.AutoScalingGroupName, group);
  }
  return groups;
}

async function describeInstances(aws, region, ids) {
  if (!ids.length) return new Map();
  // A filter, not --instance-ids: an id that is already gone must not fail the whole call.
  const result = await aws(region, 'ec2', 'describe-instances', '--filters', `Name=instance-id,Values=${ids.join(',')}`);
  const found = (result?.Reservations ?? []).flatMap(r => r.Instances ?? []);
  return new Map(found.map(i => [i.InstanceId, i]));
}

function reachability(instance, region, network) {
  if (region === network.routerRegion && instance.VpcId === network.vpcId) return { transport: 'local-vpc', peeringId: null };
  const peeringId = network.peered.get(peerKey(region, instance.VpcId));
  if (peeringId) return { transport: 'vpc-peering', peeringId };
  return { transport: null, peeringId: null };
}

function machineSpec(asg, member, instance, region, network) {
  const { transport, peeringId } = reachability(instance, region, network);
  return {
    id: `${region}/${instance.InstanceId}`, service: asg.service, region, priority: network.priority,
    instanceId: instance.InstanceId, instanceType: instance.InstanceType, asg: asg.name,
    az: instance.Placement?.AvailabilityZone ?? null, ip: instance.PrivateIpAddress, vpcId: instance.VpcId,
    port: asg.port, health: asg.health, transport, peeringId, reachable: transport != null,
    lifecycle: member.state, ec2State: instance.State?.Name ?? null,
  };
}

// network: { routerRegion, vpcId, peered, priority }. pools: this region's registered ASGs.
// services: { service(name) } (a ServicesStore). Returns one view per registered ASG and its machines.
export async function scanRegion(aws, region, network, pools, services) {
  const groups = await describeGroups(aws, region, pools.map(p => p.asg));
  const asgs = pools.map(pool => asgView(pool, services.service(pool.service), groups.get(pool.asg)));
  const instances = await describeInstances(aws, region, asgs.flatMap(a => a.instances.map(i => i.id)));
  const machines = [];
  // An ASG whose service left the services config (pools keep their last good value) has no port to probe.
  for (const asg of asgs.filter(a => a.port != null)) {
    for (const member of asg.instances) {
      const instance = instances.get(member.id);
      if (!instance?.PrivateIpAddress || !LIVE_EC2_STATES.has(instance.State?.Name)) continue;
      machines.push(machineSpec(asg, member, instance, region, network));
    }
  }
  return { asgs, machines };
}
