#!/usr/bin/env bash
# Installs the pinned arbitre and its check beside each other: the directory is the
# toolchain mount of a run's spec. Usage: install-arbitre.sh <directory>
set -euo pipefail

version=3.1.0
if [ "$#" -ne 1 ]; then
  echo "usage: install-arbitre.sh <directory>" >&2
  exit 2
fi
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) name=darwin_arm64 sha=930459d98e3006c5d1db3758971975f080d2e49600415a48c856d95f023f52e4 ;;
  Linux-aarch64) name=linux_arm64 sha=e0adaa491c40591e6220c27c305124bcf9dde8d0c8dfd9264965a92e7b893156 ;;
  Linux-x86_64) name=linux_amd64 sha=158fc62366da34cf3461e2b606ca64026c62bbc1c85b2e4b97d31a64ed9a13e9 ;;
  *)
    echo "install-arbitre: no pinned build for $(uname -s) $(uname -m)" >&2
    exit 1
    ;;
esac

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
temporary="$(mktemp -d)"
trap 'rm -rf "$temporary"' EXIT
archive="$temporary/arbitre.tar.gz"
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
  "https://github.com/jdx/arbitre/releases/download/v$version/arbitre_${version}_$name.tar.gz" \
  --output "$archive"
if command -v sha256sum >/dev/null; then
  actual="$(sha256sum "$archive" | cut -d' ' -f1)"
else
  actual="$(shasum -a 256 "$archive" | cut -d' ' -f1)"
fi
if [ "$actual" != "$sha" ]; then
  echo "install-arbitre: SHA-256 mismatch: expected $sha, received $actual" >&2
  exit 1
fi
tar -xzf "$archive" -C "$temporary" arbitre
mkdir -p "$1"
install -m 755 "$temporary/arbitre" "$here/arbitre-check" "$1/"
echo "install-arbitre: arbitre $version in $1"
