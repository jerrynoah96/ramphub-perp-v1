#!/usr/bin/env bash
# Deploys the program and hands it to a Squads multisig (DECISIONS.md D-039).
#
#   scripts/deploy/deploy.sh --config config/<cluster>.json \
#     --program-keypair keys/ramphub_perp-keypair.json \
#     --deployer <keypair paying for the deploy> \
#     --multisig <Squads vault address> [--execute] [--priority-fee <micro-lamports>]
#
# Without --execute nothing is signed or sent: it checks everything it can
# read and prints each step's command. With --execute it runs the steps in
# order, stops at the first failure and can be re-run: finished steps are
# skipped. On mainnet --execute also needs RAMPHUB_MAINNET_DEPLOY set to the
# program id, typed out.
#
# Steps:
#   1. build      verifiable build (solana-verify, Docker) on mainnet; plain
#                 cargo-build-sbf elsewhere unless --verifiable
#   2. deploy     solana program deploy, the deployer as upgrade authority
#   3. check      the on-chain executable hash equals the local build's
#   4. lookup     the venue lookup table (ramphub-admin), saved to the config
#   5. handover   upgrade authority -> the multisig vault
#   6. config     printed for the multisig: init-config with the vault as
#                 admin (Squads: Transaction Builder, import base58 tx)
#   7. done       once the multisig has run step 6: authority and admin are
#                 the vault
#
# PHOENIX_ENV=beta targets Phoenix's beta deployment on mainnet: the program
# is built with --features phoenix-beta and the admin steps use the beta's
# addresses (D-041). It needs its own program id.
#
# The deployer key ends up with no power over the program: it neither
# upgrades it nor administers the config. Nothing here touches user funds.
set -euo pipefail
repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
# shellcheck source=scripts/env.sh
source scripts/env.sh

config="" program_keypair="" deployer="" multisig="" execute=0 verifiable=0 priority_fee=50000
while [ $# -gt 0 ]; do
  case "$1" in
    --config) config="$2"; shift 2 ;;
    --program-keypair) program_keypair="$2"; shift 2 ;;
    --deployer) deployer="$2"; shift 2 ;;
    --multisig) multisig="$2"; shift 2 ;;
    --priority-fee) priority_fee="$2"; shift 2 ;;
    --verifiable) verifiable=1; shift ;;
    --execute) execute=1; shift ;;
    -h | --help) sed -n '2,29p' "$0"; exit 0 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
for name in config program_keypair deployer multisig; do
  [ -n "${!name}" ] || { echo "--${name//_/-} is required (--help)" >&2; exit 2; }
done

config="$(cd "$(dirname "$config")" && pwd)/$(basename "$config")"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  ok  %s\n' "$*"; }
fail() { printf '\033[31m  FAIL %s\033[0m\n' "$*" >&2; exit 1; }
# Run (with --execute) or show a command.
step() {
  printf '  $ %s\n' "$*"
  if [ "$execute" = 1 ]; then "$@"; fi
}
json() { node -e "const c=require(process.argv[1]); const v=$1; process.stdout.write(v==null?'':String(v))" "$config"; }
# Read-only, but the CLI insists on a keypair; the deployer's is used.
program_show() { solana program show "$program_id" --url "$rpc" --keypair "$deployer"; }
# Bytes in a file (BSD wc pads its output with spaces).
size_of() { wc -c <"$1" | tr -d ' '; }
admin() { pnpm --silent --filter @ramphub-perp/admin cli "$@"; }

cluster="$(json c.cluster)"
rpc="$(json c.rpcUrl)"
program_id="$(json c.programId)"
so="target/deploy/ramphub_perp.so"
mainnet=0
[ "$cluster" = "mainnet-beta" ] && mainnet=1 && verifiable=1

features=() verify_features=()
phoenix="production"
if [ "$(printf '%s' "${PHOENIX_ENV:-}" | tr '[:upper:]' '[:lower:]' | tr -d ' ')" = "beta" ]; then
  features=(--features phoenix-beta)
  # solana-verify passes cargo's own arguments after --.
  verify_features=(-- --features phoenix-beta)
  phoenix="beta"
fi

say "Preflight ($cluster, $rpc, Phoenix $phoenix)"
for tool in solana solana-keygen node pnpm; do
  command -v "$tool" >/dev/null || fail "$tool is not on PATH (scripts/install-solana.sh, pnpm install)"
