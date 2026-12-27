#!/bin/bash
# receive.sh <sha> < <git bundle>: puts this version of fcktory beside the others, as fck-control, and
# makes it the `fcktory` command. A version stays while a file in uses/ (pin.sh) names it (one per plan that is
# not done and received); of the others the newest three do.
set -euo pipefail
sha=${1:?a commit}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "not a commit: $sha" >&2; exit 1; }
root=${FCK_CODE_DIR:-/srv/fck/fcktory}
mkdir -p "$root"
cd "$root"
exec 8> .lock
flock --exclusive --timeout 300 8
rm -rf .new.* # of one that was cut off: the lock is ours
new=$(mktemp -d .new.XXXXXX)
trap 'rm -rf "$root/$new"' EXIT
cat > "$new/bundle"
if [ ! -d "$sha" ]; then
  git init -q "$new/tree"
  git -C "$new/tree" fetch -q ../bundle HEAD:refs/heads/sent refs/remotes/origin/main:refs/remotes/origin/main
  git -C "$new/tree" checkout -q sent
  [ "$(git -C "$new/tree" rev-parse HEAD)" = "$sha" ]
  (cd "$new/tree" && pnpm install --frozen-lockfile --reporter=silent)
  mv "$new/tree" "$sha"
fi
touch "$sha"
ln -s "$sha" "$new/current"
perl -e 'rename $ARGV[0], $ARGV[1] or die "current: $!"' "$new/current" current # in one step
# Nothing is removed when it cannot be read what is in use. pin.sh waits for the lock meanwhile.
used=''
if [ -z "$(ls -A uses 2>/dev/null)" ] || used=$(cat uses/*); then
  ls -t | { grep -xE '[0-9a-f]{40}' || true; } | tail -n +4 | while read -r old; do
    grep -qxF "$old" <<< "$used" || rm -rf "${old:?}"
  done
else
  echo "cannot tell which versions are in use: none was removed" >&2
fi
git -C current log --oneline -1
