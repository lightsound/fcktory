#!/bin/bash
# Prepares the cloud machine, as root; idempotent. Its directory holds scripts/lima/ and
# scripts/cloud/vm/ (fcktory-cloud.sh sends them). No login and no key is made here.
# Not while work is going on, and none begins meanwhile: it replaces what work runs.
set -euo pipefail
busy=/run/fck-cloud/busy
if [ -e $busy ] && [ -z "${FCK_SETUP_LOCKED:-}" ]; then
  echo "waiting for the machine to be free of work, up to a minute"
  exec flock --exclusive --timeout 60 --close $busy env FCK_SETUP_LOCKED=1 bash "$0"
fi
[ ! -e /run/fck-cloud/closed ] || { echo "the machine is turning off" >&2; exit 75; }
cd "$(dirname "$0")/../../.."
export DEBIAN_FRONTEND=noninteractive
cloud-init status --wait >/dev/null || true
echo 'DPkg::Lock::Timeout "300";' > /etc/apt/apt.conf.d/90fck-lock
if ! command -v unzip >/dev/null || ! command -v lsof >/dev/null || [[ ! -e /etc/apt/sources.list.d/git-core-ubuntu-ppa-noble.sources ]]; then
  add-apt-repository -y ppa:git-core/ppa >/dev/null
  apt-get update -q >/dev/null
  apt-get install -y -q git unzip lsof >/dev/null
fi
# Nothing here uses them, and each boot would wait for them.
if command -v snap >/dev/null || command -v apport-cli >/dev/null; then
  apt-get purge -y -q snapd apport multipath-tools plymouth >/dev/null
fi
bash scripts/lima/provision.sh
bash scripts/lima/install-claude.sh
bash scripts/lima/install-codex.sh
bash scripts/lima/install-bun.sh
bash scripts/cloud/vm/install-pnpm.sh

install -d -m 0755 /opt/fck-cloud
# What fcktory keeps of the plans there; the boxes' user passes through the first to its own part.
install -d -o fck-control -g fck-tree -m 2750 /srv/fck/home
install -d -o fck-control -g fck-control -m 0700 /srv/fck/cloud
install -m 0755 scripts/cloud/vm/{accept,idle,close,closing,receive,pin,blank}.sh /opt/fck-cloud/
install -m 0755 scripts/cloud/vm/busy.sh /usr/local/bin/fck-busy
cat > /usr/local/bin/fcktory <<'SH'
#!/bin/sh
exec /opt/fck/node/bin/node /srv/fck/fcktory/current/bin/fcktory.ts "$@"
SH
chmod 0755 /usr/local/bin/fcktory
cat > /etc/tmpfiles.d/fck-cloud.conf <<'CONF'
d /run/fck-cloud 0755 root root -
f /run/fck-cloud/busy 0640 root fck-control -
CONF
systemd-tmpfiles --create /etc/tmpfiles.d/fck.conf /etc/tmpfiles.d/fck-cloud.conf
cat > /etc/systemd/system/fck-idle.service <<'UNIT'
[Unit]
Description=Turn the machine off when nothing uses it
[Service]
Type=oneshot
ExecStart=/opt/fck-cloud/idle.sh
UNIT
cat > /etc/systemd/system/fck-idle.timer <<'UNIT'
[Unit]
Description=Look each minute whether anything uses the machine
[Timer]
OnBootSec=1min
OnUnitActiveSec=1min
AccuracySec=5s
[Install]
WantedBy=timers.target
UNIT
# A connection whose other end is gone (a closed Mac) ends within three minutes.
printf 'ClientAliveInterval 60\nClientAliveCountMax 3\nPasswordAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/10-fck.conf
sshd -t && systemctl reload ssh
systemctl daemon-reload
systemctl enable --now --quiet fck-idle.timer
