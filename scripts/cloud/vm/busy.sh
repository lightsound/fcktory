#!/bin/bash
# fck-busy <command...>: the machine stays on for as long as the command runs. The system drops the
# lock with the last process that has it, so a crash leaves no mark behind. Once the machine is being
# turned off nothing more is taken: 75, try again when it is up (docs/design/cloud-vm.md §3).
dir=${FCK_IDLE_DIR:-/run/fck-cloud}
exec 9< "$dir/busy" || exit 1
# Who turns the machine off has the lock while it looks, and leaves `closed` before it lets go.
if ! flock --shared --timeout 5 9 || [ -e "$dir/closed" ]; then
  echo "the machine is turning off" >&2
  exit 75
fi
exec "$@"
