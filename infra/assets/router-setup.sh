#!/bin/bash
# Router bootstrap (EC2 user data, Ubuntu arm64): Node.js linux-arm64 pinned by SHA-256, router source
# from the artifacts bucket, systemd service. All settings are baked in by <Prefix>Router except this
# machine's instance ID, which cloud-init has already cached. Router config (regions, services, pools) is
# read from __ROUTER_CONFIG_URI__ on every scan.
set -euo pipefail
exec > >(tee /var/log/__PREFIX__-router-bootstrap.log | logger -t __PREFIX__-router-bootstrap -s 2>/dev/console) 2>&1

NODE_VERSION='__NODE_VERSION__'
NODE_SHA256='__NODE_SHA256__'
NODE_DIR="/opt/node-${NODE_VERSION}"
APP_DIR=/opt/__PREFIX__-router/app
ENV_FILE=/etc/__PREFIX__-router.env
SERVICE=__PREFIX__-router
SERVICE_USER=router

# Official Node.js Linux builds link libatomic, which the Ubuntu server image does not ship.
apt-get update -q
DEBIAN_FRONTEND=noninteractive apt-get install -y -q libatomic1

# Node.js from nodejs.org through the NAT gateway, verified against the pinned SHA-256.
curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-arm64.tar.xz" -o /tmp/node.tar.xz
echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -
mkdir -p "$NODE_DIR"
tar xJf /tmp/node.tar.xz -C "$NODE_DIR" --strip-components=1
"$NODE_DIR/bin/node" --version

# Router source through the S3 gateway endpoint with the instance profile.
snap install aws-cli --classic
mkdir -p "$APP_DIR"
/snap/bin/aws s3 cp '__ROUTER_SOURCE_URI__' /tmp/router.tar.gz --region '__ROUTER_REGION__' --only-show-errors
tar xzf /tmp/router.tar.gz -C "$APP_DIR"

# The instance ID names this router's drain markers and finds its own ASG (the router count).
INSTANCE_ID="$(cat /var/lib/cloud/data/instance-id)"
[[ "$INSTANCE_ID" == i-* ]] || { echo "no instance ID from cloud-init" >&2; exit 1; }

cat > "$ENV_FILE" <<ENV
ROUTER_REGION=__ROUTER_REGION__
ROUTER_VPC_ID=__ROUTER_VPC_ID__
ROUTER_INSTANCE_ID=${INSTANCE_ID}
ROUTER_CONFIG_URI=__ROUTER_CONFIG_URI__
ROUTER_DRAIN_URI=__ROUTER_DRAIN_URI__
ROUTER_EVENT_KEY=__ROUTER_EVENT_KEY__
UPSTREAM_TOKEN=__UPSTREAM_TOKEN__
COGNITO_REGION=__COGNITO_REGION__
COGNITO_USER_POOL_ID=__COGNITO_USER_POOL_ID__
COGNITO_CLIENT_ID=__COGNITO_CLIENT_ID__
ROUTER_AWS_CLI=/snap/bin/aws
PORT=__ROUTER_PORT__
NODE_ENV=production
ENV
chmod 600 "$ENV_FILE"
id "$SERVICE_USER" >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin "$SERVICE_USER"

cat > "/etc/systemd/system/$SERVICE.service" <<SERVICE
[Unit]
Description=Multi-region GPU router (Node.js)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_DIR}/bin/node src/main.js
Restart=always
RestartSec=2
LimitNOFILE=1048576
# A normal user with a home directory: the aws-cli snap the router calls needs a writable \$HOME.
User=${SERVICE_USER}
Environment=HOME=/home/${SERVICE_USER}

[Install]
WantedBy=multi-user.target
SERVICE
systemctl daemon-reload
systemctl enable --now "$SERVICE.service"
