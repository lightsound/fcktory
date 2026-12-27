#!/bin/bash
# Installs the pnpm that fcktory's own packages are installed with, as root; idempotent. The npm
# platform package is one program, checked against the integrity pinned below (2026-12-27); the
# `pnpm` package is only a script that fetches it.
set -euo pipefail

VERSION=12.30.1
INTEGRITY_ARM64="sha512-3SiAKy6D4+Fs7jy3xNIdL1bt1Ag9DD8K5FGBhEV5ouMZXJ8XBcBEdqZrdypwoU3r58m/nd9qy9pRkaMwnapeRg=="
INTEGRITY_X64="sha512-WMPwIwsKex7d1yHcJt+cbaDV3cgqG26kVf3+0D4lk0UbjdPwi2OpTh2lj7XaeC9yLvcY4ymwwDaK6P+TLrP5aQ=="

case $(uname -m) in
  aarch64) arch=arm64 integrity=$INTEGRITY_ARM64 ;;
  x86_64) arch=x64 integrity=$INTEGRITY_X64 ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
esac
. "$(dirname "$0")/../../lima/npm-package.sh"

file=/opt/pnpm-$VERSION/pnpm # there only once it was checked
if [[ ! -x $file ]]; then
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  npm_package "@pnpm/exe.linux-$arch" "$VERSION" "$integrity" "$work"
  install -d -o root -g root -m 0755 "${file%/*}"
  install -o root -g root -m 0755 "$work/package/pnpm" "$file.new"
  mv "$file.new" "$file"
fi
ln -sfn "$file" /usr/local/bin/pnpm
pnpm --version
