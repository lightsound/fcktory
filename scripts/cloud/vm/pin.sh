#!/bin/bash
# pin.sh <plan> <sha|current>: says which version of fcktory the plan runs with, and keeps it until
# uses/<plan> is removed. A plan that has one already keeps that. Fails when the version is not there.
# As fck-control; the lock is the one under which receive.sh removes versions.
set -euo pipefail
plan=${1:?a plan} sha=${2:?a version}
[[ $plan =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || { echo "not a plan: $plan" >&2; exit 1; }
cd "${FCK_CODE_DIR:-/srv/fck/fcktory}"
exec 8> .lock
flock --exclusive --timeout 300 8
if [ -e "uses/$plan" ]; then sha=$(cat "uses/$plan"); elif [ "$sha" = current ]; then sha=$(readlink current); fi
if ! [[ $sha =~ ^[0-9a-f]{40}$ ]] || [ ! -d "$sha" ]; then
  echo "no such version here: $sha" >&2
  exit 1
fi
mkdir -p uses
if [ ! -e "uses/$plan" ]; then
  echo "$sha" > .pin
  mv .pin "uses/$plan"
fi
echo "$sha"
