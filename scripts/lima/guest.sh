# shellcheck shell=bash
# Sourced by the login scripts: which Linux machine they talk to. `--cloud` is the one of
# scripts/cloud/fcktory-cloud.sh; without it, the fck-sandbox VM on this Mac.
#   guest_up            starts it when it is off
#   guest <argv...>     runs a command there, with this shell's stdin and stdout
#   $BUSY               goes before the command: the cloud machine is not turned off while it runs
CLOUD=$(cd "$(dirname "${BASH_SOURCE[0]}")/../cloud" && pwd)/fcktory-cloud.sh
if [ "${GUEST:-}" = cloud ]; then
  BUSY=fck-busy
  guest_up() { "$CLOUD" up; }
  guest() { "$CLOUD" on "$(printf '%q ' "$@")"; }
else
  BUSY=
  guest_up() {
    [ "$(limactl list --format '{{.Status}}' fck-sandbox 2>/dev/null)" = Running ] ||
      limactl start --tty=false fck-sandbox >/dev/null 2>&1
  }
  guest() { limactl shell --workdir /tmp fck-sandbox -- "$@"; }
fi
step() { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
ok() { printf '\033[1;32m%s\033[0m\n' "$*"; }
ng() { printf '\033[1;31m%s\033[0m\n' "$*"; }
