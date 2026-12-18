# Example: VoxCPM2 Text-to-Speech

Serves `openbmb/VoxCPM2` with [nanovllm-voxcpm](https://github.com/irshadc/nanovllm-voxcpm) on Amazon EC2 G7 (`g7.2xlarge`) and G7e (`g7e.2xlarge`) machines behind the multi-region router, and adds a TTS test panel to the router dashboard.

## What It Contains

| File | Purpose |
|---|---|
| `gpu-setup.sh` | First-boot setup script (`fleet.json` `services[].host.setupScript`). Clones nanovllm-voxcpm and runs its `aws-deployment/deploy.sh` with `HOST=0.0.0.0 PORT=$SERVICE_PORT` |
| `client/index.js` | Router test client: `POST /v1/tts`, `GET|PUT /v1/load`, `GET|POST /v1/voice`, `GET /v1/texts/random`, all through the generic proxy |
| `client/load.js`, `client/rate-load.js` | Closed-loop users, and N requests per second sent at once (burst) or spread over each second (paced), with p50/p95/p99 TTFB and RTF |
| `client/static/panel.js` | Dashboard panel: load controls, play one request in the browser with per-stage timings, per-second test results |
| `client/texts/sample-texts.txt` | Short sample sentences (at most 150 characters) |

## The Service

`fleet.json` entry:

```json
{
  "name": "tts-voxcpm", "port": 8000, "health": "/ready", "maxPerMachine": 128, "firstByteTargetMs": 300,
  "limits": { "g7.2xlarge": 25, "g7e.2xlarge": 40 },
  "host": {
    "setupScript": "examples/voxcpm-tts/gpu-setup.sh",
    "ami": { "owner": "amazon", "name": "Deep Learning Base OSS Nvidia Driver GPU AMI (Ubuntu 26.04) *", "architecture": "x86_64" },
    "rootVolumeGb": 150,
    "env": {
      "NANOVLLM_REPO_REF": "main",
      "NANOVLLM_SLOT_VAE": "1", "NANOVLLM_BATCH_VAE_CONTEXT": "1", "NANOVLLM_MAX_PREFILL_SEQS": "8",
      "NANOVLLM_MP3_BITRATE_KBPS": "64", "NANOVLLM_SERVERPOOL_INFERENCE_TIMESTEPS": "16"
    }
  }
}
```

`deploy.sh` already turns on finer batch buckets and DiT compile. `host.env` adds the rest of the measured
tuning (one tensor per layer for the streaming VAE state, batched prompt-context decode, prefill cap 8),
64 kbps MP3 and 16 inference steps. `gpu-setup.sh` loads these through a systemd drop-in, so they override
`deploy.sh`'s own env file. What each flag does and what it gained: [nanovllm-voxcpm aws-deployment/README.md](https://github.com/irshadc/nanovllm-voxcpm/blob/main/aws-deployment/README.md).

The limits are starting points. Find your own by raising a limit on the dashboard while a per-second test runs, and keep the highest value whose TTFB and RTF p99 stay within target.

The server's API (from nanovllm-voxcpm `deployment/`):

```bash
curl -N -X POST "https://<dashboard-domain>/v1/svc/tts-voxcpm/generate" \
  -H 'content-type: application/json' -H "authorization: Bearer $ID_TOKEN" \
  -d '{"target_text": "Hello from the router."}' -o hello.mp3
```

The response streams MP3 at 64 kbps (`NANOVLLM_MP3_BITRATE_KBPS`). `GET /ready` returns 200 once the engine is loaded.

To speak in a given voice, first encode a reference clip with `POST /v1/svc/tts-voxcpm/encode_latents`
(`{"wav_base64": "...", "wav_format": "wav"}`), then send its `prompt_latents_base64` and the clip's
transcript as `prompt_text` with every `/generate` request.

## Dashboard panel

| Area | What it shows |
|---|---|
| Voice | Text only (zero-shot) or a reference voice: upload a clip and its transcript, then Use this voice. The clip is encoded once on a GPU through the router; from then on Play one in browser and Start load both send it |
| Load | Closed loop (N users), Send (N requests at once every second) or Fill (N spread over every second), with a duration |
| Per-second test | Sent, completed, failed, completed per second, mean audio length and characters, pass or fail against TTFB p99 < 500 ms and RTF p99 < 1 |
| Benchmark table | p50 / p95 / p99 of TTFB, GPU TTFB, latency, RTF and continuation RTF |
| Router mid steps | p50 / p95 / p99 of every router step: queue, select, failover, connect, response headers, GPU first audio byte, first byte to the client, stream, total |
| Played in the browser | Per request: voice, machine, browser first byte, edge and network time, every router step, first playable, playback start, download done, playback end |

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

The tests plug this client into a real router in front of fake machines and check the request body in both
voice modes, the clip encoding, streaming, input validation, the load modes, the mid-step summary and that
the client imports no router code.
