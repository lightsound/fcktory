#!/bin/bash
# Run each minute by fck-idle.timer: turns the machine off after FCK_IDLE_MINUTES (10) in a row with
# nobody connected over SSH and nothing holding the lock of busy.sh. Minutes are counted, not read off
# a clock: the clock jumps when a suspended machine goes on. What cannot be told counts as in use;
# the machine's --max-run-duration is what stops it then.
set -uo pipefail
dir=${FCK_IDLE_DIR:-/run/fck-cloud}
. "$(dirname "$0")/closing.sh"
in_use() {
  local peers
  peers=$(ss -Htn state established '( sport = :22 )') || return 0
  [ -n "$peers" ]
}
exec 8>> "$dir/closing" 9<> "$dir/busy" || exit 1
flock --exclusive --nonblock 8 || exit 0 # somebody is turning it off this moment
if [ -e "$dir/closed" ]; then
  if turning_off; then exit 0; fi
  echo "the machine was to turn off and did not: it takes work again"
  rm -f "$dir/closed"
fi
# Held until this ends: no work comes in between the look and `closed`.
if ! flock --exclusive --nonblock 9 || in_use; then
  echo 0 > "$dir/idle"
  exit
fi
idle=$(($(cat "$dir/idle" 2>/dev/null || echo 0) + 1))
echo "$idle" > "$dir/idle"
[ "$idle" -ge "${FCK_IDLE_MINUTES:-10}" ] || exit 0
echo "idle for $idle minutes: turning off"
turn_off
