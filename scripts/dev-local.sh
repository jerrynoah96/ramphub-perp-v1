#!/usr/bin/env bash
# Everything for a local demo: a validator running a local Phoenix exchange
# (Phoenix's real mainnet programs, mirrored from Phoenix's live market),
# control API, crank, indexer and the web app.
#
#   scripts/dev-local.sh                       # then open http://localhost:3000
#   LOCALNET_VENUE=stub scripts/dev-local.sh   # the simulated venue instead
#
# Needs the pinned Agave release (scripts/install-solana.sh) and network
# access (the Phoenix binaries are fetched from mainnet and cached in
# .phoenix-bpf/; live prices come from perp-api.phoenix.trade). Ports: RPC
# 8899, control 8788, indexer 8787, web 3000. State lives in .localnet/ and is
# reset on every start. Ctrl-C stops everything.
set -euo pipefail
repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
# shellcheck source=scripts/env.sh
source scripts/env.sh

state="$repo_root/.localnet"
logs="$state/logs"
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

venue="${LOCALNET_VENUE:-phoenix}"
if [ "$venue" = phoenix ]; then
  if [ ! -f target/deploy/ramphub_perp.so ]; then
    echo "building the program..."
    cargo-build-sbf --manifest-path programs/ramphub-perp/Cargo.toml --sbf-out-dir target/deploy
  fi
  if [ ! -x target/release/phoenix-localnet ] && [ ! -x target/debug/phoenix-localnet ]; then
    echo "building phoenix-localnet..."
    cargo build -p ramphub-phoenix-localnet
  fi
elif [ ! -f target/deploy-stub/ramphub_perp.so ]; then
  echo "building the stub-venue program (scripts/test-program.sh builds it too)..."
  cargo-build-sbf --manifest-path programs/ramphub-perp/Cargo.toml \
    --features stub-venue --sbf-out-dir target/deploy-stub
fi

rm -rf "$state" && mkdir -p "$logs"
(cd apps/localnet && exec pnpm exec tsx src/cli.ts up --venue "$venue" --live) >"$logs/localnet.log" 2>&1 &
pids+=($!)
echo -n "starting the local cluster"
until grep -q '"event":"ready"' "$logs/localnet.log" 2>/dev/null; do
  if grep -q '"event":"fatal"' "$logs/localnet.log" 2>/dev/null; then
    echo; cat "$logs/localnet.log"; exit 1
  fi
  echo -n "."; sleep 1
done
echo " ready"

# The crank operator's own throwaway key, funded from the local faucet.
solana-keygen new --no-bip39-passphrase --silent --force -o "$state/crank.json" >/dev/null
crank_address="$(solana-keygen pubkey "$state/crank.json")"
curl -sf -X POST http://127.0.0.1:8788/fund -d "{\"wallet\":\"$crank_address\",\"sol\":5,\"usdc\":1}" >/dev/null

crank_venue=(--venue stub)
if [ "$venue" = phoenix ]; then
  lookup_table="$(node -e 'console.log(require(process.argv[1]).lookupTable ?? "")' "$state/deployment.json")"
  crank_venue=(--venue phoenix --exchange "$state/exchange.json" --lookup-tables "$lookup_table")
fi
(cd apps/crank && exec pnpm exec tsx src/main.ts --rpc http://127.0.0.1:8899 \
  --keypair "$state/crank.json" "${crank_venue[@]}" --state-updates all --interval 1500) \
  >"$logs/crank.log" 2>&1 &
pids+=($!)
(cd apps/indexer && exec pnpm exec tsx src/main.ts --rpc http://127.0.0.1:8899 \
  --db "$state/indexer.sqlite" --interval 1500) >"$logs/indexer.log" 2>&1 &
pids+=($!)

echo "crank, indexer and web app starting; logs in .localnet/logs/"
echo "open http://localhost:3000 (wallet menu > Add funds for test money; move prices with POST :8788/price)"
(cd apps/web && exec pnpm exec next dev --port 3000) &
pids+=($!)
wait
