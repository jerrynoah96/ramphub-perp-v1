#!/usr/bin/env bash
# Everything for a local demo: validator with the simulated-venue program,
# control API, crank, indexer and the web app.
#
#   scripts/dev-local.sh            # then open http://localhost:3000
#
# Needs the stub build (scripts/test-program.sh) and the pinned Agave release
# (scripts/install-solana.sh). Ports: RPC 8899, control 8788, indexer 8787,
# web 3000. State lives in .localnet/ and is reset on every start. Ctrl-C
# stops everything.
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

if [ ! -f target/deploy-stub/ramphub_perp.so ]; then
  echo "building the stub-venue program (scripts/test-program.sh builds it too)..."
  cargo-build-sbf --manifest-path programs/ramphub-perp/Cargo.toml \
    --features stub-venue --sbf-out-dir target/deploy-stub
fi

rm -rf "$state" && mkdir -p "$logs"
(cd apps/localnet && exec pnpm exec tsx src/cli.ts up --noise "${LOCALNET_NOISE_BPS:-3}") >"$logs/localnet.log" 2>&1 &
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

(cd apps/crank && exec pnpm exec tsx src/main.ts --rpc http://127.0.0.1:8899 \
  --keypair "$state/crank.json" --venue stub --state-updates all --interval 1500) \
  >"$logs/crank.log" 2>&1 &
pids+=($!)
(cd apps/indexer && exec pnpm exec tsx src/main.ts --rpc http://127.0.0.1:8899 \
  --db "$state/indexer.sqlite" --interval 1500) >"$logs/indexer.log" 2>&1 &
pids+=($!)

echo "crank, indexer and web app starting; logs in .localnet/logs/"
echo "open http://localhost:3000 (use the Test controls to fund your wallet and move prices)"
(cd apps/web && exec pnpm exec next dev --port 3000) &
pids+=($!)
wait
