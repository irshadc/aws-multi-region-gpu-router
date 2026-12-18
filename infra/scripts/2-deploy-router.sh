#!/usr/bin/env bash
# Layer 2, deployed once (re-run only to change the router itself). Usage: scripts/2-deploy-router.sh
# Env ROUTER_INSTANCE_TYPE overrides fleet.json router.instanceType.
#   1. checks the router type: arm64 and offered in every hub router subnet zone
#   2. packages ../router plus each fleet.json router.clients example (examples/<name>/client) and
#      uploads it under a content-hashed key (a code change rolls the router group)
#   3. pins Node.js linux-arm64 by SHA-256 from the official SHASUMS256.txt, and the router AMI by name
#   4. writes config/regions.json and config/pools.json; seeds config/services.json only when it is
#      absent (after that the routers own it: dashboard limit edits write it)
#   5. checks the router.cognito client when set (else the stack creates a pool), deploys <Prefix>Router; ORIGIN_TOKEN, UPSTREAM_TOKEN, ROUTER_EVENT_KEY are generated once and
#      kept in the state file
# Registering ASGs is layer 4 (scripts/4-register-asg.sh) and never needs this script again.
set -euo pipefail
export CDK_OUT=cdk.out.router
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
ROUTER_INSTANCE_TYPE="${ROUTER_INSTANCE_TYPE:-$ROUTER_INSTANCE_TYPE_DEFAULT}"
stack_exists "$ROUTER_REGION" "$HUB_STACK" || fail "$HUB_STACK is not deployed; run scripts/1-deploy-network.sh hub"
check_saved "$ROUTER_REGION" vpc HUB_VPC_ID
BUCKET="$(artifacts_bucket)"

# 1. Router instance type ---------------------------------------------------------------------------
say "1. router type $ROUTER_INSTANCE_TYPE"
arch="$(aws ec2 describe-instance-types --region "$ROUTER_REGION" --instance-types "$ROUTER_INSTANCE_TYPE" \
  --query 'InstanceTypes[0].ProcessorInfo.SupportedArchitectures' --output text 2>/dev/null || true)"
[[ " $arch " == *" arm64 "* ]] || fail "$ROUTER_INSTANCE_TYPE is not arm64 (architectures: ${arch:-unknown type}); the router runs on Graviton"
router_subnets="$(subnets_json "$ROUTER_REGION" "$(output "$ROUTER_REGION" "$HUB_STACK" RouterSubnetIds)")"
origin_subnets="$(subnets_json "$ROUTER_REGION" "$(output "$ROUTER_REGION" "$HUB_STACK" OriginSubnetIds)")"
offered="$(zone_offers "$ROUTER_REGION" "$ROUTER_INSTANCE_TYPE")"
for zone in $(node -e 'for (const s of JSON.parse(process.argv[1])) console.log(s.az)' "$router_subnets"); do
  [[ " $offered " == *" $zone "* ]] || fail "$ROUTER_INSTANCE_TYPE is not offered in $zone (router subnet zone)"
done

# 2. Router source with its clients -----------------------------------------------------------------
say "2. router source, clients: ${ROUTER_CLIENTS:-none}"
build="$STATE_DIR/router-build"
rm -rf "$build"
mkdir -p "$build"
cp -R "$REPO/router/src" "$REPO/router/static" "$REPO/router/package.json" "$build/"
for client in $ROUTER_CLIENTS; do
  cp -R "$REPO/examples/$client/client" "$build/src/clients/$client"
  rm -rf "$build/src/clients/$client/test"
done
tarball="$STATE_DIR/router-source.tar.gz"
tar czf "$tarball" --sort=name --mtime='2026-01-01' --owner=0 --group=0 --numeric-owner -C "$build" .
router_source_key="$(upload_hashed "$BUCKET" "$ROUTER_ARTIFACTS_KEY" "$tarball" router-source.tar.gz)"
save ROUTER_SOURCE_KEY "$router_source_key"

