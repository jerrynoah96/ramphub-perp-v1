#!/usr/bin/env bash
# Builds the stub-venue program for SBF and runs every program test against it.
# The stub build goes to target/deploy-stub so it can never be mistaken for the
# deployable target/deploy/ramphub_perp.so.
set -euo pipefail
repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
# shellcheck source=scripts/env.sh
source scripts/env.sh
cargo-build-sbf --manifest-path programs/ramphub-perp/Cargo.toml \
  --features stub-venue --sbf-out-dir target/deploy-stub
cargo test -p ramphub-perp --features stub-venue "$@"
