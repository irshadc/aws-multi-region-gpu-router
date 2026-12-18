// Layer 3, any region (<Prefix>Fleet-<key>), optional: one Auto Scaling group per fleet instance type,
// in the layer 1 subnets that sit in zones offering the type. Each service gets its own launch template
// from its host profile (AMI, setup script, environment). Knows nothing about the router: layer 4
// registers the groups, the same way it registers ASGs this project did not create.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CfnOutput, Fn, Stack, StackProps } from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { CreatedGroup } from '../config/fleet-plan';
import { Names } from '../config/naming';

const ROOT_VOLUME = { iops: 6000, throughputMBps: 500 };  // model downloads and installs are disk-bound
const HEALTH_GRACE_SECONDS = 1800;                         // first boot installs, downloads and compiles

export interface AsgSizes {
  readonly min: number;
  readonly desired: number;
  readonly max: number;
}

// One service's machine, resolved by 3-deploy-fleet.sh.
export interface FleetServiceHost {
  readonly name: string;
  readonly port: number;
  readonly amiId: string;
  readonly setupKey: string;           // key of the setup script in the artifacts bucket (content-hashed)
  readonly rootVolumeGb: number;
  readonly env: Readonly<Record<string, string>>;
}

export interface GpuFleetProps extends StackProps {
  readonly names: Names;
  readonly regionKey: string;
  readonly groups: readonly CreatedGroup[];
  readonly services: readonly FleetServiceHost[];
  readonly artifactsBucket: string;
  readonly artifactsRegion: string;
  readonly securityGroupId: string;
  readonly subnetsByType: Readonly<Record<string, readonly string[]>>;
  readonly sizes: Readonly<Record<string, AsgSizes>>;  // by ASG name; the script passes the live sizes
}

export const envFileLines = (env: Readonly<Record<string, string>>): string =>
  Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n');

const alphanumeric = (text: string) => text.replace(/[^A-Za-z0-9]/g, '');

export class GpuFleetStack extends Stack {
  constructor(scope: Construct, id: string, props: GpuFleetProps) {
    super(scope, id, props);
    if (props.groups.length === 0) throw new Error(`${props.regionKey}: no fleet, nothing to deploy`);
    const role = new iam.Role(this, 'MachineRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [`arn:${this.partition}:s3:::${props.artifactsBucket}/${props.names.gpuArtifactsKey}/*`],
    }));
    const profile = new iam.CfnInstanceProfile(this, 'MachineProfile', { roles: [role.roleName] });
    const templates = new Map(props.services.map(svc => [svc.name, this.launchTemplate(props, svc, profile.attrArn)]));
    for (const group of props.groups) {
      const template = templates.get(group.service);
      if (!template) throw new Error(`${group.name}: no host for service ${group.service}`);
      this.addGroup(props, group, template);
    }
  }

  private launchTemplate(props: GpuFleetProps, svc: FleetServiceHost, profileArn: string): ec2.CfnLaunchTemplate {
    let userData = fs.readFileSync(path.join(__dirname, '..', '..', 'assets', 'gpu-boot.sh'), 'utf8');
    const placeholders = {
      __PREFIX__: props.names.prefix, __SERVICE__: svc.name, __SERVICE_PORT__: String(svc.port),
      __SETUP_URI__: `s3://${props.artifactsBucket}/${svc.setupKey}`, __ARTIFACTS_REGION__: props.artifactsRegion,
      __SERVICE_ENV__: envFileLines(svc.env),
    };
    for (const [key, value] of Object.entries(placeholders)) userData = userData.split(key).join(value);
    return new ec2.CfnLaunchTemplate(this, `LaunchTemplate${alphanumeric(svc.name)}`, {
      launchTemplateName: props.names.launchTemplate(props.regionKey, svc.name),
      launchTemplateData: {
        imageId: svc.amiId,
        iamInstanceProfile: { arn: profileArn },
        metadataOptions: { httpTokens: 'required', httpPutResponseHopLimit: 1 },
        networkInterfaces: [{ deviceIndex: 0, associatePublicIpAddress: false, groups: [props.securityGroupId] }],
        userData: Fn.base64(userData),
        blockDeviceMappings: [{
          deviceName: '/dev/sda1',
          ebs: { volumeSize: svc.rootVolumeGb, volumeType: 'gp3', iops: ROOT_VOLUME.iops,
            throughput: ROOT_VOLUME.throughputMBps, encrypted: true, deleteOnTermination: true },
        }],
      },
    });
  }

  // One group per type, so each is sized on its own and a shortage of one type never turns into silent
  // launches of another. No CPU scaling policy: CPU says nothing about GPU load. New instances are
  // protected from scale-in, which also stops zone rebalancing from terminating a serving machine.
  private addGroup(props: GpuFleetProps, group: CreatedGroup, template: ec2.CfnLaunchTemplate): void {
    const sizes = props.sizes[group.name];
    if (!sizes) throw new Error(`${group.name}: no sizes`);
    const { min, desired, max } = sizes;
    if (![min, desired, max].every(Number.isInteger) || !(min >= 0 && min <= desired && desired <= max)) {
      throw new Error(`${group.name}: sizes must be integers with 0 <= min <= desired <= max`);
    }
    const subnets = props.subnetsByType[group.instanceType] ?? [];
    if (subnets.length === 0) throw new Error(`${group.name}: no layer 1 subnet is in a zone that offers ${group.instanceType}`);
    const logicalId = `Asg${alphanumeric(group.name)}`;
    const asg = new autoscaling.CfnAutoScalingGroup(this, logicalId, {
      autoScalingGroupName: group.name,
      minSize: String(min), desiredCapacity: String(desired), maxSize: String(max),
      vpcZoneIdentifier: [...subnets],
      healthCheckType: 'EC2', healthCheckGracePeriod: HEALTH_GRACE_SECONDS,
      newInstancesProtectedFromScaleIn: true,
      mixedInstancesPolicy: {
        launchTemplate: {
          launchTemplateSpecification: { launchTemplateId: template.ref, version: template.attrLatestVersionNumber },
          overrides: [{ instanceType: group.instanceType }],
        },
        instancesDistribution: { onDemandBaseCapacity: 0, onDemandPercentageAboveBaseCapacity: 100 },
      },
      tags: [{ key: 'Name', value: group.name, propagateAtLaunch: true }],
    });
    new CfnOutput(this, `${logicalId}Name`, { value: asg.ref });
  }
}