# 3. Node.js and the router AMI ---------------------------------------------------------------------
say "3. Node.js $NODE_VERSION linux-arm64 and the router AMI"
shasums="$STATE_DIR/node-$NODE_VERSION-SHASUMS256.txt"
curl -fsSL -o "$shasums" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
node_sha256="$(awk -v f="node-$NODE_VERSION-linux-arm64.tar.xz" '$2 == f {print $1}' "$shasums")"
[[ ${#node_sha256} -eq 64 ]] || fail "no SHA-256 for node-$NODE_VERSION-linux-arm64.tar.xz"
if [[ -z "${ROUTER_AMI_NAME:-}" ]]; then
  save ROUTER_AMI_NAME "$(aws ec2 describe-images --region "$ROUTER_REGION" --owners "$UBUNTU_OWNER" \
    --filters "Name=name,Values=$ROUTER_AMI_PATTERN" Name=architecture,Values=arm64 Name=state,Values=available \
    --query 'reverse(sort_by(Images,&CreationDate))[0].Name' --output text)"
fi
router_ami="$(aws ec2 describe-images --region "$ROUTER_REGION" --owners "$UBUNTU_OWNER" \
  --filters "Name=name,Values=$ROUTER_AMI_NAME" Name=architecture,Values=arm64 --query 'Images[0].ImageId' --output text)"
[[ "$router_ami" == ami-* ]] || fail "router AMI '$ROUTER_AMI_NAME' not found in $ROUTER_REGION"
say "AMI $ROUTER_AMI_NAME ($router_ami)"

# 4. Router config ----------------------------------------------------------------------------------
say "4. router config in s3://$BUCKET"
put_config "$BUCKET" "$REGIONS_KEY" "$(fleet regions-doc)"
put_config "$BUCKET" "$POOLS_KEY" "$(fleet pools-doc)"
if aws s3api head-object --bucket "$BUCKET" --key "$SERVICES_KEY" --region "$ROUTER_REGION" > /dev/null 2>&1; then
  say "$SERVICES_KEY exists, owned by the routers; not changed"
else
  put_config "$BUCKET" "$SERVICES_KEY" "$(fleet services-doc)"
fi

# 5. <Prefix>Router ---------------------------------------------------------------------------------
if [[ -n "$COGNITO_USER_POOL_ID" ]]; then
  say "5. existing Cognito pool $COGNITO_USER_POOL_ID, client $COGNITO_CLIENT_ID"
  client="$(aws cognito-idp describe-user-pool-client --region "$COGNITO_REGION" --user-pool-id "$COGNITO_USER_POOL_ID" \
    --client-id "$COGNITO_CLIENT_ID" --query 'UserPoolClient.[ClientSecret!=null, contains(ExplicitAuthFlows, `ALLOW_USER_PASSWORD_AUTH`)]' \
    --output text)" || fail "Cognito client $COGNITO_CLIENT_ID not found in pool $COGNITO_USER_POOL_ID"
  [[ "$client" == $'False\tTrue' ]] || fail "Cognito client $COGNITO_CLIENT_ID must allow USER_PASSWORD_AUTH and have no client secret"
else
  say "5. new Cognito pool in $ROUTER_STACK"
fi
[[ -n "${ORIGIN_TOKEN:-}" ]] || save ORIGIN_TOKEN "$(openssl rand -hex 24)"
[[ -n "${UPSTREAM_TOKEN:-}" ]] || save UPSTREAM_TOKEN "$(openssl rand -hex 24)"
[[ -n "${ROUTER_EVENT_KEY:-}" ]] || save ROUTER_EVENT_KEY "$(openssl rand -hex 32)"
hub="$(node -e '
  const [vpcId, cidr, router, origin] = process.argv.slice(1);
  console.log(JSON.stringify({ vpcId, cidr, routerSubnets: JSON.parse(router), originSubnets: JSON.parse(origin) }));' \
  "$(output "$ROUTER_REGION" "$HUB_STACK" VpcId)" "$(output "$ROUTER_REGION" "$HUB_STACK" Cidr)" "$router_subnets" "$origin_subnets")"
cf_prefix_list="$(aws ec2 describe-managed-prefix-lists --region "$ROUTER_REGION" \
  --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing --query 'PrefixLists[0].PrefixListId' --output text)"
[[ "$cf_prefix_list" == pl-* ]] || fail "CloudFront origin-facing prefix list not found in $ROUTER_REGION"
say "5. $ROUTER_STACK"
cdk_deploy "$ROUTER_STACK" -c stage=router -c hub="$hub" -c artifactsBucket="$BUCKET" -c routerSourceKey="$router_source_key" \
  -c routerAmiId="$router_ami" -c routerInstanceType="$ROUTER_INSTANCE_TYPE" -c cloudfrontPrefixListId="$cf_prefix_list" \
  -c nodeVersion="$NODE_VERSION" -c nodeSha256="$node_sha256" \
  -c originToken="$ORIGIN_TOKEN" -c upstreamToken="$UPSTREAM_TOKEN" -c routerEventKey="$ROUTER_EVENT_KEY"
save DASHBOARD_URL "$(output "$ROUTER_REGION" "$ROUTER_STACK" DashboardUrl)"
save ROUTER_ROLE_NAME "$(output "$ROUTER_REGION" "$ROUTER_STACK" RouterRoleName)"
save USER_POOL_ID "$(output "$ROUTER_REGION" "$ROUTER_STACK" UserPoolId)"
save USER_POOL_REGION "$(output "$ROUTER_REGION" "$ROUTER_STACK" UserPoolRegion)"
say "dashboard $DASHBOARD_URL"
say "create a dashboard user: aws cognito-idp admin-create-user --region $USER_POOL_REGION --user-pool-id $USER_POOL_ID --username <name>"