done
declared="$(perl -ne 'print $1 if /declare_id!\("([^"]+)"\)/' programs/ramphub-perp/src/lib.rs)"
key_id="$(solana-keygen pubkey "$program_keypair")"
[ "$key_id" = "$program_id" ] || fail "program keypair is $key_id, $config says $program_id (scripts/set-program-id.sh)"
[ "$declared" = "$program_id" ] || fail "declare_id! is $declared, $config says $program_id"
ok "program id $program_id (keypair, declare_id!, config agree)"
deployer_id="$(solana-keygen pubkey "$deployer")"
[ "$multisig" != "$deployer_id" ] || fail "the multisig must not be the deployer"
(cd apps/admin && node --input-type=module \
  -e "import { address } from '@solana/kit'; address(process.argv[1])" "$multisig") 2>/dev/null ||
  fail "--multisig $multisig is not an address"
# A Squads vault is a system account without data; the multisig account
# itself belongs to the Squads program and can never sign.
vault_owner="$(solana account "$multisig" --url "$rpc" --output json 2>/dev/null |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const a=JSON.parse(s).account;process.stdout.write(a.owner+" "+Buffer.from(a.data[0],"base64").length)}catch{}})' || true)"
case "$vault_owner" in
  "" | "11111111111111111111111111111111 0") ;;
  SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf*)
    fail "$multisig is the Squads multisig account; pass its vault address (Squads: Settings)" ;;
  *) fail "$multisig is owned by ${vault_owner% *}: not a Squads vault" ;;
esac
ok "deployer $deployer_id, multisig vault $multisig"
if [ -f "$so" ]; then
  # The deploy holds the program twice while it runs (buffer + program data).
  rent="$(solana rent "$(size_of "$so")" --lamports | awk '/Rent-exempt minimum/ {print $3}')"
  need=$((2 * rent + 100000000))
  balance="$(solana balance "$deployer_id" --url "$rpc" --lamports | awk '{print $1}')"
  if [ "$balance" -lt "$need" ]; then
    msg="deployer has $balance lamports; the deploy needs about $need (2x rent for $(size_of "$so") bytes + 0.1 SOL fees)"
    [ "$execute" = 1 ] && fail "$msg"
    echo "  note: $msg"
  else
    ok "deployer balance $balance lamports covers about $need"
  fi
fi
if [ "$mainnet" = 1 ]; then
  [ -z "$(git status --porcelain)" ] || fail "uncommitted changes: deploy a commit others can rebuild"
  git branch -r --contains HEAD | grep -q . || fail "HEAD $(git rev-parse --short HEAD) is not on the remote; push it first"
  ok "commit $(git rev-parse --short HEAD) is clean and pushed"
  if [ "$execute" = 1 ] && [ "${RAMPHUB_MAINNET_DEPLOY:-}" != "$program_id" ]; then
    fail "mainnet: set RAMPHUB_MAINNET_DEPLOY=$program_id to confirm"
  fi
fi
if [ "$execute" = 1 ]; then echo "  EXECUTING"; else echo "  dry run: nothing is signed or sent (--execute to run)"; fi

say "1. Build"
if [ "$verifiable" = 1 ]; then
  command -v solana-verify >/dev/null || [ -x .tools/solana-verify/bin/solana-verify ] ||
    fail "solana-verify missing: cargo install solana-verify --version 0.5.2 --locked --root .tools/solana-verify"
  verify_bin="$(command -v solana-verify || echo .tools/solana-verify/bin/solana-verify)"
  step "$verify_bin" build --library-name ramphub_perp \
    --base-image solanafoundation/solana-verifiable-build:4.2.2 ${verify_features[@]+"${verify_features[@]}"}
else
  step cargo-build-sbf --manifest-path programs/ramphub-perp/Cargo.toml --sbf-out-dir target/deploy \
    ${features[@]+"${features[@]}"}
fi
local_hash=""
if [ -f "$so" ]; then
  local_hash="$(shasum -a 256 "$so" | awk '{print $1}')"
  if [ "$execute" = 1 ]; then ok "$so sha256 $local_hash"; else ok "$so sha256 $local_hash (existing build)"; fi
fi

say "2. Deploy"
on_chain="$(program_show 2>/dev/null || true)"
if printf '%s' "$on_chain" | grep -q "ProgramData Address"; then
  ok "already deployed"
  printf '%s\n' "$on_chain" | sed 's/^/      /'
