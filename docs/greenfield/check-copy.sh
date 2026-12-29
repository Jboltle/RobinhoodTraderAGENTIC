#!/usr/bin/env bash
# Copies copy-list.txt into an empty folder outside this repo, applies
# first-commit.patch, then runs what .github/workflows/test.yml runs.
# Needs Node 24, Bun and access to GitHub. Usage: docs/greenfield/check-copy.sh [empty-folder]
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
target=${1:-$(mktemp -d)}
mkdir -p "$target"
target=$(cd "$target" && pwd)
if [ -n "$(ls -A "$target")" ]; then
  echo "$target is not empty" >&2
  exit 1
fi

cd "$here/../.."
grep -Ev '^(#|$|pr:)' "$here/copy-list.txt" |
  xargs git ls-files -z --error-unmatch -- |
  tar --null -T - -cf - |
  tar -xf - -C "$target"

while read -r pr path; do
  git fetch -q https://github.com/Jboltle/RobinhoodTraderAGENTIC.git "pull/${pr#pr:}/head"
  mkdir -p "$target/$(dirname "$path")"
  git show "FETCH_HEAD:$path" > "$target/$path"
done < <(grep '^pr:' "$here/copy-list.txt")

cd "$target"
git apply "$here/first-commit.patch"

(cd server && npm ci && npm run typecheck && npm test && npm run env:audit)
(cd client && bun install --frozen-lockfile && bun run typecheck && bun run test)

echo "Copy passes: $target"
