#!/bin/bash
# GPU setup for service voxcpm-tts (fleet.json services[].host.setupScript), run once at first boot by the
# generic launcher (infra/assets/gpu-boot.sh) with the service environment loaded.
# Serves openbmb/VoxCPM2 with github.com/irshadc/nanovllm-voxcpm, using that repository's own one-script
# AWS deployment (aws-deployment/deploy.sh): Python 3.14, PyTorch 2.15 (CUDA 13.2), flash-attn 2.8.3, the
# deployment FastAPI server with MP3 streaming on POST /generate, ready on GET /ready.
# Inputs: SERVICE_PORT (from fleet.json services[].port), SERVICE_ENV_FILE (written by the launcher),
# NANOVLLM_REPO_REF (branch or tag) and any engine or server settings, all from fleet.json host.env.
set -euo pipefail
REPO_URL=https://github.com/irshadc/nanovllm-voxcpm.git
REF="${NANOVLLM_REPO_REF:?set NANOVLLM_REPO_REF in fleet.json services[].host.env}"
PORT="${SERVICE_PORT:?SERVICE_PORT is set by the launcher}"
ENV_FILE="${SERVICE_ENV_FILE:?SERVICE_ENV_FILE is set by the launcher}"
SRC=/opt/nanovllm-voxcpm-src
SERVICE=voxcpm   # the systemd unit deploy.sh installs

# host.env settings (for example NANOVLLM_SLOT_VAE=1) reach the server through a drop-in that loads the
# launcher's env file after deploy.sh's own /etc/voxcpm.env, so these values win. Written before
# deploy.sh starts the service, so the first start and its warmup already use them.
mkdir -p "/etc/systemd/system/$SERVICE.service.d"
printf '[Service]\nEnvironmentFile=%s\n' "$ENV_FILE" > "/etc/systemd/system/$SERVICE.service.d/10-router-service-env.conf"

command -v git > /dev/null || { apt-get -o DPkg::Lock::Timeout=900 update -q; apt-get -o DPkg::Lock::Timeout=900 install -y -q git; }
[[ -d "$SRC/.git" ]] || git clone --quiet --depth 1 --branch "$REF" "$REPO_URL" "$SRC"
# deploy.sh installs the stack, downloads the model, starts the systemd service on HOST:PORT, waits for
# /ready and runs a short warmup. The router probes /ready itself, so it may send traffic during warmup.
HOST=0.0.0.0 PORT="$PORT" REPO_URL="$REPO_URL" REPO_REF="$REF" bash "$SRC/aws-deployment/deploy.sh"
