#!/bin/bash
# share.sh <copies> <verify arguments>: on the rented machine, `verify` in ~/run/1, or its shares in
# ~/run/1 to ~/run/<copies> side by side, once the gates that say the same in each have passed
# Before a diff, the models that the change can reach are checked; before a cold, all of them
# (scripts/check-models.ts). Their verdict is their own: ~/out/models.log and models.done.
# The same environment every time: mutator runs a test's mutants again when a variable that the test
# hands to a child has changed, and each login gives XDG_SESSION_ID a new number.
# FCK_SEATBELT_STAND_IN: the Mac-only tests of the wiring run here too, on the stand-in that
# `mutate.sh` puts there.
[ -n "${FCK_SEATBELT_STAND_IN:-}" ] || exec env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" SHELL=/bin/bash \
  LANG=C.UTF-8 PATH=/opt/node/bin:/usr/bin:/bin XDG_RUNTIME_DIR="/run/user/$(id -u)" FCK_SEATBELT_STAND_IN=1 bash "$0" "$@"
copies=$1; shift
one() { # <copy> <log> <verify arguments>
  cd ~/run/"$1" || return 1; export TMPDIR=$HOME/run/tmp-$1; mkdir -p "$TMPDIR"
  local log=$2; shift 2
  node scripts/verify.ts "$@" > ~/out/"$log".log 2>&1; local code=$?; echo "exit $code" > ~/out/"$log".done; return $code
}
# Alone, before the mutants load the machine: a check that runs out of time has no answer.
models() { # <check-models arguments>
  (cd ~/run/1 && { node scripts/check-models.ts "$@" > ~/out/models.log 2>&1; echo "exit $?" > ~/out/models.done; rm -rf models/.out; })
}
if [ "$copies" -eq 1 ]; then
  # `diff --base <commit>`: the base is the third word.
  [ "$1" != diff ] || models --changed "$3"
  one 1 1 "$@"; exit
fi
one 1 fast fast || exit
[ "$1" != cold ] || models
for i in $(seq "$copies"); do
  (
    cd ~/run/"$i" || exit 1
    # Side by side, healthy tests pass their limits: four times as long, in this copy only. A test's
    # own limit is its last argument, alone on its line or after the end of its body.
    sed -i 's/30_000/120_000/' vite.config.ts
    find test -name '*.ts' -exec perl -pi -e 's/^(\s*(?:\},\s*)?)(\d+)_000(?=,?(?:\s*\);)?$)/$1 . $2 * 4 . "_000"/e' {} +
    VERIFY_COLD_SHARE=$i/$copies one "$i" "$i" "$@"
  ) &
done
wait
