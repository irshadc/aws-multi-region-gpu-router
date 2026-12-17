#!/usr/bin/env bash
# Layer 4. Registers any Auto Scaling group with the router, whoever created it.
# Usage: scripts/4-register-asg.sh <region key> <asg name> <service>   add one ASG
#        scripts/4-register-asg.sh <region key>                        re-apply the region's registrations
#   1. checks that the router is deployed and the ASG exists in the region
#   2. records the registration in fleet.json
#   3. deploys <Prefix>Link-<key>: the router-drain terminate hook on each registered ASG, router permission
#      to act on exactly those ASGs, and outside the router region the rule forwarding their events
#   4. writes config/regions.json and config/pools.json, and adds the service to config/services.json
#      when the routers do not know it yet. Every router picks the change up on its next scan (15 s).
# The router is not redeployed. The ASG's sizes, launch template, subnets and scaling policies stay
# yours. Its instances must be reachable from the hub on the service port: in the hub VPC, or in a
# peered VPC whose security group allows the hub CIDR (layer 1 does this for VPCs it manages).
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
USAGE="usage: scripts/4-register-asg.sh <region key> [<asg name> <service>]"
KEY="${1:?$USAGE}"
NAME="${2:-}"
SERVICE="${3:-}"
[[ -z "$NAME" || -n "$SERVICE" ]] || fail "$USAGE"
eval "$(fleet region "$KEY")"
stack_exists "$ROUTER_REGION" "$ROUTER_STACK" || fail "$ROUTER_STACK is not deployed; run scripts/2-deploy-router.sh first"
ROUTER_ROLE_NAME="$(output "$ROUTER_REGION" "$ROUTER_STACK" RouterRoleName)"
BUCKET="$(artifacts_bucket)"

# 1-2. The ASG and fleet.json ----------------------------------------------------------------------
if [[ -n "$NAME" ]]; then
  found="$(aws autoscaling describe-auto-scaling-groups --region "$REGION" --auto-scaling-group-names "$NAME" \
    --query 'length(AutoScalingGroups)' --output text)"
  [[ "$found" == 1 ]] || fail "no Auto Scaling group $NAME in $REGION"
  say "fleet.json: $(fleet register "$KEY" "$NAME" "$SERVICE")"
  eval "$(fleet region "$KEY")"
fi
[[ "$LINK_NEEDED" == yes ]] || fail "no registration in $KEY"
while read -r asg; do
  found="$(aws autoscaling describe-auto-scaling-groups --region "$REGION" --auto-scaling-group-names "$asg" \
    --query 'length(AutoScalingGroups)' --output text)"
  [[ "$found" == 1 ]] || fail "registered ASG $asg does not exist in $REGION; create it or run scripts/4-unregister-asg.sh $KEY $asg"
done < <(fleet registered "$KEY")

# 3. <Prefix>Link-<key> ----------------------------------------------------------------------------
say "3. $LINK_STACK in $REGION"
cdk_deploy "$LINK_STACK" -c stage=link -c region="$KEY" -c routerRoleName="$ROUTER_ROLE_NAME"

# 4. Router config ---------------------------------------------------------------------------------
say "4. router config"
put_config "$BUCKET" "$REGIONS_KEY" "$(fleet regions-doc)"
# services.json belongs to the routers once seeded (dashboard edits); only add services it lacks.
current="$STATE_DIR/services.json"
etag="$(aws s3api get-object --bucket "$BUCKET" --key "$SERVICES_KEY" --region "$ROUTER_REGION" "$current" \
  --query ETag --output text)" || fail "reading s3://$BUCKET/$SERVICES_KEY"
missing="$(node -e '
  const fs = require("fs");
  const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const known = new Set(doc.services.map(s => s.name));
  const wanted = JSON.parse(process.argv[2]).services;
  const add = wanted.filter(s => !known.has(s.name));
  if (add.length) { doc.services.push(...add); fs.writeFileSync(process.argv[1], JSON.stringify(doc)); }
  console.log(add.map(s => s.name).join(" "));' "$current" "$(fleet services-doc)")"
if [[ -n "$missing" ]]; then
  aws s3api put-object --bucket "$BUCKET" --key "$SERVICES_KEY" --region "$ROUTER_REGION" --body "$current" \
    --content-type application/json --if-match "$etag" > /dev/null || fail "services.json changed while updating it; re-run"
  say "added service(s) $missing to $SERVICES_KEY"
fi
put_config "$BUCKET" "$POOLS_KEY" "$(fleet pools-doc)"
say "registered in $KEY: $(fleet registered "$KEY" | tr '\n' ' ')"
