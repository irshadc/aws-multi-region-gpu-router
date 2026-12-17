// Size changes for a registered Auto Scaling group (the fleet checks registration first).
// Lowering desired below the instances the group has terminates machines, which may be hard to get back,
// so it needs confirmTerminate. Instances are protected from scale-in, so the ones to remove
// (not-in-service first, then the last listed) lose that protection before desired drops.
import * as config from '../config.js';

export class AsgChangeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function checkSizes({ min, desired, max }) {
  for (const [field, value] of Object.entries({ min, desired, max })) {
    if (!Number.isInteger(value) || value < 0 || value > config.MAX_ASG_SIZE) {
      throw new AsgChangeError(422, 'invalid_input', `${field}: integer from 0 to ${config.MAX_ASG_SIZE}`);
    }
  }
  if (!(min <= desired && desired <= max)) throw new AsgChangeError(422, 'invalid_input', 'need min <= desired <= max');
}

// asg: the fleet view of the group (region, name, service, instances). Mutates its sizes on success.
export async function resizeAsg(aws, asg, { min, desired, max, confirmTerminate = false }) {
  checkSizes({ min, desired, max });
  const removeCount = asg.instances.length - desired;
  if (removeCount > 0 && !confirmTerminate) {
    throw new AsgChangeError(409, 'would_terminate',
      `desired ${desired} is below the ${asg.instances.length} instance(s) in the group; that would terminate machines`);
  }
  if (removeCount > 0) {
    const ordered = [...asg.instances.filter(i => i.state !== 'InService'), ...asg.instances.filter(i => i.state === 'InService').reverse()];
    await aws(asg.region, 'autoscaling', 'set-instance-protection', '--auto-scaling-group-name', asg.name,
      '--instance-ids', ...ordered.slice(0, removeCount).map(i => i.id), '--no-protected-from-scale-in');
  }
  await aws(asg.region, 'autoscaling', 'update-auto-scaling-group', '--auto-scaling-group-name', asg.name,
    '--min-size', String(min), '--max-size', String(max), '--desired-capacity', String(desired));
  Object.assign(asg, { min, desired, max });
  return asg;
}
