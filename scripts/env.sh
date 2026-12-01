# Sourced by the build and test scripts: prefer the repository's pinned Agave
# release (scripts/install-solana.sh) over whatever is installed globally.
repo_root="$(git rev-parse --show-toplevel)"
if [ -x "$repo_root/.tools/solana-release/bin/cargo-build-sbf" ]; then
  export PATH="$repo_root/.tools/solana-release/bin:$PATH"
fi
