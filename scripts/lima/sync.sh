#!/bin/bash
# Copies this worktree (without node_modules, .git and .mutator) into the
# fck-sandbox VM at $1 as fck-control. The VM mounts only the worktree it was
# created from, so other worktrees reach it this way instead of /mnt/fcktory.
set -euo pipefail
dest=$1
repo=$(cd "$(dirname "$0")/../.." && pwd)
COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -C "$repo" --exclude ./node_modules --exclude ./.git --exclude ./.mutator -cf - . |
  limactl shell --workdir /tmp fck-sandbox -- sudo -u fck-control -H bash -euo pipefail -c '
    stage=$(mktemp -d /srv/fck/stage.XXXXXX)
    tar -xf - -C "$stage"
    mkdir -p "$1"
    rsync -a --delete --exclude node_modules "$stage"/ "$1"/
    rm -rf "$stage"
  ' sync "$dest"
