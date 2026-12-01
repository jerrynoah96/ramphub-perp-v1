#!/usr/bin/env bash
# Point the program at the Ramphub Perp Flight builder once Ellipsis Labs
# has registered it (BLOCKERS.md B-003):
#
#   1. fill config.flightBuilderAuthority, config.flightBuilderTraderAccount,
#      config.flightFeeBps (at most 10) and set config.flightEnabled in
#      config/<cluster>.json;
#   2. run: scripts/admin/configure-flight.sh <cluster> [--send]
#
# RAMPHUB_ADMIN_KEYPAIR is the program config admin, FLIGHT_BUILDER_KEYPAIR
# the builder authority. Without --send both steps are only simulated.
set -euo pipefail
repo_root="$(git rev-parse --show-toplevel)"
cluster="${1:?usage: configure-flight.sh <cluster> [--send]}"
shift
config="$repo_root/config/$cluster.json"
: "${RAMPHUB_ADMIN_KEYPAIR:?set RAMPHUB_ADMIN_KEYPAIR to the config admin keypair file}"
: "${FLIGHT_BUILDER_KEYPAIR:?set FLIGHT_BUILDER_KEYPAIR to the Flight builder authority keypair file}"

admin() { pnpm --silent --dir "$repo_root/apps/admin" exec tsx src/cli.ts "$@"; }

# The builder lets the program's onboarder PDA co-sign Flight onboarding,
# then the program routes orders through the builder with the configured fee.
admin set-onboarder --config "$config" --keypair "$FLIGHT_BUILDER_KEYPAIR" "$@"
admin update-config --config "$config" --keypair "$RAMPHUB_ADMIN_KEYPAIR" "$@"
