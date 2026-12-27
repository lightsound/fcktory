#!/bin/bash
# Creates (or recreates with --recreate) the fck-sandbox Lima VM with only this worktree mounted.
set -euo pipefail
name=fck-sandbox
here=$(cd "$(dirname "$0")" && pwd)
worktree=$(cd "$here/../.." && pwd)
if [[ ${1:-} == --recreate ]]; then
  limactl delete --force "$name" 2>/dev/null || true
fi
limactl create --tty=false --name="$name" \
  --set ".mounts[0].location = \"$worktree\"" \
  "$here/fck-sandbox.yaml"
limactl start --tty=false "$name"
