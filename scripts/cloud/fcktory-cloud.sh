#!/bin/bash
# The machine in Google Cloud that fcktory works on (docs/design/cloud-vm.md).
#
#   create [--fresh-image]  makes the machine, from the prepared image (made first when there is none)
#   image                   makes a new prepared image; a machine that is there stays as it is
#   up [--fresh]            starts it, and waits until a command runs on it; waits too while other
#                           machines have all the processors. With --fresh, one with less than a third of
#                           its time left is stopped and started first, if no work is going on
#   down [--running]        stops it, and waits until it is off; while work is going on, only with --running
#                           (3: work is going on)
#   status                  its state, and what keeps it on
#   setup                   runs the preparation again, as this worktree's HEAD has it
#   send                    brings this worktree's HEAD there as the `fcktory` command
#   on <command>            runs a shell command on it, as the administrator
#   test                    the box conformance tests and `verify fast` there, on what was sent
#   measure [times]         stops and starts it: how many seconds each takes
#   delete --discard        deletes the machine WITH ITS LOGINS AND ALL WORK ON IT, received or not;
#                           the image and the network stay
#
# The project is FCK_CLOUD_PROJECT, or gcloud's own setting. FCK_CLOUD_ZONE and FCK_CLOUD_TYPE may be
# set. The machine has no service account, and no key of GitHub or Google goes to it. It is reached
# only over SSH through IAP, turns itself off when idle (vm/idle.sh), and is stopped after
# FCK_CLOUD_HOURS (12) of running whatever happens.
set -euo pipefail
project=${FCK_CLOUD_PROJECT:-$(gcloud config get-value project 2>/dev/null)}
: "${project:?name the Google Cloud project in FCK_CLOUD_PROJECT}"
zone=${FCK_CLOUD_ZONE:-us-west1-b}
region=${zone%-*}
net=fcktory-cloud
family=fcktory-cloud
name=fcktory-cloud
admin=fck-admin
wait=${FCK_CLOUD_WAIT:-400} # seconds that up and down wait at most
quota_wait=${FCK_QUOTA_WAIT:-3600} # and up, while other machines have all the processors
start_wait=${FCK_CLOUD_START_WAIT:-200} # and one start, for the machine to answer
key=$HOME/.ssh/google_compute_engine # gcloud's own; only its public half goes to the machine
state=$HOME/.cache/fcktory-cloud
repo=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$state" && chmod 700 "$state"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
hours=${FCK_CLOUD_HOURS:-12}
usage() { sed -n '2,/^set /{/^#/p;}' "$0" >&2; exit 1; }

g() { gcloud compute "$@" --project="$project" --quiet; }
# Sets `status`: empty when there is no machine. Fails when that cannot be told. The instance's number
# names its host key: a machine made anew under the same name is another one.
look() {
  local found
  found=$(g instances list --filter="name~^$name\$ AND zone~/$zone\$" --format='value(status,id)' 2>"$tmp/look.log") ||
    { echo "cannot ask Google Cloud about $name" >&2; told "$tmp/look.log"; return 1; }
  status=${found%%$'\t'*}
  [ -z "$found" ] || echo "${found##*$'\t'}" > "$state/$name.id"
}
running() {
  look || return 1
  [ "$status" = RUNNING ] || { echo "$name: ${status:-none}; start it with up" >&2; return 1; }
}
# on <command> [ssh options...]: the machine was looked at before. No $(...) here: bash drops an INT that
# comes while it waits for one that has ended its output, and start waits in here.
on() {
  local command=$1 id=''; shift
  read -r id < "$state/$name.id" || true
  ssh -i "$key" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o LogLevel=ERROR \
    -o ProxyCommand="gcloud compute start-iap-tunnel $name 22 --listen-on-stdin --project=$project --zone=$zone --verbosity=error" \
    -o HostKeyAlias="$name-$id" -o UserKnownHostsFile="$state/known_hosts" -o StrictHostKeyChecking=accept-new \
    -o ConnectTimeout=20 -o ServerAliveInterval=30 -o ServerAliveCountMax=4 \
    -o ControlMaster=auto -o ControlPersist=30 -o ControlPath="$state/%C" "$@" "$admin@$name" "$command"
}
reachable() {
  local end=$((SECONDS + 150))
  until on true -o ConnectTimeout=6 </dev/null 2>/dev/null; do
    [ $SECONDS -lt $end ] || { echo "$name does not answer" >&2; return 1; }
    sleep 1
  done
}

