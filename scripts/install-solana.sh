#!/usr/bin/env bash
# Installs the pinned Agave release (cargo-build-sbf, solana-test-validator,
# solana CLI) into .tools/solana-release without touching a global Solana
# install. The test scripts put .tools/solana-release/bin first on PATH when it
# exists. See DECISIONS.md D-002 for why this version.
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
version="4.2.2"
dest="$repo_root/.tools/solana-release"

if [ -x "$dest/bin/cargo-build-sbf" ] && "$dest/bin/solana" --version 2>/dev/null | grep -q "$version"; then
  echo "Agave $version already installed at .tools/solana-release"
  exit 0
fi

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target="x86_64-unknown-linux-gnu" ;;
  Darwin-x86_64) target="x86_64-apple-darwin" ;;
  Darwin-arm64) target="aarch64-apple-darwin" ;;
  *) echo "no Agave $version release for $(uname -s) $(uname -m); install it manually" >&2; exit 1 ;;
esac

# Published digests of the v4.2.2 release assets on GitHub.
case "$target" in
  x86_64-unknown-linux-gnu) sha="5fc8684f7430038105fde953d4308ed56addf627f658daa61709f345448247ee" ;;
  x86_64-apple-darwin) sha="652128a8e35ad918483474d28415ae3f8de717cc23ac94f19a5b90188481826f" ;;
  aarch64-apple-darwin) sha="580bb4bcdb439756645a83d856964a8d7b700512356ada819ad89a40bd76bca4" ;;
esac

tarball="solana-release-${target}.tar.bz2"
url="https://github.com/anza-xyz/agave/releases/download/v${version}/${tarball}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

curl -sSfL "$url" -o "$tmp/$tarball"
actual="$( (sha256sum "$tmp/$tarball" 2>/dev/null || shasum -a 256 "$tmp/$tarball") | awk '{print $1}')"
if [ "$actual" != "$sha" ]; then
  echo "Agave checksum mismatch: expected $sha got $actual" >&2
  exit 1
fi

mkdir -p "$repo_root/.tools"
rm -rf "$dest"
tar -xjf "$tmp/$tarball" -C "$repo_root/.tools"
echo "installed Agave $version to .tools/solana-release"
echo "platform-tools are fetched on the first cargo-build-sbf run"
