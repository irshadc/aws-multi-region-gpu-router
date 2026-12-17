# Example: VoxCPM2 Text-to-Speech

Serves `openbmb/VoxCPM2` with [nanovllm-voxcpm](https://github.com/irshadc/nanovllm-voxcpm) on Amazon EC2 G7 (`g7.2xlarge`) and G7e (`g7e.2xlarge`) machines behind the multi-region router, and adds a TTS test panel to the router dashboard.

## What It Contains

| File | Purpose |
|---|---|
| `gpu-setup.sh` | First-boot setup script (`fleet.json` `services[].host.setupScript`). Clones nanovllm-voxcpm and runs its `aws-deployment/deploy.sh` with `HOST=0.0.0.0 PORT=$SERVICE_PORT` |
| `client/index.js` | Router test client: `POST /v1/tts`, `GET|PUT /v1/load`, `GET /v1/texts/random`, all through the generic proxy |
| `client/load.js`, `client/rate-load.js` | Closed-loop users, and N requests per second sent at once (burst) or spread over each second (paced), with p50/p95/p99 TTFB and RTF |
| `client/static/panel.js` | Dashboard panel: load controls, play one request in the browser with per-stage timings, per-second test results |
| `client/texts/sample-texts.txt` | Short sample sentences (at most 150 characters) |

## The Service

`fleet.json` entry:

```json
{
  "name": "voxcpm-tts", "port": 8000, "health": "/ready", "maxPerMachine": 128, "firstByteTargetMs": 300,
  "limits": { "g7.2xlarge": 25, "g7e.2xlarge": 40 },
  "host": {
    "setupScript": "examples/voxcpm-tts/gpu-setup.sh",
    "ami": { "owner": "amazon", "name": "Deep Learning Base OSS Nvidia Driver GPU AMI (Ubuntu 26.04) *", "architecture": "x86_64" },
    "rootVolumeGb": 150,
    "env": { "NANOVLLM_REPO_REF": "main" }
  }
}
```

The limits are starting points. Find your own by raising a limit on the dashboard while a per-second test runs, and keep the highest value whose TTFB and RTF p99 stay within target.

The server's API (from nanovllm-voxcpm `deployment/`):

```bash
curl -N -X POST "https://<dashboard-domain>/v1/svc/voxcpm-tts/generate" \
  -H 'content-type: application/json' -H "authorization: Bearer $ID_TOKEN" \
  -d '{"target_text": "Hello from the router."}' -o hello.mp3
```

The response streams MP3 (192 kbps, the server default). `GET /ready` returns 200 once the engine is loaded.

## How to Use

1. Keep `voxcpm-tts` in `fleet.json` `router.clients` so the panel is packaged with the router (`scripts/2-deploy-router.sh`).
2. Add a fleet for a Region and run `scripts/3-deploy-fleet.sh <region>`, then register the printed ASG name with `scripts/4-register-asg.sh`.
3. Set the ASG's desired size to 1 on the dashboard. First boot installs the stack and downloads the model; it takes several minutes, during which the machine shows as `probing`.
4. On the dashboard panel, choose a load mode and N, then Start.

`deploy.sh` runs a short warmup after `/ready` turns 200. The router probes `/ready` itself, so it may send traffic during that warmup.

## Test

```bash
cd router && npm run test:examples
```

The tests plug this client into a real router in front of fake machines and check the request body, streaming, input validation, the load modes and that the client imports no router code.
