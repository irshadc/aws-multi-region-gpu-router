#!/usr/bin/env bash
# Layer 1. Usage: scripts/1-deploy-network.sh hub | <region key> | peer-routes | all
#   hub          <Prefix>Hub in the router region: hub VPC (or BPA exclusions + outputs for an existing
#                one) and the artifacts bucket
#   <key>        <Prefix>Net-<key> in that region, then <Prefix>HubPeerRoutes (needs the hub)
#   peer-routes  <Prefix>HubPeerRoutes only: hub router route tables -> every peered region's CIDRs
#   all          hub, every region in fleet.json, peer-routes
# Zones are chosen once from describe-instance-type-offerings and saved, so subnets never move.
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
TARGET="${1:?usage: scripts/1-deploy-network.sh hub | <region key> | peer-routes | all}"
ROUTER_INSTANCE_TYPE="${ROUTER_INSTANCE_TYPE:-$ROUTER_INSTANCE_TYPE_DEFAULT}"
NACL_RULE_BASE=150

# Route tables of subnets; subnets without an explicit association use the VPC's main route table.
route_tables_of() {  # <region> <vpc id> <comma subnet ids>
  local region="$1" vpc="$2" subnets="$3" tables explicit count
  tables="$(aws ec2 describe-route-tables --region "$region" --filters "Name=association.subnet-id,Values=$subnets" \
    --query 'RouteTables[].RouteTableId' --output text | tr '\t' ',')"
  explicit="$(aws ec2 describe-route-tables --region "$region" --filters "Name=association.subnet-id,Values=$subnets" \
    --query 'length(RouteTables[].Associations[?SubnetId!=`null`][])' --output text)"
  count="$(tr ',' '\n' <<< "$subnets" | wc -l)"
  if (( explicit < count )); then
    tables="${tables:+$tables,}$(aws ec2 describe-route-tables --region "$region" --filters "Name=vpc-id,Values=$vpc" \
      Name=association.main,Values=true --query 'RouteTables[0].RouteTableId' --output text)"
  fi
  printf '%s' "$tables"
}

