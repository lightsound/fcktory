#!/bin/bash
# Installs the unmodified codex CLI for AI Boxes (docs/design/m4-adapters.md §4). Run as root in the
# Linux machine; idempotent. The npm platform package, checked against the integrity pinned below;
# all of package/vendor/<triple>/ is kept, since bin/codex alone is not enough.
set -euo pipefail

VERSION=0.179.0 # CODEX_VERSION of src/sandbox/codex/policy.ts
INTEGRITY_ARM64="sha512-lC8ru79BqsM45MgS5GD7oRYKucRp7KrKrSPkk9WMecOZPJ2M9HQc/RAHn7kujvevS5UDQG1d+eBAExAvL9jTzg=="
INTEGRITY_X64="sha512-4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA=="

case $(uname -m) in
  aarch64) arch=arm64 integrity=$INTEGRITY_ARM64 ;;
  x86_64) arch=x64 integrity=$INTEGRITY_X64 ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
esac
. "$(dirname "$0")/npm-package.sh"

prefix=/opt/fck/vendors/codex
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
version() { HOME=$work "$prefix/bin/codex" --version; } # it leaves a .codex in its HOME
if [[ $(version 2>/dev/null || true) != "codex-cli $VERSION" ]]; then
  npm_package @openai/codex "$VERSION-linux-$arch" "$integrity" "$work"
  triple=("$work"/package/vendor/*/)
  [[ ${#triple[@]} = 1 && -x ${triple[0]}bin/codex ]] || { echo "unexpected layout" >&2; exit 1; }
  install -d -o root -g root -m 0755 /opt/fck/vendors
  rm -rf "$prefix.new"
  cp -R "${triple[0]}" "$prefix.new"
  chown -R root:root "$prefix.new"
  chmod -R u=rwX,go=rX "$prefix.new"
  # The old one goes only when the new one is in its place. A box that starts between the two moves
  # finds none and fails; on the cloud machine setup.sh lets no work begin meanwhile.
  rm -rf "$prefix.old"
  [[ ! -e $prefix ]] || mv "$prefix" "$prefix.old"
  mv "$prefix.new" "$prefix" || { mv "$prefix.old" "$prefix"; exit 1; }
  rm -rf "$prefix.old"
fi
# The factory's own HOME for it is made by provision.sh; its login by scripts/lima/codex-login.sh.
version
