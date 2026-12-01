#!/usr/bin/env bash
# Point every reference to the program id at the pubkey of a keypair file.
# Usage: scripts/set-program-id.sh keys/ramphub_perp-keypair.json
set -euo pipefail
repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
keypair="${1:?usage: set-program-id.sh <keypair.json>}"
new_id="$(solana-keygen pubkey "$keypair")"
old_id="$(grep -oP 'declare_id!\("\K[^"]+' programs/ramphub-perp/src/lib.rs)"
if [[ "$old_id" == "$new_id" ]]; then
  echo "program id already $new_id"
  exit 0
fi
git grep -l "$old_id" | xargs sed -i "s/$old_id/$new_id/g"
echo "program id $old_id -> $new_id"
echo "rebuild: cargo-build-sbf --manifest-path programs/ramphub-perp/Cargo.toml"
