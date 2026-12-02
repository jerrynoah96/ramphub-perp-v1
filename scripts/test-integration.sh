#!/usr/bin/env bash
# Runs the program against the real Phoenix Eternal, Ember and Hawkeye
# binaries on the Rise LiteSVM localnet fixture.
#
# The protocol binaries are dumped from Solana mainnet by
# phoenix-rise-litesvm-test and cached in .phoenix-bpf/ (git-ignored) for 24
# hours. Set PHOENIX_MAINNET_RPC_URL to use your own RPC; the default is
# https://api.mainnet-beta.solana.com. Alternatively point
# RISE_SDK_LOCALNET_ETERNAL_SO, RISE_SDK_LOCALNET_EMBER_SO and
# RISE_SDK_LOCALNET_HAWKEYE_SO at local .so files and set
# PHOENIX_MAINNET_BPF_PROGRAMS=0.
#
# Read-only: nothing is sent to mainnet; only program accounts are fetched.
set -euo pipefail
repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
# shellcheck source=scripts/env.sh
source scripts/env.sh

export PHOENIX_MAINNET_BPF_PROGRAMS="${PHOENIX_MAINNET_BPF_PROGRAMS:-1}"
export PHOENIX_MAINNET_BPF_PROGRAM_CACHE_DIR="${PHOENIX_MAINNET_BPF_PROGRAM_CACHE_DIR:-$repo_root/.phoenix-bpf}"
# Fail instead of skipping when the protocol binaries cannot be loaded.
export RISE_SDK_LOCALNET_REQUIRE_PROGRAMS=1

cargo-build-sbf --manifest-path programs/ramphub-perp/Cargo.toml \
  --sbf-out-dir target/deploy
cargo test -p ramphub-perp --lib
for suite in phoenix_probe phoenix_integration phoenix_markets phoenix_flight phoenix_audit phoenix_limit_partial; do
  cargo test -p ramphub-perp --test "$suite" "$@" -- --test-threads=1
done
