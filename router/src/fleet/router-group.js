// The router's own Auto Scaling group: which routers are in service right now. Their count splits each
// machine's stream limit (MachinePool.setRouterCount) and their IDs decide when a scale-in drain is done
// on every router (DrainCoordinator). Re-read on every fleet scan; a failed read keeps the last value.
import { awsErrorText } from '../aws.js';

const IN_SERVICE = 'InService';

export class RouterGroup {
  // instanceId: this router (ROUTER_INSTANCE_ID). region: the router region.
  constructor({ aws, region, instanceId }) {
    Object.assign(this, { aws, region, instanceId });
    this.asgName = null;
    this.members = [instanceId];   // until the first read: this router alone
    this.error = null;
  }

  get count() { return this.members.length; }

  async refresh() {
    try {
      if (!this.asgName) {
        const own = await this.aws(this.region, 'autoscaling', 'describe-auto-scaling-instances', '--instance-ids', this.instanceId);
        this.asgName = own?.AutoScalingInstances?.[0]?.AutoScalingGroupName ?? null;
        if (!this.asgName) throw new Error(`${this.instanceId} is not in an Auto Scaling group`);
      }
      const result = await this.aws(this.region, 'autoscaling', 'describe-auto-scaling-groups', '--auto-scaling-group-names', this.asgName);
      const instances = result?.AutoScalingGroups?.[0]?.Instances ?? [];
      const inService = instances.filter(i => i.LifecycleState === IN_SERVICE).map(i => i.InstanceId);
      // This router counts itself while it serves, also while it is still starting or leaving.
      this.members = [...new Set([...inService, this.instanceId])].sort();
      this.error = null;
    } catch (error) {
      this.error = awsErrorText(error);
    }
  }

  snapshot() {
    return { instance_id: this.instanceId, asg: this.asgName, routers: this.members, error: this.error };
  }
}
