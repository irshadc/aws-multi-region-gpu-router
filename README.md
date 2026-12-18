# Multi-Region GPU Router on AWS

A model-agnostic proxy router that spreads requests for any HTTP model server across GPU Auto Scaling groups in many AWS Regions.
Routers run on Graviton in one hub Region and reach every GPU machine on its private IP over VPC peering.
The included example serves VoxCPM2 text-to-speech with [nanovllm-voxcpm](https://github.com/irshadc/nanovllm-voxcpm).

## What It Does

- Routes `/v1/svc/<service>/<path>` to a healthy machine of that service, passing the body, headers and streamed response through unchanged.
- Finds machines in registered Auto Scaling groups from ASG events within seconds, with a 15 s scan as backup.
- Probes each machine's own health path on its private IP before it gets traffic.
- Enforces a stream limit per service and instance type, and lowers it per machine when first-byte latency passes a target.
- Drains a machine on every router before scale-in, so a stream is never cut.
- Scales the router itself: 1 to N routers share every limit, with no shared database.

## Features

| Feature | Description |
|---|---|
| Generic proxy | Any HTTP model server: TTS, LLM, ASR, embeddings. A service is a name, port, health path and limits |
| Four deploy layers | 1 network, 2 router, 3 fleet (optional), 4 registration, each its own script and CDK stacks |
| New or existing | Hub VPC, GPU VPCs and ASGs can each be created by the project or brought in as they are |
| Register any ASG | `4-register-asg.sh <region> <asg> <service>` adds an ASG of any name; the router is not redeployed |
| Scalable router | Router ASG of Graviton instances with CPU target tracking; config read from S3 on every scan |
| No GPU-side load balancers | GPU Regions hold only a VPC, peering and ASGs; no ALB, NLB or CloudFront |
| Priority routing | Regions have priorities; the router prefers the lowest that has a free, healthy, fast machine |
| Safe scale-in | Lifecycle hook per registered ASG; the hook completes once every router has drained the machine |
| Dashboard | Cognito sign-in, live machine tiles, stream limits, ASG sizes, latency charts, request feed |
| Test clients | Pluggable dashboard panels per example; the VoxCPM2 panel runs closed-loop and per-second load tests |

## How It Works

Clients call one HTTPS endpoint: Amazon CloudFront, which reaches an internal Application Load Balancer through a VPC origin. The ALB forwards to the router Auto Scaling group. A router picks a machine of the requested service by Region priority, free slots and recent first-byte latency, then streams the request to the machine's private IP, inside the hub VPC or over VPC peering.

Routers know which ASGs to use from `config/pools.json` in the project's S3 bucket. ASG launch, terminate and lifecycle events reach the routers through Amazon EventBridge within seconds. Every router also rescans all registered ASGs every 15 seconds, so a missed event only delays discovery.

Before an instance terminates, its ASG holds it in `Terminating:Wait`. Each router stops sending it new streams, waits for its own streams to finish and writes a marker to S3. When every in-service router has written one, a router completes the lifecycle hook. See [ARCHITECTURE.md](ARCHITECTURE.md).

## How to Use

Call a service through the router with a Cognito ID token from the router's user pool (created by the stack, or your own pool set in `router.cognito`) (the dashboard uses a session cookie instead):

```bash
curl -N -X POST "https://<dashboard-domain>/v1/svc/tts-voxcpm/generate" \
  -H 'content-type: application/json' -H "authorization: Bearer $ID_TOKEN" \
  -d '{"target_text": "Hello from the router."}' -o hello.mp3
```

The response is the model server's own response. Router timings come back as `x-router-*` headers:

```text
HTTP/2 200
content-type: audio/mpeg
x-router-machine: us-east-2/i-0123456789abcdef0
x-router-queue-ms: 0
```

Add a model:

1. Add a service to `infra/fleet.json` (`name`, `port`, `health`, `limits`, and a `host` profile if layer 3 should build its machines).
2. Run layer 3 for a Region, or bring an ASG you already run.
3. Register the ASG: `infra/scripts/4-register-asg.sh ohio my-llm-asg my-llm`. It shows on the dashboard within 15 seconds.

Change a limit: edit it on the dashboard. The router writes `config/services.json` and every router applies it on its next scan.

## Quick Start

Full setup is in [DEPLOYMENT.md](DEPLOYMENT.md).

```bash
cd infra && npm ci
scripts/1-deploy-network.sh all
scripts/2-deploy-router.sh
scripts/3-deploy-fleet.sh ohio
scripts/4-register-asg.sh ohio gpu-router-ohio-tts-voxcpm-g7e tts-voxcpm
```

Then open the dashboard URL the router script prints, set the ASG's desired size to 1, and watch the machine go from `probing` to `healthy`.

## Test

```bash
cd router && npm test                     # router: proxy, pool, discovery, events, drain, config store
cd router && npm run test:examples        # example clients against a real router and fake machines
cd infra && npx tsc --noEmit && npx jest  # CDK stacks and fleet.json validation
cd infra && scripts/synth-check.sh        # synthesizes every stage offline, no AWS calls
```

After deploying: `curl https://<dashboard-domain>/healthz` returns `{"data":{"status":"ok"},"error":null}`, and `GET /v1/fleet` (signed in) lists every registered ASG and its machines.

## Documentation

| Document | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Components, layers, request and event flows, config documents, drain |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Prerequisites, `fleet.json`, each layer script, monitoring |
| [examples/voxcpm-tts/README.md](examples/voxcpm-tts/README.md) | The VoxCPM2 TTS example: GPU setup, API, dashboard panel |
| [examples/voxcpm-tts/client/samples/README.md](examples/voxcpm-tts/client/samples/README.md) | VoxCPM2 request samples: text → audio and text + audio → audio, with curl |
| [examples/llm-chat/README.md](examples/llm-chat/README.md) | Docs-only LLM example (text → text) behind the same router |
| [docs/architecture.drawio](docs/architecture.drawio) | Diagrams: deploy layers, request path, fleet discovery and drain |

## License

This library is licensed under the MIT-0 License. See [LICENSE](LICENSE).

## About Author

Developed and maintained by Irshad Chohan.