else
  step solana program deploy "$so" --program-id "$program_keypair" \
    --keypair "$deployer" --upgrade-authority "$deployer" --url "$rpc" \
    --with-compute-unit-price "$priority_fee" --max-sign-attempts 60 --use-rpc
fi

say "3. Check the deployed code"
if [ "$execute" = 1 ] || printf '%s' "$on_chain" | grep -q "ProgramData Address"; then
  dump="$(mktemp)"
  trap 'rm -f "$dump"' EXIT
  solana program dump "$program_id" "$dump" --url "$rpc" >/dev/null
  # The program account is padded with zeros past the binary.
  chain_hash="$(head -c "$(size_of "$so")" "$dump" | shasum -a 256 | awk '{print $1}')"
  [ "$chain_hash" = "$local_hash" ] || fail "on-chain code $chain_hash differs from the local build $local_hash"
  ok "on-chain code matches the local build"
else
  echo "  (after the deploy) the on-chain code is compared with $so"
fi

say "4. Lookup table"
table="$(json c.lookupTable)"
if [ -n "$table" ]; then
  ok "lookup table $table (from $config)"
else
  printf '  $ ramphub-admin create-lookup-table --config %s --keypair %s --send\n' "$config" "$deployer"
  if [ "$execute" = 1 ]; then
    out="$(admin create-lookup-table --config "$config" --keypair "$deployer" --send)"
    printf '%s\n' "$out" | sed 's/^/      /'
    table="$(printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=[...s.matchAll(/"lookupTable": "([1-9A-HJ-NP-Za-km-z]+)"/g)];process.stdout.write(m.length?m[m.length-1][1]:"")})')"
    [ -n "$table" ] || fail "no lookup table address in the output"
    node -e 'const f=process.argv[1],t=process.argv[2],fs=require("fs");const c=JSON.parse(fs.readFileSync(f));c.lookupTable=t;fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n")' "$config" "$table"
    ok "lookup table $table saved to $config (commit it)"
  fi
fi

say "5. Hand the upgrade authority to the multisig"
authority="$(printf '%s' "$on_chain" | awk '/^Authority:/ {print $2}')"
if [ "$authority" = "$multisig" ]; then
  ok "upgrade authority is already the multisig"
else
  step solana program set-upgrade-authority "$program_id" \
    --new-upgrade-authority "$multisig" --skip-new-upgrade-authority-signer-check \
    --upgrade-authority "$deployer" --keypair "$deployer" --url "$rpc"
  if [ "$execute" = 1 ]; then
    authority="$(program_show | awk '/^Authority:/ {print $2}')"
    [ "$authority" = "$multisig" ] || fail "upgrade authority is $authority, expected $multisig"
    ok "upgrade authority is the multisig"
  fi
fi

say "6. Config, created by the multisig"
show="$(admin show --config "$config" 2>/dev/null || true)"
admin_now="$(printf '%s' "$show" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).onChain?.admin??"")}catch{}})')"
if [ "$admin_now" = "$multisig" ]; then
  ok "config exists, admin is the multisig"
elif [ -n "$admin_now" ]; then
  fail "config admin is $admin_now, not the multisig"
else
  # The vault pays the config's rent (248 bytes) and the fee.
  config_rent="$(solana rent 248 --lamports | awk '/Rent-exempt minimum/ {print $3}')"
  vault_need=$((config_rent + 5000000))
  vault_balance="$(solana balance "$multisig" --url "$rpc" --lamports | awk '{print $1}')"
  if [ "$vault_balance" -lt "$vault_need" ]; then
    echo "  First send the vault at least $vault_need lamports ($(awk "BEGIN {print $vault_need / 1e9}") SOL):"
    echo "  it pays the config account's rent and the fee. Then re-run this script."
    exit 0
  fi
  echo "  Propose this in Squads (Transaction Builder -> Add instruction -> Import"
  echo "  base58 encoded tx), check the accounts, approve and execute:"
  printf '  $ ramphub-admin init-config --config %s --authority %s\n' "$config" "$multisig"
  if [ "$execute" = 1 ]; then
    admin init-config --config "$config" --authority "$multisig" | sed 's/^/      /'
    echo "  Re-run this script after the multisig has executed it."
  fi
  exit 0
fi

say "7. Done"
ok "program $program_id: upgrade authority and config admin are $multisig"
echo "  Publish the verification once the repository is public (solana-verify"
echo "  verify-from-repo, then export-pda-tx for the multisig; D-039)."
