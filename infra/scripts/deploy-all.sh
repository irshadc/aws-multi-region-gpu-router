#!/usr/bin/env bash
# Every layer in order: 1 network (hub, every region, peer routes) -> 2 router -> 3 fleets ->
# 4 registration of every fleet.json registration. Re-runnable: saved IDs are reused and live ASG sizes
# are kept. ASGs created by layer 3 are registered only when fleet.json lists them under registrations.
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=lib.sh
source ./lib.sh
"$INFRA/scripts/1-deploy-network.sh" all
"$INFRA/scripts/2-deploy-router.sh"
"$INFRA/scripts/3-deploy-fleet.sh" all
for key in $(fleet keys); do
  eval "$(fleet region "$key")"
  if [[ "$LINK_NEEDED" == yes ]]; then "$INFRA/scripts/4-register-asg.sh" "$key"; fi
done
say "all layers done"
