#!/bin/bash
# Prepares a Linux machine for the boxes: the fck-sandbox VM, at every boot, and the cloud one
# (scripts/cloud/), when it is made or changed. Runs as root; idempotent.
set -euo pipefail

NODE_VERSION=26.15.1
NODE_SHA256_ARM64=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420
NODE_SHA256_X64=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae

if ! command -v bwrap >/dev/null || ! command -v rsync >/dev/null || [[ ! -e /usr/lib/aarch64-linux-gnu/libatomic.so.1 && ! -e /usr/lib/x86_64-linux-gnu/libatomic.so.1 ]]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -y -q bubblewrap rsync libatomic1
fi

# What the browser of an AI's commands needs of the system (src/tools/browser-kit.ts): libraries,
# fonts with Japanese, and unzip to unpack it. The same names on arm64 and x64 (Ubuntu 24.04).
browser_needs=(unzip fontconfig fonts-liberation fonts-noto-cjk libasound2t64 libatk1.0-0t64
  libatk-bridge2.0-0t64 libatspi2.0-0t64 libdbus-1-3 libgbm1 libnss3 libxcomposite1 libxdamage1
  libxfixes3 libxkbcommon0 libxrandr2)
if ! dpkg -s "${browser_needs[@]}" >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -y -q --no-install-recommends "${browser_needs[@]}"
fi

# Ubuntu 24.04 denies unprivileged user namespaces unless a profile grants
# them; grant only /usr/bin/bwrap rather than relaxing the sysctl for all.
cat > /etc/apparmor.d/fck-bwrap <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile fck-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
PROFILE
apparmor_parser -r /etc/apparmor.d/fck-bwrap

prefix=/opt/fck/node-$NODE_VERSION
if [[ ! -x $prefix/bin/node ]]; then
  case $(uname -m) in
    aarch64) arch=arm64 sum=$NODE_SHA256_ARM64 ;;
    x86_64) arch=x64 sum=$NODE_SHA256_X64 ;;
    *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
  esac
  tarball=/tmp/node-v$NODE_VERSION-linux-$arch.tar.xz
  curl -fsSL -o "$tarball" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$arch.tar.xz"
  echo "$sum  $tarball" | sha256sum -c -
  mkdir -p "$prefix"
  tar -xJf "$tarball" -C "$prefix" --strip-components=1
  rm -f "$tarball"
fi
ln -sfn "$prefix" /opt/fck/node

for user in fck-control fck-worker; do
  id "$user" >/dev/null 2>&1 || useradd --system --user-group --shell /usr/sbin/nologin \
    --home-dir "/var/lib/$user" --create-home "$user"
done
chmod 0700 /var/lib/fck-control
install -d -o fck-control -g fck-control -m 0755 /run/fck /srv/fck
# /run is emptied at each boot: a machine that does not run this then still gets its directory.
echo "d /run/fck 0755 fck-control fck-control -" > /etc/tmpfiles.d/fck.conf
install -d -o root -g root -m 0755 /var/lib/fck
# The lasting HOME of codex. The control plane only passes through its parent, to name its lock
# (docs/design/m4-adapters.md §4).
install -d -o root -g root -m 0711 /var/lib/fck/homes
install -d -o fck-worker -g fck-worker -m 0700 /var/lib/fck/homes/codex
# Work trees are shared through one group: fck-control checks trees out and
# reads them back, boxes (fck-worker) write them. Directories are setgid so new
# files keep the group (docs/design/m2-sandbox.md §8).
getent group fck-tree >/dev/null || groupadd --system fck-tree
usermod -aG fck-tree fck-control
usermod -aG fck-tree fck-worker
install -d -o fck-control -g fck-tree -m 2770 /srv/fck/work
# Each box gets a throwaway HOME here, owned by the worker (audit 8c).
install -d -o fck-worker -g fck-worker -m 0700 /var/lib/fck/box-homes

# Boxes are transient units of fck-worker's own systemd user manager, which
# systemd delegates the memory, pids and cpu controllers to. fck-control may
# run commands only as fck-worker, which holds nothing (docs/design/m2-sandbox.md §3).
loginctl enable-linger fck-worker
# The user manager keeps the groups it started with; boxes get fck-tree only
# from a manager started after the usermod above. Restart it if it lacks the
# group, unless boxes are running (that would kill them).
worker_uid=$(id -u fck-worker)
tree_gid=$(getent group fck-tree | cut -d: -f3)
manager=$(pgrep -u fck-worker -x systemd || true)
if [[ -n $manager ]] && ! grep -qw "$tree_gid" <(grep '^Groups:' "/proc/$manager/status"); then
  if sudo -u fck-worker XDG_RUNTIME_DIR="/run/user/$worker_uid" systemctl --user list-units --no-legend 'fck-box-*' | grep -q .; then
    echo "provision: fck-worker's user manager lacks fck-tree; restart user@$worker_uid once no box runs" >&2
  else
    systemctl restart "user@$worker_uid.service"
  fi
fi
rm -f /etc/polkit-1/rules.d/50-fck-box.rules
echo "fck-control ALL=(fck-worker) NOPASSWD: ALL" > /etc/sudoers.d/fck-control
chmod 0440 /etc/sudoers.d/fck-control
visudo -cq
