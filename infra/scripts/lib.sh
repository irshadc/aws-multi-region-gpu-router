#!/usr/bin/env bash
# Shared helpers for the layer scripts. Sourced, never run.
# State: every created ID is saved to infra/.state/deploy.env and reused; a saved resource that has gone
# missing stops the run instead of being silently recreated.
INFRA="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_DIR="$INFRA/.state"
STATE="$STATE_DIR/deploy.env"
REPO="$(cd "$INFRA/.." && pwd)"
NODE_VERSION=v26.15.0                 # router engines: >=26.15.0 <27
ROUTER_AMI_PATTERN='ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*'
UBUNTU_OWNER=099720109477

cd "$INFRA"
mkdir -p "$STATE_DIR"
touch "$STATE"
# shellcheck disable=SC1090
source "$STATE"

say() { echo "== $*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }

# Locked read-modify-write: layer scripts may run at the same time (router alongside fleet).
save() {  # <name> <value>
  (
    flock 9
    grep -v "^$1=" "$STATE" > "$STATE.tmp.$$" || true
    printf '%s=%q\n' "$1" "$2" >> "$STATE.tmp.$$"
    mv "$STATE.tmp.$$" "$STATE"
  ) 9> "$STATE.lock"
  printf -v "$1" '%s' "$2"
}
saved() { local name="$1"; printf '%s' "${!name:-}"; }
var_of() { tr 'a-z-' 'A-Z_' <<< "$1"; }

fleet() { "$INFRA/node_modules/.bin/ts-node" --transpile-only "$INFRA/scripts/fleet-cli.ts" "$@"; }

output() {  # <region> <stack> <key>; prints nothing when the stack or output does not exist
  aws cloudformation describe-stacks --region "$1" --stack-name "$2" \
    --query "Stacks[0].Outputs[?OutputKey=='$3'].OutputValue" --output text 2>/dev/null | grep -v '^None$' || true
}
stack_exists() {  # <region> <stack>
  aws cloudformation describe-stacks --region "$1" --stack-name "$2" > /dev/null 2>&1
}

# CDK_OUT gives a script its own synth folder so two layer scripts can deploy at the same time.
cdk_deploy() { npx cdk deploy "$@" --require-approval never --output "${CDK_OUT:-cdk.out}"; }
# DRY_RUN=1: create the change set without executing it, print every change with its replacement flag,
# then delete the change set. Stack outputs the next steps read are unchanged.
if [[ "${DRY_RUN:-0}" == 1 ]]; then
  cdk_deploy() {  # <stack> <context...>
    local stack="$1" region
    npx cdk deploy "$@" --require-approval never --no-execute --change-set-name dry-run --output "${CDK_OUT:-cdk.out}" > /dev/null
    region="$(npx cdk ls --long "$@" --output "${CDK_OUT:-cdk.out}" 2>/dev/null | awk '/region:/ {print $2; exit}')"
    say "DRY RUN $stack ($region): action resource type replacement"
    aws cloudformation describe-change-set --region "$region" --stack-name "$stack" --change-set-name dry-run \
      --query 'Changes[].ResourceChange.[Action,LogicalResourceId,ResourceType,Replacement]' --output text 2>&1 | sed 's/^/   /'
    # For every change that may replace its resource: which property, and whether that property itself replaces it.
    aws cloudformation describe-change-set --region "$region" --stack-name "$stack" --change-set-name dry-run \
      --query "Changes[?ResourceChange.Replacement!='False' && ResourceChange.Action=='Modify'].ResourceChange.[LogicalResourceId,Details[].[Target.Name,Target.RequiresRecreation,Evaluation]]" \
      --output text 2>&1 | sed 's/^/     detail: /'
    aws cloudformation delete-change-set --region "$region" --stack-name "$stack" --change-set-name dry-run 2>/dev/null || true
  }
fi

# A saved resource must still exist; otherwise stop so it is never silently recreated.
check_saved() {  # <region> <kind: vpc|sg|pcx> <state var>
  local region="$1" kind="$2" id
  id="$(saved "$3")"
  [[ -n "$id" ]] || return 0
  case "$kind" in
    vpc) aws ec2 describe-vpcs --region "$region" --vpc-ids "$id" > /dev/null 2>&1 ;;
    sg) aws ec2 describe-security-groups --region "$region" --group-ids "$id" > /dev/null 2>&1 ;;
    pcx) [[ "$(aws ec2 describe-vpc-peering-connections --region "$region" --vpc-peering-connection-ids "$id" \
           --query 'VpcPeeringConnections[0].Status.Code' --output text 2>/dev/null)" == active ]] ;;
  esac || fail "saved $kind $id ($3) is gone or not active in $region; investigate before re-running"
}