network() {
  g networks describe $net >/dev/null 2>&1 || g networks create $net --subnet-mode=custom
  g networks subnets describe $net --region="$region" >/dev/null 2>&1 ||
    g networks subnets create $net --network=$net --region="$region" --range=10.77.0.0/24
  # 35.235.240.0/20 is where IAP comes from. Nothing else may come in.
  g firewall-rules describe $net-iap-ssh >/dev/null 2>&1 ||
    g firewall-rules create $net-iap-ssh --network=$net --direction=INGRESS --allow=tcp:22 --source-ranges=35.235.240.0/20
}
# instance <name> <hours> <STOP|DELETE> <image options...>
instance() {
  local name=$1 hours=$2 end=$3; shift 3
  [ -f "$key" ] || { echo "no $key: run gcloud compute ssh once" >&2; exit 1; }
  echo "$admin:$(cut -d' ' -f1,2 "$key.pub") $admin" > "$tmp/ssh-keys"
  g instances create "$name" --zone="$zone" --machine-type="${FCK_CLOUD_TYPE:-n4d-standard-8}" "$@" \
    --boot-disk-size=50GB --boot-disk-type=hyperdisk-balanced --boot-disk-auto-delete \
    --network-interface="subnet=$net,stack-type=IPV4_ONLY" --no-service-account --no-scopes \
    --metadata=block-project-ssh-keys=TRUE,enable-oslogin=FALSE --metadata-from-file=ssh-keys="$tmp/ssh-keys" \
    --labels=purpose=fcktory-cloud --max-run-duration="${hours}h" --instance-termination-action="$end"
  look
  reachable
}
# What is committed, so that no file that only lies about here goes along.
setup() {
  git -C "$repo" diff --quiet HEAD -- scripts/lima scripts/cloud/vm ||
    echo "not committed, so not sent: $(git -C "$repo" diff --name-only HEAD -- scripts/lima scripts/cloud/vm | tr '\n' ' ')" >&2
  git -C "$repo" archive --format=tar HEAD scripts/lima scripts/cloud/vm > "$tmp/scripts.tar"
  # shellcheck disable=SC2016
  on 'set -e; d=$(mktemp -d); trap "rm -rf $d" EXIT; tar -xf - -C "$d"; sudo bash "$d/scripts/cloud/vm/setup.sh"' < "$tmp/scripts.tar"
}
# The image comes from a machine of its own, one for each try, which no login, code or work reached.
image() {
  local new
  new=$family-$(date +%Y%m%d-%H%M%S)
  (
    name=$name-image-${new#"$family-"}
    # Should this fail too, --max-run-duration deletes it.
    trap 'g instances delete "$name" --zone="$zone" || true; rm -f "$state/$name.id"' EXIT
    instance "$name" 1 DELETE --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud
    setup
    on 'sudo /opt/fck-cloud/blank.sh && sudo cloud-init clean --logs && sudo rm -f /etc/ssh/ssh_host_* && sudo truncate -s 0 /etc/machine-id && sync' </dev/null
    g instances stop "$name" --zone="$zone"
    g images create "$new" --source-disk="$name" --source-disk-zone="$zone" --family=$family --storage-location="$region"
  )
  # The one before the new one is kept too.
  g images list --no-standard-images --filter="family~^$family\$" --sort-by=~creationTimestamp --format='value(name)' > "$tmp/images"
  tail -n +3 "$tmp/images" | while read -r old; do g images delete "$old" </dev/null; done
}
# plain <file>: without what moves the cursor or hides
plain() { perl -CSD -pe 's/[^\P{C}\n\t]//g' "$1"; }
# Sets `why` to the reason in <file>, what Google said when it refused: login, stock, cpus (nothing but
# the processors that other machines have), quota or other.
reason() {
  # No grep -q after a pipe: it ends the one before it, and pipefail takes that for a no.
  local cpus="Quota 'CPUS_ALL_REGIONS' exceeded"
  if grep -qE 'gcloud auth login|Reauthentication' "$1"; then why=login
  elif grep -qE 'ZONE_RESOURCE_POOL_EXHAUSTED|does not have enough resources available' "$1"; then why=stock
  elif grep "Quota '[^']*' exceeded" "$1" | grep -v "$cpus" >/dev/null; then why=quota
  elif grep -q "$cpus" "$1" && ! grep -v "$cpus" "$1" | grep -E '^(ERROR|[[:space:]]*- )' | grep -v ':[[:space:]]*$' >/dev/null; then why=cpus
  else why=other; fi
}
# told <file>: the same, for the owner (docs/design/cloud-vm.md §3-9)
told() {
  local why
  reason "$1"
  case $why in
    login) echo "Mac の gcloud のログインが切れています。\`gcloud auth login\` を動かしてから、もう一度試してください" ;;
    stock) echo "Google Cloud の $zone に、いま空きの機械がありません。こちらの設定や枠の問題ではないので、しばらくしてからもう一度試してください" ;;
    cpus | quota)
      echo "Google Cloud の枠が足りません（$(plain "$1" | sed -n -e "s/.*Quota '\([^']*\)' exceeded\. *Limit: \([0-9][0-9]*\).*/\1、上限 \2/p" -e t \
        -e "s/.*Quota '\([^']*\)' exceeded.*/\1/p" | sort -u | awk '{ printf "%s%s", s, $0; s = "・" }')）" ;;
    *) plain "$1" ;;
  esac >&2
}
# The other machines that are on, for the owner.
others() {
  g instances list --format='value(name,status)' > "$tmp/others" 2>/dev/null || { echo "取得できませんでした"; return; }
  awk -v me="$name" '$1 != me && $2 !~ /^(TERMINATED|STOPPED|SUSPENDED)$/ { printf "%s%s%s", s, ($1 == "fck-mutation" ? "検査用の機械 " : ""), $1; s = "・" }
    END { if (s == "") printf "なし" }' "$tmp/others"
}
# Left while the machine starts, or when the time for that is over: what Google was asked for cannot be
# taken back, but no more is asked.
left_starting() {
  trap '' INT TERM
  local end=$((SECONDS + 5))
  kill -TERM -- "-$asked" 2>/dev/null || true
  while [ $SECONDS -lt $end ] && kill -0 -- "-$asked" 2>/dev/null; do /bin/sleep 0.1; done
  kill -KILL -- "-$asked" 2>/dev/null || true
  wait "$asked" 2>/dev/null || true
  echo "起動を頼んだ後なので、機械は起動することがあります。使わなければ約 10 分で自動で止まります。"
  exit "$1"
}
# start <start|resume>: does not wait for Google to say it is done, only for the machine to answer.
# 3: Google refused, as start.log says.
start() {
  local asked end=$((SECONDS + start_wait)) code=1
  set -m # a group of its own: all that gcloud began ends with it
  g instances "$1" "$name" --zone="$zone" > "$tmp/start.log" 2>&1 </dev/null &
  asked=$!
  set +m
  trap 'left_starting 130' INT
  trap 'left_starting 143' TERM
  while [ $SECONDS -lt $end ]; do
    if on true -o ConnectTimeout=4 </dev/null 2>/dev/null; then code=0; break; fi
    if ! kill -0 "$asked" 2>/dev/null && ! wait "$asked"; then code=3; break; fi
    sleep 1
  done
  if [ $code = 1 ]; then
    echo "$name does not answer" >&2
    left_starting 1
  fi
  trap - INT TERM
  return $code
}
# Sets `started` when it was off.
up() {
  local end=$((SECONDS + wait)) closed=false verb code why quota_end='' left
  started=false
  while [ $SECONDS -lt $end ]; do
    look || return 1
    case $status in
      '') echo "there is no $name: create it first" >&2; return 1 ;;
      RUNNING)
        if reachable; then
          if on 'test ! -e /run/fck-cloud/closed' </dev/null; then return; fi
          closed=true # it goes off now, or idle.sh finds that it does not
        fi ;;
      TERMINATED | STOPPED | SUSPENDED) # suspended by hand: nothing here does it
        if [ -n "$quota_end" ] && [ $SECONDS -ge "$quota_end" ]; then
          told "$tmp/start.log"
          echo "$((quota_wait / 60)) 分待ちましたが空きませんでした（動いているほかの機械: $(others)）。後でもう一度試してください" >&2
          return 1
        fi
        verb=start code=0
        [ "$status" != SUSPENDED ] || verb=resume
        start $verb || code=$?
        if [ $code = 0 ]; then started=true; fi
        [ $code = 3 ] || return $code
        # Somebody else may have started it meanwhile.
        look || return 1
        case $status in TERMINATED | STOPPED | SUSPENDED) ;; *) continue ;; esac
        # Only this one ends by itself, with the work of another machine.
        reason "$tmp/start.log"
        if [ "$why" != cpus ]; then told "$tmp/start.log"; return 1; fi
        if [ -z "$quota_end" ]; then
          quota_end=$((SECONDS + quota_wait))
          echo "Google Cloud で同時に使える CPU の上限に達しているので、$name をまだ起動できません（動いているほかの機械: $(others)）。"
          echo "空くまで待ち、1 分ごとに自動でやり直します（最長 $((quota_wait / 60)) 分。やめるときは Ctrl-C）。"
        fi
        left=$((quota_end - SECONDS))
        [ $left -le 60 ] || left=60
        [ $left -le 0 ] || sleep $left >/dev/null 2>&1
        end=$((SECONDS + wait)) ;;
    esac # else on its way to one of these
    sleep 2
  done
  if $closed; then echo "$name runs but takes no work: it is turning off and does not get there" >&2; fi
  echo "$name did not come up" >&2; return 1
}
# The seconds until Google stops the machine, and how many it was given at its start; nothing when that
# cannot be told. A time that is over is of the run before.
remaining() {
  g instances describe "$name" --zone="$zone" \
    --format='value(resourceStatus.scheduling.terminationTimestamp,scheduling.maxRunDuration.seconds)' 2>/dev/null |
    perl -MTime::Local -ne '
      /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|([+-])(\d\d):(\d\d))\t(\d+)$/ or exit;
      my $at = eval { timegm($6, $5, $4, $3, $2 - 1, $1) } // exit;
      $at -= ($7 eq "-" ? -1 : 1) * ($8 * 3600 + $9 * 60) if $7;
      printf "%d %d\n", $at - time, $10 if $at > time' || true
}
# Before work that may take hours: Google stops the machine some hours after its start, whatever it does.
fresh() {
  local left lasts code=0 time
  up || return 1
  ! $started || return 0
  read -r left lasts <<< "$(remaining)"
  if [ -z "$left" ]; then
    echo "$name が止まる予定の時刻を Google Cloud から取れなかったので、起こし直さずに進みます。"
    return
  fi
  [ $((left * 3)) -lt "$lasts" ] || return 0
  time="あと $((left / 3600)) 時間 $((left % 3600 / 60)) 分"
  echo "$name は$time で必ず止まります。ほかに仕事が無ければ、先に起こし直します。"
  down > "$tmp/down.log" 2>&1 || code=$?
  case $code in
    0) up ;;
    3) echo "ほかの仕事の途中なので、起こし直さずに進みます。機械は$time で止まります。途中で止まったら、同じ計画をもう一度始めれば続きから動きます。" ;;
    *) plain "$tmp/down.log" >&2; return 1 ;;
  esac
}
# The machine itself takes no more work and then turns off (vm/close.sh): asked of Google, it would be
# cut off from work that came in between.
down() {
  local force='' asked=false code=0 end=$((SECONDS + wait))
  case $# in 0) ;; 1) [ "$1" = --running ] || usage; force=$1 ;; *) usage ;; esac
  while [ $SECONDS -lt $end ]; do
    look || return 1
    case $status in
      '' | TERMINATED | STOPPED | SUSPENDED) echo "$name: ${status:-none}"; return ;;
      RUNNING)
        if ! $asked; then
          asked=true
          if reachable; then on "sudo /opt/fck-cloud/close.sh $force" </dev/null || code=$?; else code=255; fi
          # 255: the connection went, as it does when the machine goes down at once.
          if [ $code = 3 ]; then echo "$name stays on: see status, or down --running" >&2; return 3; fi
          if [ $code != 0 ] && [ $code != 255 ] && [ -z "$force" ]; then
            echo "$name を止められませんでした（終了コード $code）" >&2; return 1
          fi
          ssh -o ControlPath="$state/%C" -O exit "$admin@$name" 2>/dev/null || true
          if [ $code != 0 ] && [ -n "$force" ]; then g instances stop "$name" --zone="$zone" >/dev/null; fi
        fi ;;
    esac
    sleep 2
  done
  echo "$name: $status, and not off after all; down --running makes Google stop it if it does not answer" >&2
  return 1
}
send() {
  local sha
  sha=$(git -C "$repo" rev-parse HEAD)
  git -C "$repo" bundle create -q "$tmp/code" HEAD origin/main
  on "sudo -u fck-control -H env PATH=/opt/fck/node/bin:/usr/local/bin:/usr/bin:/bin fck-busy /opt/fck-cloud/receive.sh $sha" < "$tmp/code"
}
# Seconds with a decimal; macOS's date has none.
now() { perl -MTime::HiRes=time -e 'printf "%.1f\n", time'; }
since() { perl -e 'printf "%.1f", $ARGV[0] - $ARGV[1]' "$(now)" "$1"; }
measure() {
  local t off
  for i in $(seq "${1:-3}"); do
    t=$(now); down >/dev/null; off=$(since "$t"); t=$(now); up
    on 'sudo -u fck-control -H fcktory --version' </dev/null >/dev/null
    echo "$i: off in $off s, a fcktory command done after $(since "$t") s"
  done
}

