#!/usr/bin/env bash
# Installs the repository git hooks and a pinned, checksum-verified gitleaks.
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
gitleaks_version="8.30.1"

git -C "$repo_root" config core.hooksPath .githooks
chmod +x "$repo_root"/.githooks/*

if [ -x "$repo_root/.tools/bin/gitleaks" ]; then
  echo "gitleaks already installed at .tools/bin/gitleaks"
  echo "git hooks installed"
  exit 0
fi

case "$(uname -s)" in
  Linux) os="linux" ;;
  Darwin) os="darwin" ;;
  *) echo "unsupported OS $(uname -s); install gitleaks manually" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch="x64" ;;
  arm64 | aarch64) arch="arm64" ;;
  *) echo "unsupported arch $(uname -m); install gitleaks manually" >&2; exit 1 ;;
esac

# Published checksums from gitleaks_8.30.1_checksums.txt.
case "${os}_${arch}" in
  linux_x64) sha="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb" ;;
  linux_arm64) sha="e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080" ;;
  darwin_x64) sha="dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709" ;;
  darwin_arm64) sha="b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5" ;;
esac

tarball="gitleaks_${gitleaks_version}_${os}_${arch}.tar.gz"
url="https://github.com/gitleaks/gitleaks/releases/download/v${gitleaks_version}/${tarball}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

curl -sSfL "$url" -o "$tmp/$tarball"
actual="$( (sha256sum "$tmp/$tarball" 2>/dev/null || shasum -a 256 "$tmp/$tarball") | awk '{print $1}')"
if [ "$actual" != "$sha" ]; then
  echo "gitleaks checksum mismatch: expected $sha got $actual" >&2
  exit 1
fi

mkdir -p "$repo_root/.tools/bin"
tar -xzf "$tmp/$tarball" -C "$tmp" gitleaks
mv "$tmp/gitleaks" "$repo_root/.tools/bin/gitleaks"
chmod +x "$repo_root/.tools/bin/gitleaks"
echo "installed gitleaks ${gitleaks_version} to .tools/bin/gitleaks"
echo "git hooks installed"
