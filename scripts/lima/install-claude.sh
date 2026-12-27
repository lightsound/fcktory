#!/bin/bash
# Installs the unmodified claude CLI for AI Boxes (docs/design/m2-sandbox.md §7). Run as root
# inside the fck-sandbox VM; idempotent. The binary comes from the official npm platform
# package, checked against the registry's sha512 integrity pinned below.
set -euo pipefail

VERSION=2.1.353
# npm view @anthropic-ai/claude-code-linux-<arch>@2.1.353 dist.integrity (checked 2026-12-20)
INTEGRITY_ARM64="sha512-iMeS4NTdjNypoqMUR+m/trI72QFVaFtNxKO6WsOHksDU3K+YLNBc759A3dxiz5qfIAxsplElfzlqMQc+GU7qnQ=="
INTEGRITY_X64="sha512-LLVrbo5J4D4//6I7dIgjByiWa11cKTS4Urj61LyE454PR8oa4jnp9xmDXqTihZ9qd6tvGhVaxwHvUBsM2htqcg=="

case $(uname -m) in
  aarch64) arch=arm64 integrity=$INTEGRITY_ARM64 ;;
  x86_64) arch=x64 integrity=$INTEGRITY_X64 ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
esac

prefix=/opt/fck/vendors/claude
if [[ ! -x $prefix/bin/claude ]] || [[ $($prefix/bin/claude --version 2>/dev/null) != "$VERSION "* ]]; then
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  curl -fsSL -o "$work/pkg.tgz" \
    "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-$arch/-/claude-code-linux-$arch-$VERSION.tgz"
  actual="sha512-$(openssl dgst -sha512 -binary "$work/pkg.tgz" | base64 -w0)"
  if [[ $actual != "$integrity" ]]; then
    echo "integrity mismatch: $actual" >&2
    exit 1
  fi
  tar -xzf "$work/pkg.tgz" -C "$work" package/claude
  install -d -o root -g root -m 0755 "$prefix" "$prefix/bin"
  install -o root -g root -m 0755 "$work/package/claude" "$prefix/bin/claude"
fi

# No vendor HOME here: each box gets a throwaway one, and the login is the
# claude setup-token token the control plane passes as CLAUDE_CODE_OAUTH_TOKEN
# (scripts/lima/claude-token.sh). Auto-update is off in every box's settings.
"$prefix/bin/claude" --version