zone_offers() {  # <region> <instance type> -> space-separated zones
  aws ec2 describe-instance-type-offerings --region "$1" --location-type availability-zone \
    --filters "Name=instance-type,Values=$2" --query 'InstanceTypeOfferings[].Location' --output text | tr '\t' ' '
}
offers_json() {  # <region> <types...> -> {"type":["az",...]}; fails when a type is offered nowhere
  local region="$1" type zones parts=()
  shift
  for type in "$@"; do
    zones="$(zone_offers "$region" "$type")"
    [[ -n "$zones" ]] || fail "$type is not offered in $region; change fleet.json"
    parts+=("\"$type\":[\"${zones// /\",\"}\"]")
  done
  printf '{%s}' "$(IFS=,; echo "${parts[*]:-}")"
}
# A new VPC needs one VPC and one Elastic IP (NAT gateway) below the region's quotas.
VPC_QUOTA_CODE=L-F678F1CE
EIP_QUOTA_CODE=L-0263D0A3
require_vpc_capacity() {  # <region>
  local region="$1" vpcs eips vpc_quota eip_quota
  vpcs="$(aws ec2 describe-vpcs --region "$region" --query 'length(Vpcs)' --output text)"
  eips="$(aws ec2 describe-addresses --region "$region" --query 'length(Addresses)' --output text)"
  vpc_quota="$(aws service-quotas get-service-quota --region "$region" --service-code vpc --quota-code "$VPC_QUOTA_CODE" \
    --query 'Quota.Value' --output text | cut -d. -f1)"
  eip_quota="$(aws service-quotas get-service-quota --region "$region" --service-code ec2 --quota-code "$EIP_QUOTA_CODE" \
    --query 'Quota.Value' --output text | cut -d. -f1)"
  (( vpcs < vpc_quota )) || fail "$region has $vpcs/$vpc_quota VPCs; raise the quota first:
  aws service-quotas request-service-quota-increase --region $region --service-code vpc --quota-code $VPC_QUOTA_CODE --desired-value $((vpc_quota + 5))"
  (( eips < eip_quota )) || fail "$region has $eips/$eip_quota Elastic IPs; raise the quota first:
  aws service-quotas request-service-quota-increase --region $region --service-code ec2 --quota-code $EIP_QUOTA_CODE --desired-value $((eip_quota + 5))"
}
subnets_json() {  # <region> <comma subnet ids> -> [{"id","az","cidr"}]
  aws ec2 describe-subnets --region "$1" --subnet-ids ${2//,/ } \
    --query 'Subnets[].{id:SubnetId,az:AvailabilityZone,cidr:CidrBlock}' --output json | tr -d '\n '
}

# The artifacts bucket (router source, GPU setup scripts, router config) comes from the hub stack.
artifacts_bucket() {
  local bucket
  bucket="$(output "$ROUTER_REGION" "$HUB_STACK" ArtifactsBucket)"
  [[ -n "$bucket" ]] || fail "$HUB_STACK has no ArtifactsBucket output; run scripts/1-deploy-network.sh hub"
  printf '%s' "$bucket"
}

# Content-hashed upload: a changed file gets a new key, so machines that boot later get the new file
# and running machines keep theirs. Prints the key.
upload_hashed() {  # <bucket> <key prefix> <file> <name>
  local hash key
  hash="$(sha256sum "$3" | cut -c1-12)"
  key="$2/$hash-$4"
  aws s3 cp "$3" "s3://$1/$key" --region "$ROUTER_REGION" --only-show-errors
  printf '%s' "$key"
}

# Router config documents: every router re-reads them on its next scan (15 s).
put_config() {  # <bucket> <key> <json>
  printf '%s' "$3" | aws s3 cp - "s3://$1/$2" --region "$ROUTER_REGION" --content-type application/json --only-show-errors
  say "s3://$1/$2 updated"
}

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)" || fail "no AWS credentials"
export CDK_DEFAULT_ACCOUNT="$ACCOUNT"
eval "$(fleet names)"
eval "$(fleet router)"
