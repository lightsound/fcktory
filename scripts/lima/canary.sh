#!/bin/bash
# Runs the M0b claude -p canary inside the fck-sandbox VM as fck-control (it spends real
# subscription quota unless FCK_CANARY_FAKE=1). Leaves the VM running. The report is
# printed and kept as /srv/fck/canary-*/report.json in the VM.
set -euo pipefail
name=fck-sandbox
fake=${FCK_CANARY_FAKE:-0}
model=${FCK_CANARY_MODEL:-claude-haiku-5-5}
limactl start --tty=false "$name" >/dev/null 2>&1 || true
"$(dirname "$0")/sync.sh" /srv/fck/canary-src
limactl shell --workdir /tmp "$name" -- sudo -u fck-control -H env FCK_CANARY_FAKE="$fake" FCK_CANARY_MODEL="$model" FCK_CANARY_PROBE="${FCK_CANARY_PROBE:-}" FCK_CANARY_SCRUB="${FCK_CANARY_SCRUB:-}" bash -euo pipefail -c '
  export PATH=/opt/fck/node/bin:/usr/bin:/bin
  cd /srv/fck/canary-src
  npx -y pnpm@12.30.1 install --frozen-lockfile --reporter=silent
  FCK_CANARY=claude node_modules/.bin/vitest run test/sandbox/claude-canary.it.test.ts --reporter=verbose
'
