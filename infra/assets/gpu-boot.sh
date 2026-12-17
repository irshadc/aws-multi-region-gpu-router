#!/bin/bash
# Machine first boot (EC2 user data) for service __SERVICE__, written by <Prefix>Fleet-<key>. It knows
# nothing about the model: it writes the service environment, then downloads and runs the service's
# setup script (fleet.json services[].host.setupScript), which must serve on 0.0.0.0:__SERVICE_PORT__
# and answer the service's health path once it can take traffic.
set -euo pipefail
exec > >(tee /var/log/__PREFIX__-boot.log | logger -t __PREFIX__-boot -s 2>/dev/console) 2>&1
export HOME=/root PATH="/snap/bin:$PATH"
command -v aws > /dev/null || snap install aws-cli --classic
ENV_FILE=/etc/__PREFIX__/service.env
mkdir -p "$(dirname "$ENV_FILE")"
cat > "$ENV_FILE" << 'SERVICE_ENV'
SERVICE_NAME=__SERVICE__
SERVICE_PORT=__SERVICE_PORT__
SERVICE_ENV_FILE=/etc/__PREFIX__/service.env
__SERVICE_ENV__
SERVICE_ENV
aws s3 cp '__SETUP_URI__' /opt/__PREFIX__-setup.sh --region '__ARTIFACTS_REGION__' --only-show-errors
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a
bash /opt/__PREFIX__-setup.sh
