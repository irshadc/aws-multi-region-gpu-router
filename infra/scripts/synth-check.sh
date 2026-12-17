#!/usr/bin/env bash
# Offline check: `cdk synth` of every stage and every fleet.json region with fake context (no AWS calls).
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
export CDK_DEFAULT_ACCOUNT=111111111111
FLEET=(node_modules/.bin/ts-node --transpile-only scripts/fleet-cli.ts)
eval "$("${FLEET[@]}" names)"
eval "$("${FLEET[@]}" router)"
HUB='{"vpcId":"vpc-0a0a0a0a0a0a0a0a0","cidr":"10.60.0.0/16","routerSubnetIds":["subnet-0d0d0d0d0d0d0d0d1","subnet-0d0d0d0d0d0d0d0d2"]}'
subnet() { printf '{"id":"%s","az":"%s","cidr":"%s"}' "$1" "$ROUTER_REGION$2" "$3"; }
ROUTER_HUB="{\"vpcId\":\"vpc-0a0a0a0a0a0a0a0a0\",\"cidr\":\"10.60.0.0/16\",\"routerSubnets\":[$(subnet subnet-0d0d0d0d0d0d0d0d1 a 10.60.48.0/20),$(subnet subnet-0d0d0d0d0d0d0d0d2 b 10.60.64.0/20)],\"originSubnets\":[$(subnet subnet-0e0e0e0e0e0e0e0e1 a 10.60.96.0/27),$(subnet subnet-0e0e0e0e0e0e0e0e2 b 10.60.96.32/27)]}"

synth() {  # <stack> <context...>
  local stack="$1"
  shift
  npx cdk synth "$stack" --quiet -o "$OUT/$stack" "$@" > "$OUT/log" 2>&1 || { cat "$OUT/log" >&2; echo "SYNTH FAILED: $stack" >&2; exit 1; }
  echo "ok  $stack"
}

synth "$HUB_STACK" -c stage=hub -c availabilityZones="${ROUTER_REGION}a,${ROUTER_REGION}b,${ROUTER_REGION}c"
synth "$ROUTER_STACK" -c stage=router -c hub="$ROUTER_HUB" -c artifactsBucket=artifacts -c routerSourceKey=router/abc-router-source.tar.gz \
  -c routerAmiId=ami-0123456789abcdef0 -c cloudfrontPrefixListId=pl-0cf0cf0cf0cf0cf00 \
  -c nodeVersion=v26.15.0 -c nodeSha256="$(printf 'a%.0s' {1..64})" -c originToken=o -c upstreamToken=u -c routerEventKey=k
for key in $("${FLEET[@]}" keys); do
  eval "$("${FLEET[@]}" region "$key")"
  synth "$NET_STACK" -c stage=net -c region="$key" -c hub="$HUB" -c availabilityZones="${REGION}a,${REGION}b"
  if [[ "$FLEET_NEEDED" == yes ]]; then
    subnets="{" sizes="{" hosts=""
    while read -r name type max svc; do
      subnets+="\"$type\":[\"subnet-01010101010101011\"],"
      sizes+="\"$name\":{\"min\":0,\"desired\":0,\"max\":$max},"
    done < <("${FLEET[@]}" groups "$key")
    for svc in $("${FLEET[@]}" fleet-services "$key"); do
      eval "$("${FLEET[@]}" service-host "$svc")"
      hosts+="{\"name\":\"$svc\",\"port\":$SERVICE_PORT,\"amiId\":\"ami-0123456789abcdef0\",\"setupKey\":\"gpu/$svc/abc-setup.sh\",\"rootVolumeGb\":$ROOT_VOLUME_GB,\"env\":$SERVICE_ENV_JSON},"
    done
    synth "$FLEET_STACK" -c stage=fleet -c region="$key" -c artifactsBucket=artifacts -c services="[${hosts%,}]" \
      -c securityGroupId=sg-01010101010101010 -c subnetsByType="${subnets%,}}" -c sizes="${sizes%,}}"
  fi
  if [[ "$LINK_NEEDED" == yes ]]; then
    synth "$LINK_STACK" -c stage=link -c region="$key" -c routerRoleName=router-role
  fi
done
synth "$PEER_ROUTES_STACK" -c stage=peer-routes -c routerRouteTableIds=rtb-01010101010101011,rtb-01010101010101012 \
  -c hubPeers='[{"key":"peer","peeringId":"pcx-0a0a0a0a0a0a0a0a0","cidrs":["10.64.0.0/16"]}]'
echo "all stages synthesized"
