# Example: LLM chat (text in, text out)

A docs-only example showing that the router is not tied to one model type. It serves an OpenAI-compatible chat model with [vLLM](https://github.com/vllm-project/vllm) behind the same router. The router proxies the request, picks a machine by free slots, measures first byte and probes `/health`; it needs no code change for this service.

This example is not deployed or tested in this repository. It has no dashboard panel, so the Benchmark tab does not drive it; add a `client/` folder like [../voxcpm-tts/client](../voxcpm-tts/client) for that.

## What It Contains

| File | Purpose |
|---|---|
| `service.json` | Entry for `fleet.json` `services[]` |
| `gpu-setup.sh` | First-boot setup: installs the pinned vLLM and runs `vllm serve $LLM_MODEL` as a systemd service on `SERVICE_PORT` |
| `samples/text-to-text.json` | A streamed chat completion request |

## How to Use

1. Add `service.json` to `infra/fleet.json` `services[]`, and a fleet with a `g7e.2xlarge` group for the service in a Region.
2. Deploy and register it: `scripts/3-deploy-fleet.sh <region>`, then `scripts/4-register-asg.sh <region> <asg> llm-chat`.
3. Set the group's desired size to 1 on the dashboard and wait for the machine to turn healthy.
4. Send the sample through the generic proxy:

```bash
curl -N -X POST "https://<dashboard-domain>/v1/svc/llm-chat/v1/chat/completions" \
  -H 'content-type: application/json' -H "authorization: Bearer $ID_TOKEN" \
  -d '{"model":"Qwen/Qwen3-8B","stream":true,"max_tokens":200,"messages":[{"role":"user","content":"Summarise VPC peering in two sentences."}]}'
```

The reply streams `text/event-stream` chunks. The router's first byte is the first chunk, so the dashboard's First byte columns show time to first token.

The limit of 32 streams per `g7e.2xlarge` is a starting point. Raise it on the dashboard while load runs and keep the highest value whose first byte stays within `firstByteTargetMs`.
