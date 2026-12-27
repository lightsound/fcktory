#!/bin/bash
# Turns the machine off, as root, and takes no more work from then on. Not while work is going on,
# unless --running: that alone ends with 3. `closed` is in /run, so it is gone when the machine is started again; should the
# power stay on, idle.sh takes it away.
set -uo pipefail
dir=${FCK_IDLE_DIR:-/run/fck-cloud}
. "$(dirname "$0")/closing.sh"
exec 8>> "$dir/closing" 9<> "$dir/busy" || exit 1
flock --exclusive --timeout 30 8 || exit 1
if [ "${1:-}" != --running ] && ! flock --exclusive --nonblock 9; then
  echo "work is going on" >&2
  exit 3
fi
turn_off
