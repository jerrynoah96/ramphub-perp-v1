#!/usr/bin/env bash
# Point every reference to the program id at the pubkey of a keypair file,
# then regenerate the codec vectors (they hold addresses derived from it).
# Usage: scripts/set-program-id.sh keys/ramphub_perp-keypair.json
# Works with the BSD tools on macOS and the GNU ones on Linux.
set -euo pipefail
repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
# shellcheck source=scripts/env.sh
source scripts/env.sh
keypair="${1:?usage: set-program-id.sh <keypair.json>}"
new_id="$(solana-keygen pubkey "$keypair")"
old_id="$(perl -ne 'print $1 if /declare_id!\("([^"]+)"\)/' programs/ramphub-perp/src/lib.rs)"
[ -n "$old_id" ] || { echo "declare_id! not found in programs/ramphub-perp/src/lib.rs" >&2; exit 1; }
if [[ "$old_id" == "$new_id" ]]; then
  echo "program id already $new_id"
  exit 0
fi
git grep -lz -F "$old_id" | xargs -0 perl -pi -e "s/\Q$old_id\E/$new_id/g"
UPDATE_VECTORS=1 cargo test -q -p ramphub-perp --test codec_vectors >/dev/null
echo "program id $old_id -> $new_id (codec vectors regenerated)"
echo "next: scripts/test-program.sh && pnpm -r test, then commit"
