#!/bin/bash
# GPU setup for service llm-chat (fleet.json services[].host.setupScript), run once at first boot by the
# generic launcher (infra/assets/gpu-boot.sh) with the service environment loaded.
# Serves LLM_MODEL with vLLM's OpenAI-compatible server: POST /v1/chat/completions, ready on GET /health.
# Docs-only example: not deployed or tested in this repository.
# Inputs: SERVICE_PORT (from fleet.json services[].port), SERVICE_ENV_FILE (written by the launcher),
# LLM_MODEL, VLLM_VERSION and VLLM_MAX_NUM_SEQS from fleet.json host.env.
set -euo pipefail
PORT="${SERVICE_PORT:?SERVICE_PORT is set by the launcher}"
ENV_FILE="${SERVICE_ENV_FILE:?SERVICE_ENV_FILE is set by the launcher}"
MODEL="${LLM_MODEL:?set LLM_MODEL in fleet.json services[].host.env}"
MAX_SEQS="${VLLM_MAX_NUM_SEQS:?set VLLM_MAX_NUM_SEQS in fleet.json services[].host.env}"
VLLM_VERSION="${VLLM_VERSION:?set VLLM_VERSION in fleet.json services[].host.env}"
VENV=/opt/vllm

command -v uv > /dev/null || curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh
[[ -x "$VENV/bin/vllm" ]] || { uv venv --python 3.13 "$VENV"; uv pip install --python "$VENV/bin/python" "vllm==$VLLM_VERSION"; }

cat > /etc/systemd/system/llm-chat.service <<UNIT
[Unit]
Description=vLLM OpenAI-compatible server ($MODEL)
After=network-online.target

[Service]
EnvironmentFile=$ENV_FILE
ExecStart=$VENV/bin/vllm serve $MODEL --host 0.0.0.0 --port $PORT --max-num-seqs $MAX_SEQS
Restart=always

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now llm-chat.service