what=${1:-}
[ $# = 0 ] || shift
case "$what $#" in
  "create 0" | "create 1")
    [ "${1:---fresh-image}" = --fresh-image ] || usage
    network
    if [ $# = 1 ]; then
      image
    else
      g images list --no-standard-images --filter="family~^$family\$" --format='value(name)' > "$tmp/images"
      [ -s "$tmp/images" ] || image
    fi
    look
    [ -n "$status" ] || instance "$name" "$hours" STOP --image-family=$family --image-project="$project"
    up ;;
  "image 0") network; image ;;
  "up 0") up ;;
  "up 1") [ "$1" = --fresh ] || usage; fresh ;;
  down\ *) down "$@" ;;
  "status 0")
    look; echo "$name: ${status:-none}"
    [ "$status" != RUNNING ] || on 'uptime; echo "idle minutes so far: $(cat /run/fck-cloud/idle 2>/dev/null || echo 0)"
      [ ! -e /run/fck-cloud/closed ] || echo "it is turning off and takes no work"
      sudo flock --nonblock --exclusive /run/fck-cloud/busy true && echo "no work" || echo "work is going on"' </dev/null ;;
  "setup 0") running; setup ;;
  "send 0") running; send ;;
  "on 1") running; on "$1" ;;
  "test 0")
    running
    on "sudo -u fck-control -H fck-busy bash -uo pipefail -c '
      export PATH=/opt/fck/node/bin:/usr/local/bin:/usr/bin:/bin; cd /srv/fck/fcktory/current
      FCK_SANDBOX_IT=linux node_modules/.bin/vitest run test/sandbox test/tree test/do/stage4-flow.it.test.ts; it=\$?
      node scripts/verify.ts fast; fast=\$?
      echo \"conformance \$it, verify fast \$fast\"; [ \$it = 0 ] && [ \$fast = 0 ]'" ;;
  "measure 0" | "measure 1") measure "$@" ;;
  "delete 1")
    [ "$1" = --discard ] || usage
    g instances delete "$name" --zone="$zone"; rm -f "$state/$name.id" ;;
  *) usage ;;
esac
