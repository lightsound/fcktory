# shellcheck shell=bash
# Sourced by the install scripts.
#   npm_package <package> <version> <integrity> <directory>   the unpacked tarball of the registry,
#                                                             checked against the pinned integrity
npm_package() {
  local url="https://registry.npmjs.org/$1/-/${1##*/}-$2.tgz" actual
  curl -fsSL -o "$4/pkg.tgz" "$url"
  actual="sha512-$(openssl dgst -sha512 -binary "$4/pkg.tgz" | base64 -w0)"
  [[ $actual == "$3" ]] || { echo "integrity mismatch: $url: $actual" >&2; return 1; }
  tar -xzf "$4/pkg.tgz" -C "$4" --no-same-owner
  rm "$4/pkg.tgz"
}
