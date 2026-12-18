#!/usr/bin/env bash
# Layer 4. Stops routing to an Auto Scaling group. Usage: scripts/4-unregister-asg.sh <region key> <asg name>
#   1. removes the registration from fleet.json and writes config/pools.json, so every router stops
#      sending new requests to the group on its next scan (15 s)
#   2. redeploys <Prefix>Link-<key> without the group (its drain hook and router permission go), or
#      deletes the stack when it was the region's last registered ASG
# The ASG and its instances are not changed.
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
KEY="${1:?usage: scripts/4-unregister-asg.sh <region key> <asg name>}"
NAME="${2:?usage: scripts/4-unregister-asg.sh <region key> <asg name>}"
BUCKET="$(artifacts_bucket)"

say "fleet.json: $(fleet unregister "$KEY" "$NAME")"
put_config "$BUCKET" "$POOLS_KEY" "$(fleet pools-doc)"
eval "$(fleet region "$KEY")"
if [[ "$LINK_NEEDED" == yes ]]; then
  ROUTER_ROLE_NAME="$(output "$ROUTER_REGION" "$ROUTER_STACK" RouterRoleName)"
  cdk_deploy "$LINK_STACK" -c stage=link -c region="$KEY" -c routerRoleName="$ROUTER_ROLE_NAME"
elif stack_exists "$REGION" "$LINK_STACK"; then
  say "$KEY has no registered ASG left; deleting $LINK_STACK"
  aws cloudformation delete-stack --region "$REGION" --stack-name "$LINK_STACK"
  aws cloudformation wait stack-delete-complete --region "$REGION" --stack-name "$LINK_STACK"
fi
say "$NAME unregistered from $KEY"
