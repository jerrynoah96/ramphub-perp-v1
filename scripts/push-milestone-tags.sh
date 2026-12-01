#!/usr/bin/env bash
# Recreates the annotated milestone tags listed in scripts/milestone-tags.tsv
# (tag, commit, message) and pushes them. Safe to re-run: existing tags that
# already point at the right commit are left alone.
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
git fetch --quiet origin

while IFS=$'\t' read -r tag commit message; do
  [[ -z "$tag" || "$tag" == \#* ]] && continue
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
    existing="$(git rev-list -n1 "$tag")"
    if [[ "$existing" != "$commit" ]]; then
      echo "tag $tag exists at $existing, expected $commit; fix manually" >&2
      exit 1
    fi
  else
    git tag -a "$tag" "$commit" -m "$message"
    echo "created $tag -> $commit"
  fi
done < scripts/milestone-tags.tsv

git push origin --tags
