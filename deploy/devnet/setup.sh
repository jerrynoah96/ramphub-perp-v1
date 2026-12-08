#!/usr/bin/env bash
# The devnet demo (D-058): the program built with the simulated venue
# (--features devnet-demo, its own program id), deployed to devnet, with its
# config, test USDC and stub markets, written to config/devnet-demo.json.
#
#   deploy/devnet/setup.sh                      # devnet
#   deploy/devnet/setup.sh --rpc http://127.0.0.1:8899 --use-rpc --out <file>   # rehearsal
#
# Keys (throwaway, git-ignored) in keys/devnet/: deployer.json (pays, upgrade
# authority, config admin), operator.json (sets prices, mints test USDC, funds
# visitors; runs in the control service), crank.json (the crank's fee payer),
# program.json (the program id, DEVNET_DEMO_ID in programs/ramphub-perp/src/lib.rs).
# Re-running redeploys the program (an upgrade) and skips the parts already done.
set -euo pipefail
repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
# shellcheck source=scripts/env.sh
source scripts/env.sh

rpc="https://api.devnet.solana.com"
out="config/devnet-demo.json"
operator_sol="2"
crank_sol="0.3"
use_rpc=""
while [ $# -gt 0 ]; do
  case "$1" in
    --rpc) rpc="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --operator-sol) operator_sol="$2"; shift 2 ;;
    --crank-sol) crank_sol="$2"; shift 2 ;;
    --use-rpc) use_rpc=1; shift ;;
    -h | --help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
case "$rpc" in *mainnet*) echo "the simulated venue never goes on mainnet" >&2; exit 1 ;; esac

keys="keys/devnet"
mkdir -p "$keys"
for k in deployer operator crank program; do
  [ -f "$keys/$k.json" ] || solana-keygen new --no-bip39-passphrase --silent -o "$keys/$k.json" >/dev/null
done
pub() { solana-keygen pubkey "$keys/$1.json"; }
program_id="$(pub program)"
declared="$(perl -ne 'print $1 if /DEVNET_DEMO_ID: &str = "([^"]+)"/' programs/ramphub-perp/src/lib.rs)"
[ "$program_id" = "$declared" ] || {
  echo "keys/devnet/program.json is $program_id but DEVNET_DEMO_ID is $declared" >&2
  exit 1
}
sol() { solana --url "$rpc" --keypair "$keys/deployer.json" "$@"; }

echo "deployer $(pub deployer): $(sol balance "$(pub deployer)")"
echo "== build (devnet-demo)"
# SBPF v3: devnet refuses to deploy or upgrade v0, v1 and v2 programs since
# epoch 1224 (SIMD-0500).
cargo-build-sbf --manifest-path programs/ramphub-perp/Cargo.toml \
  --features devnet-demo --arch v3 --sbf-out-dir target/deploy-devnet
so="target/deploy-devnet/ramphub_perp.so"

echo "== deploy $program_id"
# The upload goes through a buffer with a saved keypair, so an interrupted run
# resumes it on the next run instead of starting over. Writes go straight to
# the validators by default: the public devnet RPC rate-limits sends so
# hard that sending through it (--use-rpc, for a local validator) takes hours.
[ -f "$keys/buffer.json" ] || solana-keygen new --no-bip39-passphrase --silent -o "$keys/buffer.json" >/dev/null
sol program deploy "$so" --program-id "$keys/program.json" --buffer "$keys/buffer.json" \
  --upgrade-authority "$keys/deployer.json" --max-sign-attempts 50 ${use_rpc:+--use-rpc}
# A finished deploy closes the buffer; a fresh key next time.
rm -f "$keys/buffer.json"

top_up() {
  local who="$1" want="$2" have
  have="$(sol balance "$(pub "$who")" | awk '{print $1}')"
  if awk -v h="$have" -v w="$want" 'BEGIN { exit !(h < w) }'; then
    sol transfer --allow-unfunded-recipient "$(pub "$who")" \
      "$(awk -v h="$have" -v w="$want" 'BEGIN { printf "%.4f", w - h }')" >/dev/null
  fi
  echo "$who $(pub "$who"): $(sol balance "$(pub "$who")")"
}
echo "== fund the operator and the crank"
top_up operator "$operator_sol"
top_up crank "$crank_sol"

if [ -f "$out" ]; then
  echo "== $out exists: config, test USDC and markets are already set up"
else
  echo "== bootstrap -> $out"
  pnpm --silent --filter @ramphub-perp/localnet exec tsx src/cli.ts bootstrap \
    --rpc "$rpc" --admin "$repo_root/$keys/deployer.json" \
    --operator "$repo_root/$keys/operator.json" --program-id "$program_id" \
    --out "$(cd "$(dirname "$out")" && pwd)/$(basename "$out")" --cluster devnet
fi
echo "deployer left: $(sol balance "$(pub deployer)")"
