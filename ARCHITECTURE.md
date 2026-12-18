# Multi-Region GPU Router Architecture

## System Overview

![Request path](docs/architecture-2.png)

```
                         ┌────────────────────────── Router Region (hub VPC) ──────────────────────────┐
 Client ── HTTPS ──▶ CloudFront ──VPC origin──▶ internal ALB ──▶ Router ASG (1..N Graviton, Node.js)    │
                         │                                          │      ▲  reads config/*.json      │
                         │                                          │      │  every 15 s               │
                         │                       S3 artifacts bucket ──────┘  (router source,           │
                         │                                          │          GPU setup scripts)      │
                         │      EventBridge default bus ◀── ASG events (local + forwarded)            │
                         │          └── rule: any ASG event ──▶ API destination ──▶ /v1/fleet/events  │
                         └──────────────────────────────────────────┼──────────────────────────────────┘
                                         same VPC / VPC peering     │   private IP : service port
                    ┌───────────────────────────────┬───────────────┴──────────────────┐
              GPU ASG in hub VPC            GPU Region B: GPU VPC              GPU Region C: your VPC
                                          ASGs + EventBridge forward rule    your ASG + forward rule
```

No load balancer or CloudFront sits in front of any GPU. Each GPU security group opens the service ports to the hub CIDR only.

## Three-Tier Architecture

| Tier | Layer | Components | Purpose |
|------|-------|------------|---------|
| 1 | Interface | CloudFront, internal ALB, Cognito, EventBridge API destination | One HTTPS entry for clients, the dashboard and ASG events |
| 2 | Compute | Router ASG (Node.js on Graviton), GPU ASGs (any model server) | Routing, admission, discovery, drain; model inference |
| 3 | Data | S3 artifacts bucket (config, drain markers, sources), in-memory router state | Shared config for every router; per-router slot counts |

## Deploy Layers

![Deploy layers](docs/architecture-1.png)

| # | Layer | Stacks | Code | Script | Deployed |
|---|-------|--------|------|--------|----------|
| 1 | Network | `<Prefix>Hub`, `<Prefix>Net-<region>`, `<Prefix>HubPeerRoutes` | `infra/lib/1-network/` | `scripts/1-deploy-network.sh` | Once, then per new Region |
| 2 | Router | `<Prefix>Router` | `infra/lib/2-router/` | `scripts/2-deploy-router.sh` | Once |
| 3 | Fleet (optional) | `<Prefix>Fleet-<region>` | `infra/lib/3-fleet/` | `scripts/3-deploy-fleet.sh` | Per Region with a fleet |
| 4 | Registration | `<Prefix>RouterLink-<region>` + `config/pools.json` | `infra/lib/4-registration/` | `scripts/4-register-asg.sh` | Per ASG |

`<Prefix>` is `fleet.json` `project.name` in PascalCase (`gpu-router` gives `GpuRouterHub`). Each layer reads only the stack outputs of the layers before it, passed as CDK context by its script. Stacks use the legacy synthesizer, so no CDK bootstrap is needed.

## Components

