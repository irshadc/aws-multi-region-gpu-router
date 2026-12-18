# Deployment: Multi-Region GPU Router

## Prerequisites

### Tools

| Tool | Version | Install |
|---|---|---|
| Node.js | 24 or later for the CDK and tests (the routers install Node.js 26 themselves) | `brew install node` or [nodejs.org](https://nodejs.org) |
| AWS CLI | v2 | [Install the AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) |
| AWS CDK | pinned in `infra/package.json` (installed by `npm ci`) | `cd infra && npm ci` |
| Bash, curl, openssl, tar, flock | any recent | included on Linux; on macOS `brew install flock` |

### Access and Permissions

- One AWS account. The deploying identity needs permission to create VPCs, peering, EC2 Auto Scaling, Elastic Load Balancing, CloudFront, Cognito, EventBridge, S3 and IAM roles and policies in every Region in `fleet.json`.
- Opt-in Regions (for example `ap-southeast-5`) must be enabled first: `aws account enable-region --region-name <region>`.
- Quotas: each new VPC needs one VPC and one Elastic IP below the Region's quota. GPU instance families need On-Demand vCPU quota (for G7 and G7e: "Running On-Demand G and VT instances"). The network script checks the VPC and Elastic IP quotas before it deploys.

### AWS Resources

Nothing has to exist beforehand. Layer 1 creates the hub VPC and the artifacts bucket. To use an existing hub VPC or GPU VPC, set `network.mode` to `existing` in `fleet.json` (see below). To route to an ASG you already run, register it with layer 4.

## Environment Variables

### `.env`

None. Account-specific values (VPC IDs, subnet IDs, bucket name, generated tokens) are created by the scripts and saved in `infra/.state/deploy.env`, which is gitignored. A saved resource that disappears stops the next run instead of being silently recreated.

### `fleet.json` (committed defaults)

| Field | Example | Description |
|---|---|---|
| `project.name` | `gpu-router` | Prefix for every stack, ASG, rule and IAM policy name |
| `router.region` | `us-east-1` | Hub Region: routers, CloudFront origin, artifacts bucket |
| `router.instanceType` | `m8g.large` | Graviton (arm64) type; override with `ROUTER_INSTANCE_TYPE=...` |
| `router.port` | `8080` | Router listen port behind the ALB |
| `router.scaling` | `{ "min": 1, "max": 4, "cpuTargetPercent": 50 }` | Router ASG size and CPU target |
| `router.clients` | `["voxcpm-tts"]` | Examples whose `client/` is packaged with the router |
| `router.cognito` | `{ "userPoolId": "", "clientId": "" }` | Dashboard sign-in. Both blank: the router stack creates a user pool and client. Both set: the router uses that existing pool and client, which must allow `USER_PASSWORD_AUTH` and have no client secret (checked by `2-deploy-router.sh`). A pool the stack created is retained when you switch to an existing one; delete it with `aws cognito-idp delete-user-pool` |
| `hub.network` | `{ "mode": "new", "cidr": "10.60.0.0/16" }` | Or `existing` with `vpcId`, `routerSubnetIds`, `originSubnetIds` (2 zones) |
| `services[]` | `name`, `port`, `health`, `maxPerMachine`, `firstByteTargetMs`, `limits` | What the router routes to; `limits` per instance type |
| `services[].host` | `setupScript`, `ami`, `rootVolumeGb`, `env` | Only for services layer 3 builds machines for |
| `regions[]` | `{ "key": "ohio", "region": "us-east-2", "priority": 10, "network": { "mode": "new", "cidr": "10.62.0.0/16" } }` | Network `hub` (router Region only), `new` or `existing` with `vpcId`, `subnetIds` |
| `fleets[]` | `{ "service": "tts-voxcpm", "region": "ohio", "types": { "g7e.2xlarge": { "max": 2 } } }` | ASGs layer 3 creates |
| `registrations[]` | `{ "region": "ohio", "asg": "...", "service": "tts-voxcpm" }` | ASGs the router uses; written by `4-register-asg.sh` |

CIDRs must not overlap. `cd infra && npx jest test/fleet-config.test.ts` validates the file without AWS calls.

## Local Development

### Install

```bash
cd infra
npm ci
```

The router has no npm dependencies.

### Run

```bash
cd router && npm test && npm run test:examples
cd infra && npx tsc --noEmit && npx jest && scripts/synth-check.sh
```

`synth-check.sh` synthesizes every stage for every Region in `fleet.json` with fake IDs.

### Verify

All suites pass and `synth-check.sh` ends with `all stages synthesized`.

## Data Setup

No data seeding. `2-deploy-router.sh` writes `config/regions.json` and `config/pools.json` and seeds `config/services.json` from `fleet.json` once. After that, stream limits are edited on the dashboard, and `4-register-asg.sh` adds services that `services.json` does not have yet.

## Deploy to AWS

Run the layers in order from `infra/`. Every script is safe to re-run.

| Step | Command | What it does |
|---|---|---|
| 1 | `scripts/1-deploy-network.sh all` | Hub VPC and artifacts bucket, then a GPU network per Region, peering and hub routes. Use `hub` or a Region key to deploy one |
| 2 | `scripts/2-deploy-router.sh` | Packages `router/` with its clients, pins Node.js and the arm64 AMI, writes the config documents, deploys the router stack. Prints the dashboard URL |
| 3 | `scripts/3-deploy-fleet.sh <region> \| all` | Optional. Uploads each service's setup script, pins its AMI, creates one ASG per instance type at 0/0/max. Prints the register command for each ASG |
| 4 | `scripts/4-register-asg.sh <region> <asg> <service>` | Registers any ASG: drain hook, router permission, event forwarding, then `config/pools.json`. The router picks it up within 15 s |

`scripts/deploy-all.sh` runs steps 1 to 3 and re-applies every registration in `fleet.json`.

| Option | Effect |
|---|---|
| `DRY_RUN=1` | Each stack gets a change set that is listed (action, resource, replacement, and which property would force a replacement) and deleted, not executed. Run it before updating a live deployment |
| `FLEET_FILE=<path>` | Use another fleet file, for example one per deployment, instead of `infra/fleet.json` |

Create a dashboard user (a pool the stack creates allows admin-created users only). The script prints the pool and its Region (`UserPoolId` and `UserPoolRegion` outputs):

```bash
aws cognito-idp admin-create-user --region <UserPoolRegion output> --user-pool-id <UserPoolId output> --username <name> --user-attributes Name=email,Value=<email>
```

Sign in on the dashboard with the temporary password from the invitation email; the page asks for a new password.

### Register an ASG you already run

```bash
scripts/4-register-asg.sh ohio my-existing-asg my-service
```

The ASG must be in a Region listed in `fleet.json`, and its instances must accept the service port from the hub CIDR: either in a VPC that layer 1 manages, or in an `existing` VPC whose security groups you open to the hub CIDR. Nothing about the ASG itself (sizes, launch template, scaling policies) is changed.

### Remove an ASG from the router

```bash
scripts/4-unregister-asg.sh ohio my-existing-asg
```

The router stops sending it new requests within 15 s; the drain hook and router permission are removed.

## Monitoring and Verification

| Check | How |
|---|---|
| Router health | `curl https://<dashboard-domain>/healthz` returns `{"data":{"status":"ok"},"error":null}` |
| Any healthy machine | `curl https://<dashboard-domain>/readyz` returns 200 once at least one machine passed its probe |
| Fleet view | Dashboard Fleet panel, or `GET /v1/fleet` signed in: registered ASGs, machines, router group, drains |
| Router logs | JSON lines in the systemd journal: `journalctl -u <prefix>-router` through Session Manager |
| Router bootstrap | `/var/log/<prefix>-router-bootstrap.log` on a router |
| Machine bootstrap | `/var/log/<prefix>-boot.log` on a GPU machine, plus the service's own logs |

Expected first run: the dashboard shows each registered ASG at its sizes. After you raise desired to 1, a machine appears within seconds as `probing`, then turns `healthy` once its setup script finishes and the health path returns 2xx.
