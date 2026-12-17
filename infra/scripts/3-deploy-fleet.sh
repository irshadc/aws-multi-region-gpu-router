#!/usr/bin/env bash
# Layer 3, optional. Usage: scripts/3-deploy-fleet.sh <region key> | all
# <Prefix>Fleet-<key>: one launch template per service (from its fleet.json host profile) and one plain
# ASG per fleet instance type (<prefix>-<key>-<service>-<typeShort>). Regions without a fleet are
# skipped. The router does not see these groups until you register them (scripts/4-register-asg.sh).
# Group sizes are never changed by a re-run: live sizes are read first; new groups start at 0/0/max.
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
TARGET="${1:?usage: scripts/3-deploy-fleet.sh <region key> | all}"
BUCKET="$(artifacts_bucket)"

# The service's AMI is pinned once by name (newest match), then resolved per region.
service_host_json() {  # <service> <region> -> {"name","port","amiId","setupKey","rootVolumeGb","env"}
  local svc="$1" region="$2" var pinned ami setup_key
  eval "$(fleet service-host "$svc")"
  var="$(var_of "$svc")"
  pinned="$(saved "AMI_NAME_$var")"
  if [[ -z "$pinned" ]]; then
    pinned="$(aws ec2 describe-images --region "$ROUTER_REGION" --owners "$AMI_OWNER" \
      --filters "Name=name,Values=$AMI_NAME_PATTERN" "Name=architecture,Values=$AMI_ARCH" Name=state,Values=available \
      --query 'reverse(sort_by(Images,&CreationDate))[0].Name' --output text)"
    [[ "$pinned" != None && -n "$pinned" ]] || fail "$svc: no AMI matches '$AMI_NAME_PATTERN'"
    save "AMI_NAME_$var" "$pinned"
  fi
  ami="$(aws ec2 describe-images --region "$region" --owners "$AMI_OWNER" \
    --filters "Name=name,Values=$pinned" "Name=architecture,Values=$AMI_ARCH" --query 'Images[0].ImageId' --output text)"
  [[ "$ami" == ami-* ]] || fail "$svc: pinned AMI '$pinned' is not published in $region"
  setup_key="$(upload_hashed "$BUCKET" "$GPU_ARTIFACTS_KEY/$svc" "$REPO/$SETUP_SCRIPT" setup.sh)"
  say "$svc: AMI $ami, setup s3://$BUCKET/$setup_key" >&2
  node -e 'const [name, port, amiId, setupKey, rootVolumeGb, env] = process.argv.slice(1);
    console.log(JSON.stringify({ name, port: Number(port), amiId, setupKey, rootVolumeGb: Number(rootVolumeGb), env: JSON.parse(env) }));' \
    "$svc" "$SERVICE_PORT" "$ami" "$setup_key" "$ROOT_VOLUME_GB" "$SERVICE_ENV_JSON"
}

deploy_fleet() {  # <key>
  local key="$1" var context offers subnets name type max live min desired svc sizes=() hosts=()
  eval "$(fleet region "$key")"
  var="$(var_of "$key")"
  if [[ "$FLEET_NEEDED" != yes ]]; then say "$FLEET_STACK: no fleet in $key, skipped"; return 0; fi
  say "$FLEET_STACK in $REGION"
  stack_exists "$REGION" "$NET_STACK" || fail "$NET_STACK is not deployed; run scripts/1-deploy-network.sh $key"
  check_saved "$REGION" sg "NET_${var}_SG"
  for svc in $(fleet fleet-services "$key"); do hosts+=("$(service_host_json "$svc" "$REGION")"); done
  # shellcheck disable=SC2086
  offers="$(offers_json "$REGION" $TYPES)"
  subnets="$(subnets_json "$REGION" "$(output "$REGION" "$NET_STACK" SubnetIds)")"
  while read -r name type max svc; do
    live="$(aws autoscaling describe-auto-scaling-groups --region "$REGION" --auto-scaling-group-names "$name" \
      --query 'AutoScalingGroups[0].[MinSize,DesiredCapacity,MaxSize]' --output text | grep -v '^None$' | tr '\t' ' ' || true)"
    [[ -n "$live" || -z "$(saved "ASG_$(var_of "$name")")" ]] || \
      fail "saved ASG $name is gone in $REGION; investigate $FLEET_STACK before re-running"
    read -r min desired max <<< "${live:-0 0 $max}"
    sizes+=("\"$name\":{\"min\":$min,\"desired\":$desired,\"max\":$max}")
    say "$name ($type) sizes $min/$desired/$max${live:+ (live, kept)}"
  done < <(fleet groups "$key")
  context=(-c stage=fleet -c region="$key" -c artifactsBucket="$BUCKET"
    -c services="[$(IFS=,; echo "${hosts[*]}")]"
    -c securityGroupId="$(output "$REGION" "$NET_STACK" SecurityGroupId)"
    -c subnetsByType="$(fleet subnets-by-type "$subnets" "$offers")" -c sizes="{$(IFS=,; echo "${sizes[*]}")}")
  cdk_deploy "$FLEET_STACK" "${context[@]}"
  while read -r name type max svc; do
    [[ -n "$name" ]] || continue
    save "ASG_$(var_of "$name")" "$name"
    say "register it: scripts/4-register-asg.sh $key $name $svc"
  done < <(fleet groups "$key")
}

if [[ "$TARGET" == all ]]; then
  for key in $(fleet keys); do deploy_fleet "$key"; done
else
  deploy_fleet "$TARGET"
fi
say "fleet $TARGET done"