| Name | File | Runtime | Purpose | Trigger |
|------|------|---------|---------|---------|
| Router entry point | `router/src/main.js` | Node.js 26 (arm64) | Loads config, clients, starts the server | systemd at boot |
| Proxy | `router/src/core/proxy.js` | Node.js | Pass-through request to a machine, failover before the first byte | `/v1/svc/<service>/*` |
| Machine pool | `router/src/core/pool.js` | Node.js | Slots, queueing, adaptive caps, share of limits per router | Every request, every 10 s |
| Health probe | `router/src/core/probe.js` | Node.js | `GET <ip>:<port><health>` every 2 s | Timer |
| Fleet | `router/src/fleet/fleet.js` | Node.js | Reads config, router group, scans registered ASGs | Every 15 s, on events |
| Discovery | `router/src/fleet/discovery.js` | Node.js | `describe-auto-scaling-groups` and `describe-instances` | Fleet scan |
| Router group | `router/src/fleet/router-group.js` | Node.js | In-service routers of the router's own ASG | Fleet scan |
| Drain coordinator | `router/src/fleet/lifecycle.js` | Node.js | Drain, S3 markers, `complete-lifecycle-action` | Event or scan, then every 1 s |
| Config store | `router/src/registry/config-store.js` | Node.js | S3 reads and If-Match writes of `config/*.json` | Fleet scan, limit edits |
| Event handler | `router/src/http/fleet-events.js` | Node.js | EventBridge deliveries with the event key | `POST /v1/fleet/events` |
| Dashboard | `router/static/` | Browser | Traffic and Machines on both tabs; Router and performance (limits, ASGs, charts, regions, feed) and Benchmark (client panels) | Signed-in users |
| VoxCPM2 client | `examples/voxcpm-tts/client/` | Node.js + browser | TTS test routes, send and fill load (fill uses the pool's `freeSlots` and `onSlotFree`), samples and dashboard panel | Copied into `router/src/clients/` at deploy |
| GPU launcher | `infra/assets/gpu-boot.sh` | Bash (user data) | Writes the service env, runs the service setup script | First boot |
| VoxCPM2 setup | `examples/voxcpm-tts/gpu-setup.sh` | Bash | Clones nanovllm-voxcpm and runs its `aws-deployment/deploy.sh` | First boot |

## Project Structure

```
aws-multi-region-gpu-router/
├── infra/                    CDK app and the layer scripts
│   ├── fleet.json            project, router, hub, services, regions, fleets, registrations
│   ├── bin/app.ts            one stack per synth, chosen by -c stage=
│   ├── lib/config/           fleet.json validation, derived plan, resource names
│   ├── lib/1-network/        hub VPC + artifacts bucket, GPU VPCs + peering, hub routes
│   ├── lib/2-router/         router ASG, ALB, CloudFront, Cognito, event rule and API destination
│   ├── lib/3-fleet/          launch template per service, ASG per instance type
│   ├── lib/4-registration/   drain hooks, router ASG permissions, event forwarding
│   ├── assets/               router and GPU first-boot scripts
│   ├── scripts/              1-..4- layer scripts, deploy-all, synth-check, fleet CLI
│   └── test/                 jest tests per layer and for fleet.json
├── router/                   the router (Node.js, no npm dependencies)
│   ├── src/                  core, fleet, http, registry; clients/ filled at deploy
│   ├── static/               dashboard (uPlot vendored)
│   └── test/                 node:test suites with fake AWS and fake machines
├── examples/voxcpm-tts/      VoxCPM2 TTS: GPU setup script, dashboard client and request samples
├── examples/llm-chat/        Docs-only LLM chat service (vLLM): service entry, setup script, sample
└── docs/                     architecture.drawio and its PNG pages
```

## Event Flow

![Fleet discovery and drain](docs/architecture-3.png)

```mermaid
sequenceDiagram
  participant ASG as Registered ASG (any Region)
  participant EB as EventBridge (GPU Region -> router Region)
  participant R as Any router
  participant S3 as S3 config + drain markers
  participant All as Every router (15 s scan)
  ASG->>EB: launch / terminate / lifecycle action
  EB->>R: POST /v1/fleet/events (x-router-event-key)
  R->>R: unregistered ASG: 202, ignored
  R->>R: rescan that Region now
  All->>S3: read config/pools.json
  All->>ASG: describe groups and instances
  All->>All: probe new machines; Terminating:Wait -> drain
  All->>S3: write state/drain/<machine>/<router> after own streams end
  R->>S3: list markers
  R->>ASG: complete-lifecycle-action CONTINUE (all routers marked)
```

## Data Flow

| Key in the artifacts bucket | Written by | Read by | Content |
|---|---|---|---|
| `config/regions.json` | `2-deploy-router.sh`, `4-register-asg.sh` | Every router, each scan | Regions and priorities |
| `config/pools.json` | `2-deploy-router.sh`, `4-register-asg.sh` | Every router, each scan | Registered ASGs: Region, name, service |
| `config/services.json` | Seeded once by `2-deploy-router.sh`; then routers (dashboard edits, If-Match ETag) | Every router, each scan | Port, health path, limits per instance type, first-byte target |
| `state/drain/<machine>/<router>` | Each router after draining | The routers | Empty marker objects |
| `router/<hash>-router-source.tar.gz` | `2-deploy-router.sh` | Router first boot | Router code with its clients |
| `gpu/<service>/<hash>-setup.sh` | `3-deploy-fleet.sh` | Machine first boot | The service's setup script |

## IAM

| Role | Stack | Allows |
|---|---|---|
| Router role | `<Prefix>Router` | `s3:GetObject` on `config/*`, `router/*`, `state/drain/*`; `s3:PutObject` on `config/services.json`, `state/drain/*`; `s3:ListBucket` on `state/drain/`; read-only ASG, EC2 and peering describes; SSM Session Manager |
| Router ASG control (per Region) | `<Prefix>RouterLink-<region>` | `CompleteLifecycleAction`, `SetInstanceProtection`, `UpdateAutoScalingGroup` on exactly the registered ASGs, attached to the router role |
| Events role | `<Prefix>Router` | `events:InvokeApiDestination` on the router's API destination |
| Forward role | `<Prefix>RouterLink-<region>` | `events:PutEvents` on the router Region default bus |
| Machine role | `<Prefix>Fleet-<region>` | `s3:GetObject` on `gpu/*`; SSM Session Manager |

## Behavioral Notes

- Admission: a machine takes at most `floor(limit / routers)` streams from each router (at least 1). With a first-byte target, each router lowers its own cap by 10% when upstream TTFB p95 passes the target and raises it by one stream when under.
- Selection: lowest Region priority first, then free slots, skipping a machine whose recent TTFB p95 is over target while another has room. A request waits up to 10 s for a slot, then gets 503 with `Retry-After`.
- Failover: a connect error, or a 5xx while the request body can still be replayed, moves the request to one more machine. Once a client's streamed body has been sent upstream, the error goes back to the client (502).
- Health: a new machine gets traffic after its first 2xx probe; two failed probes take it out.
- Drain: hook heartbeat 300 s with `CONTINUE`; a router stops waiting for its own streams after 240 s, so a stuck stream never blocks scale-in.
- Config writes: a dashboard limit edit fails (and memory is unchanged) when another router changed `services.json` since the last read; the next scan picks up the change.
- Events are hints: every event leads to a rescan, never to a state change by itself, so duplicate or late deliveries are harmless.
- Router scale-out: the router ASG tracks average CPU; a launch template change rolls one router at a time.