require_nat_egress() {  # <region> <comma route table ids>
  local id
  for id in ${2//,/ }; do
    aws ec2 describe-route-tables --region "$1" --route-table-ids "$id" \
      --query "RouteTables[0].Routes[?DestinationCidrBlock=='0.0.0.0/0'].NatGatewayId" --output text | grep -q '^nat-' || \
      fail "route table $id has no 0.0.0.0/0 route to a NAT gateway; machines need outbound access"
    if aws ec2 describe-route-tables --region "$1" --route-table-ids "$id" \
      --query 'RouteTables[0].Routes[].GatewayId' --output text | grep -q 'igw-'; then
      fail "route table $id routes to an internet gateway; pick private subnets"
    fi
  done
}

# Existing GPU subnets: CIDRs, route tables (NAT egress required), NACLs that need explicit rules.
existing_facts() {  # <region> <vpc id> <comma subnet ids> <port count>
  local region="$1" vpc="$2" subnets="$3" ports="$4" tables id entries custom=()
  tables="$(route_tables_of "$region" "$vpc" "$subnets")"
  require_nat_egress "$region" "$tables"
  for id in $(aws ec2 describe-network-acls --region "$region" --filters "Name=association.subnet-id,Values=$subnets" \
      --query 'NetworkAcls[].NetworkAclId' --output text); do
    # Allow-all both ways (rule 100, all traffic, 0.0.0.0/0) needs no extra rules; anything else does.
    entries="$(aws ec2 describe-network-acls --region "$region" --network-acl-ids "$id" \
      --query "NetworkAcls[0].Entries[?RuleNumber==\`100\` && Protocol=='-1' && CidrBlock=='0.0.0.0/0' && RuleAction=='allow'] | length(@)" --output text)"
    [[ "$entries" == 2 ]] && continue
    aws ec2 describe-network-acls --region "$region" --network-acl-ids "$id" \
      --query "NetworkAcls[0].Entries[?RuleNumber>=\`$NACL_RULE_BASE\` && RuleNumber<\`$((NACL_RULE_BASE + ports))\`]" --output text | grep -q . && \
      fail "NACL $id already uses a rule number in $NACL_RULE_BASE-$((NACL_RULE_BASE + ports - 1))"
    custom+=("$id")
  done
  subnets_json "$region" "$subnets" | node -e '
    const subnets = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const [vpcId, tables, nacls] = process.argv.slice(1);
    console.log(JSON.stringify({ vpcId, subnetIds: subnets.map(s => s.id), subnetCidrs: subnets.map(s => s.cidr),
      routeTableIds: tables.split(",").filter(Boolean), customNaclIds: nacls.split(" ").filter(Boolean) }));' \
    "$vpc" "$tables" "${custom[*]:-}"
}

deploy_hub() {
  say "$HUB_STACK ($HUB_MODE) in $ROUTER_REGION"
  check_saved "$ROUTER_REGION" vpc HUB_VPC_ID
  local context=(-c stage=hub)
  if [[ "$HUB_MODE" == new ]]; then
    if [[ -z "${HUB_ZONES:-}" ]]; then
      local router_zones gpu_offers
      router_zones="$(zone_offers "$ROUTER_REGION" "$ROUTER_INSTANCE_TYPE" | tr ' ' ',')"
      [[ -n "$router_zones" ]] || fail "$ROUTER_INSTANCE_TYPE is not offered in $ROUTER_REGION"
      # shellcheck disable=SC2086
      gpu_offers="$(offers_json "$ROUTER_REGION" $HUB_GPU_TYPES)"
      save HUB_ZONES "$(fleet hub-zones "$router_zones" "$gpu_offers")"
    fi
    say "hub zones $HUB_ZONES"
    stack_exists "$ROUTER_REGION" "$HUB_STACK" || require_vpc_capacity "$ROUTER_REGION"
    context+=(-c availabilityZones="$HUB_ZONES")
  else
    local cidr tables origin
    cidr="$(aws ec2 describe-vpcs --region "$ROUTER_REGION" --vpc-ids "$HUB_EXISTING_VPC_ID" --query 'Vpcs[0].CidrBlock' --output text)"
    tables="$(route_tables_of "$ROUTER_REGION" "$HUB_EXISTING_VPC_ID" "$HUB_EXISTING_ROUTER_SUBNET_IDS")"
    require_nat_egress "$ROUTER_REGION" "$tables"
    origin="$(subnets_json "$ROUTER_REGION" "$HUB_EXISTING_ORIGIN_SUBNET_IDS")"
    context+=(-c hubExisting="$(node -e '
      const [vpcId, cidr, router, tables, origin] = process.argv.slice(1);
      const o = JSON.parse(origin);
      console.log(JSON.stringify({ vpcId, cidr, routerSubnetIds: router.split(","), routerRouteTableIds: tables.split(","),
        originSubnetIds: o.map(s => s.id), originSubnetCidrs: o.map(s => s.cidr) }));' \
      "$HUB_EXISTING_VPC_ID" "$cidr" "$HUB_EXISTING_ROUTER_SUBNET_IDS" "$tables" "$origin")")
  fi
  cdk_deploy "$HUB_STACK" "${context[@]}"
  save HUB_VPC_ID "$(output "$ROUTER_REGION" "$HUB_STACK" VpcId)"
  [[ "$HUB_VPC_ID" == vpc-* ]] || fail "$HUB_STACK has no VpcId output"
}

hub_ref() {  # JSON {vpcId, cidr, routerSubnetIds} from the hub stack outputs
  stack_exists "$ROUTER_REGION" "$HUB_STACK" || fail "$HUB_STACK is not deployed; run scripts/1-deploy-network.sh hub"
  check_saved "$ROUTER_REGION" vpc HUB_VPC_ID
  node -e 'const [vpcId, cidr, subnets] = process.argv.slice(1);
    console.log(JSON.stringify({ vpcId, cidr, routerSubnetIds: subnets.split(",") }));' \
    "$(output "$ROUTER_REGION" "$HUB_STACK" VpcId)" "$(output "$ROUTER_REGION" "$HUB_STACK" Cidr)" \
    "$(output "$ROUTER_REGION" "$HUB_STACK" RouterSubnetIds)"
}

deploy_net() {  # <key>
  local key="$1" var context status
  eval "$(fleet region "$key")"
  var="$(var_of "$key")"
  say "$NET_STACK ($MODE) in $REGION, ports $PORTS"
  status="$(aws ec2 describe-regions --all-regions --region "$ROUTER_REGION" \
    --query "Regions[?RegionName=='$REGION'].OptInStatus" --output text)"
  [[ "$status" == opt-in-not-required || "$status" == opted-in ]] || \
    fail "$REGION is $status. Enable it first (account admin): aws account enable-region --region-name $REGION"
  check_saved "$REGION" vpc "NET_${var}_VPC"
  check_saved "$REGION" sg "NET_${var}_SG"
  check_saved "$REGION" pcx "NET_${var}_PEERING"
  context=(-c stage=net -c region="$key" -c hub="$(hub_ref)")
  case "$MODE" in
    new)
      if [[ -z "$(saved "NET_${var}_ZONES")" ]]; then
        [[ -n "$TYPES" ]] || fail "$key: a new network picks zones from its fleet instance types; add a fleet for $key in fleet.json"
        # shellcheck disable=SC2086
        save "NET_${var}_ZONES" "$(fleet gpu-zones "$(offers_json "$REGION" $TYPES)")"
      fi
      say "zones $(saved "NET_${var}_ZONES")"
      stack_exists "$REGION" "$NET_STACK" || require_vpc_capacity "$REGION"
      context+=(-c availabilityZones="$(saved "NET_${var}_ZONES")") ;;
    existing)
      # shellcheck disable=SC2086
      context+=(-c existing="$(existing_facts "$REGION" "$EXISTING_VPC_ID" "$EXISTING_SUBNET_IDS" "$(wc -w <<< $PORTS)")") ;;
  esac
  cdk_deploy "$NET_STACK" "${context[@]}"
  save "NET_${var}_VPC" "$(output "$REGION" "$NET_STACK" VpcId)"
  save "NET_${var}_SG" "$(output "$REGION" "$NET_STACK" SecurityGroupId)"
  save "NET_${var}_SUBNETS" "$(output "$REGION" "$NET_STACK" SubnetIds)"
  save "NET_${var}_CIDRS" "$(output "$REGION" "$NET_STACK" RoutedCidrs)"
  if [[ "$MODE" != hub ]]; then
    save "NET_${var}_PEERING" "$(output "$REGION" "$NET_STACK" PeeringId)"
    check_saved "$REGION" pcx "NET_${var}_PEERING"
  fi
}

deploy_peer_routes() {
  local tables key var peering peers=()
  stack_exists "$ROUTER_REGION" "$HUB_STACK" || fail "$HUB_STACK is not deployed; run scripts/1-deploy-network.sh hub"
  tables="$(output "$ROUTER_REGION" "$HUB_STACK" RouterRouteTableIds)"
  for key in $(fleet keys); do
    var="$(var_of "$key")"
    peering="$(saved "NET_${var}_PEERING")"
    [[ -n "$peering" ]] || continue
    peers+=("{\"key\":\"$key\",\"peeringId\":\"$peering\",\"cidrs\":[\"$(saved "NET_${var}_CIDRS" | sed 's/,/","/g')\"]}")
  done
  if (( ${#peers[@]} == 0 )); then say "$PEER_ROUTES_STACK: no peered region yet, skipped"; return 0; fi
  say "$PEER_ROUTES_STACK: ${#peers[@]} peered region(s)"
  cdk_deploy "$PEER_ROUTES_STACK" -c stage=peer-routes -c routerRouteTableIds="$tables" -c hubPeers="[$(IFS=,; echo "${peers[*]}")]"
}

case "$TARGET" in
  hub) deploy_hub ;;
  peer-routes) deploy_peer_routes ;;
  all)
    deploy_hub
    for key in $(fleet keys); do deploy_net "$key"; done
    deploy_peer_routes ;;
  *) deploy_net "$TARGET"; deploy_peer_routes ;;
esac
say "network $TARGET done"
