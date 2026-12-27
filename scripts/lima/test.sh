#!/bin/bash
# Runs the LinuxBwrapDriver conformance suite inside the fck-sandbox VM as fck-control.
# This worktree is copied onto the VM's ext4 disk (sync.sh) and installed there, because node_modules needs Linux binaries. Stops the VM afterwards
# unless --keep is given.
set -euo pipefail
name=fck-sandbox
keep=false
[[ ${1:-} == --keep ]] && keep=true
limactl start --tty=false "$name" >/dev/null 2>&1 || true
here=$(dirname "$0")
limactl shell --workdir /tmp "$name" -- sudo bash -s < "$here/provision.sh" >/dev/null
"$here/sync.sh" /srv/fck/src
limactl shell --workdir /tmp "$name" -- sudo -u fck-control -H bash -euo pipefail -c '
  export PATH=/opt/fck/node/bin:/usr/bin:/bin
  cd /srv/fck/src
  npx -y pnpm@12.30.1 install --frozen-lockfile --reporter=silent
  FCK_SANDBOX_IT=linux node_modules/.bin/vitest run test/sandbox test/tree test/do/stage4-flow.it.test.ts
'
status=$?
$keep || limactl stop "$name" >/dev/null
exit $status
