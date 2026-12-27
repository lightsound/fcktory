#!/bin/bash
# Installs the Buns of the repositories that use one (docs/design/deps-store.md §15), each in
# /opt/bun-<version>. Run as root in the Linux machine; idempotent. Not under /opt/fck: a box fills
# that itself, so it cannot be mounted. `bun` on the PATH is the first of them.
set -euo pipefail

# npm view @oven/bun-linux-<arch>@<version> dist.integrity (checked 2026-12-27)
case $(uname -m) in
  aarch64) arch=aarch64 pinned=(
    1.4.4 "sha512-ZTVtpf9zmHSBVPX1sBwe5agGb/rN34yPGg/Hby8e2Ax2uCUA2URZKlZH7qLntK7qaFJCMXh9v0GWNYN2zINz1w=="
    1.5.0 "sha512-2wuCl4uzDRyEcce91YcO/znzgCJPHNQ4tWp8tA24hreFW0jVlOwochNZ4ikPQ7rLFuh13ZpnWj766m3JcrVYhQ=="
  ) ;;
  x86_64) arch=x64 pinned=(
    1.4.4 "sha512-CHbbkmHVM28T1GFq+6GL4Ao4ujwwYwj1CxFFwEFzLanPfNsId9AhbIP0Q4reWuWBkGimUkoQygrK7Rgjtj3vog=="
    1.5.0 "sha512-D42dKQKqEJGGJ7ECSHkF8BV2M/nTP6ZJPr1p1ph3LHo79R4WPicLRDewd9O7yLRnExExNmr033YebWE8INHAPg=="
  ) ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
esac
. "$(dirname "$0")/npm-package.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for ((i = 0; i < ${#pinned[@]}; i += 2)); do
  version=${pinned[i]} prefix=/opt/bun-${pinned[i]}
  if [[ $("$prefix/bin/bun" --version 2>/dev/null || true) != "$version" ]]; then
    mkdir "$work/$version"
    npm_package "@oven/bun-linux-$arch" "$version" "${pinned[i + 1]}" "$work/$version"
    install -d -o root -g root -m 0755 "$prefix" "$prefix/bin"
    install -o root -g root -m 0755 "$work/$version/package/bin/bun" "$prefix/bin/bun"
  fi
  "$prefix/bin/bun" --version
done
ln -sfn "/opt/bun-${pinned[0]}/bin/bun" /usr/local/bin/bun
