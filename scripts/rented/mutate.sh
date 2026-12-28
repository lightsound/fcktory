#!/bin/bash
# Mutation testing on a throwaway machine (AGENTS.md「ミューテーションを回す場所」, #32).
#
#   up                              rents the machine and puts Node and pnpm on it
#   diff <base> [verify arguments]  `verify diff --base <base>` on this worktree's HEAD; before it, the
#                                   models that the change can reach (models.log: scripts/check-models.ts)
#   cold [--fresh]                  `verify cold` in four shares side by side; it runs again only what the
#                                   changes since the last one can reach, or with --fresh everything;
#                                   before the shares, every model
#   nightly [base]                  `verify nightly` on HEAD, from the base or from where the last one stopped
#   only <key>...                   after a diff: these mutants again, on HEAD as it is now
#   weekly <directory>              all of it: up, cold, get and down again; then the undetected mutants
#                                   that the last one did not have
#   status                          how far each run is
#   stop                            ends what is running
#   get <directory>                 brings the logs and records back; after a nightly that passed and
#                                   began where the last one stopped, moves that place here too; after a
#                                   whole cold, keeps its records here for the next one
#   down [--running]                deletes the machine, and shows that it is gone; while a run is
#                                   going on (maybe another session's), only with --running
#
# FCK_RENTED_PROJECT names the Google Cloud project; FCK_RENTED_ZONE and FCK_RENTED_TYPE may be set.
# The machine deletes itself after FCK_RENTED_HOURS (12). It has no service account, and only the
# code goes to it: never a key or a login.
set -euo pipefail
: "${FCK_RENTED_PROJECT:?name the Google Cloud project}"
name=fck-mutation
place=(--project="$FCK_RENTED_PROJECT" --zone="${FCK_RENTED_ZONE:-asia-northeast1-b}")
repo=$(cd "$(dirname "$0")/../.." && pwd)

on() { gcloud compute ssh "$name" "${place[@]}" --tunnel-through-iap --quiet --command="$1" 2> >(grep -viE 'numpy|tcp-upload|tcp_upload|^WARNING: *$|increase the perf|^$|Using private' >&2); }
copy() { gcloud compute scp "${place[@]}" --tunnel-through-iap --quiet --recurse "$@" 2> >(grep -iE 'error|denied' >&2); }

up() {
  local node pnpm
  node=$(cat "$repo/.node-version")
  pnpm=$(cd "$repo" && pnpm --version)
  gcloud compute instances create "$name" "${place[@]}" --machine-type="${FCK_RENTED_TYPE:-c2d-highcpu-32}" \
    --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
    --boot-disk-size=60GB --boot-disk-type=pd-balanced --boot-disk-auto-delete \
    --no-service-account --no-scopes --labels=purpose=fcktory-mutation,temporary=yes \
    --max-run-duration="${FCK_RENTED_HOURS:-12}h" --instance-termination-action=DELETE --quiet
  for _ in $(seq 30); do on true 2>/dev/null && break; sleep 4; done
  on "sudo bash -euo pipefail -c '
    export DEBIAN_FRONTEND=noninteractive
    cloud-init status --wait >/dev/null || true
    while fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1; do sleep 2; done
    add-apt-repository -y ppa:git-core/ppa >/dev/null; apt-get update -q >/dev/null
    apt-get install -y -q git bubblewrap libatomic1 unzip lsof >/dev/null
    cd /tmp; tar=node-v$node-linux-x64.tar.xz
    curl -fsSLO https://nodejs.org/dist/v$node/\$tar; curl -fsSL https://nodejs.org/dist/v$node/SHASUMS256.txt | grep \" \$tar\$\" | sha256sum -c -
    mkdir -p /opt/node; tar -xJf \$tar -C /opt/node --strip-components=1
    PATH=/opt/node/bin:\$PATH npm install -g --silent pnpm@$pnpm
  '; git --version; /opt/node/bin/node --version; nproc"
}

nightly=refs/fcktory/nightly
records=$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)/fcktory/cold-records.tgz
idle="pgrep -f '[s]hare.sh' >/dev/null && { echo 'a run is going on: see status'; exit 1; }"

# send <copies>: HEAD, and origin/main for the bases that count from it, in ~/run/1 to ~/run/<copies>
send() {
  local dir; dir=$(mktemp -d)
  git -C "$repo" bundle create -q "$dir/code.bundle" HEAD origin/main
  copy "$dir/code.bundle" "$repo/scripts/rented/share.sh" "$repo/scripts/rented/sandbox-exec" "$name:"; rm -rf "$dir"
  on "set -e; export PATH=/opt/node/bin:/usr/bin:/bin; $idle; sudo install -m 755 ~/sandbox-exec /usr/bin/sandbox-exec
    [ ! -d ~/run ] || chmod -R u+rwX ~/run # a stopped test leaves directories closed
    rm -rf ~/run ~/out; mkdir -p ~/run ~/out; git init -q ~/run/1; cd ~/run/1
    git fetch -q ~/code.bundle 'HEAD:refs/heads/rented' 'refs/remotes/origin/main:refs/remotes/origin/main'; git checkout -q rented
    pnpm install --frozen-lockfile --reporter=silent; for i in \$(seq 2 $1); do cp -a ~/run/1 ~/run/\$i; done; git log --oneline -1"
}
start() { on "setsid nohup bash ~/share.sh $* >/dev/null 2>&1 </dev/null & sleep 1; pgrep -f '[s]hare.sh' >/dev/null && echo started"; }

case "${1:-}" in
  up) up ;;
  diff) base=$(git -C "$repo" rev-parse --verify "${2:?a base}^{commit}"); shift 2; send 1; start 1 diff --base "$base" "$@" ;;
  cold)
    send 4
    if [ "${2:-}" != --fresh ] && [ -f "$records" ]; then copy "$records" "$name:"; on 'tar xzf ~/cold-records.tgz -C ~/run'; echo "goes on from the records of $(date -r "$records" '+%F %R')"; fi
    start 4 cold --in-worktree ;;
  nightly) base=$(git -C "$repo" rev-parse --verify "${2:-$nightly}^{commit}"); send 1; start 1 nightly --base "$base" ;;
  only)
    shift; dir=$(mktemp -d); git -C "$repo" bundle create -q "$dir/code.bundle" HEAD origin/main; copy "$dir/code.bundle" "$name:"; rm -rf "$dir"
    on "set -e; export PATH=/opt/node/bin:/usr/bin:/bin FCK_SEATBELT_STAND_IN=1; $idle; cd ~/run/1; git fetch -q ~/code.bundle HEAD; git checkout -q --detach FETCH_HEAD; git log --oneline -1
      node node_modules/@mizchi/mutator/dist/cli.js --runner vitest $(printf -- '--only %q ' "$@") --reporter agent" ;;
  status) on 'uptime; for l in ~/out/*.log; do echo "$(basename $l) $(cat ${l%.log}.done 2>/dev/null || echo running): $(grep -v "^ *$" $l | tail -1 | cut -c1-160)"; done' ;;
  stop) on 'pkill -f "[s]hare.sh"; sleep 1; pkill -KILL -f "$HOME/[r]un/|[v]erify.ts|[c]heck-models.ts|[v]itest|[m]utator"; sleep 1; echo "left: $(pgrep -fc "[v]erify.ts|[v]itest")"' || true ;;
  get) mkdir -p "${2:?a directory}"; on 'for d in ~/run/*/; do i=$(basename $d); for f in $d.mutator/cold*.txt $d.mutator/diff* $d.mutator/nightly*; do [ -f $f ] && cp $f ~/out/$i-$(basename $f); done; done; true'; copy "$name:out" "$2"
    for f in "$2"/out/1-nightly-*.txt; do
      [ -f "$f" ] && grep -qx 'exit 0' "$2/out/1.done" || continue
      [ "$(sed -n 's/^base //p;/^base /q' "$f")" = "$(git -C "$repo" rev-parse --verify --quiet "$nightly")" ] || { echo "$nightly not moved: this run began elsewhere"; continue; }
      git -C "$repo" update-ref "$nightly" "$(sed -n 's/^head //p;/^head /q' "$f")"; git -C "$repo" show-ref "$nightly"
    done
    # The models have a verdict of their own: verify's does not hold it.
    [ ! -f "$2/out/models.log" ] || grep -qx 'exit 0' "$2/out/models.done" 2>/dev/null || echo "a model check did not pass: see $2/out/models.log"
    # Every share has its verdicts, whatever they are.
    if [ "$(cat "$2"/out/[1-4].log 2>/dev/null | grep -c '^[PF].* 6\. .* | report: ')" = 4 ]; then
      missed=$(sed -n '/^## missing/,/^$/s/^  //p' "$2"/out/[1-4]-cold-*.txt | sort | uniq -c | sed -n 's/^ *4 //p')
      [ -z "$missed" ] || { echo "no share has a mutant of: $missed"; exit 1; }
      on 'cd ~/run && for i in 1 2 3 4; do ls -t $i/.mutator/scopes/*.json | head -1; done | tar czf ~/cold-records.tgz -T -'; mkdir -p "$(dirname "$records")"
      copy "$name:cold-records.tgz" "$records.new"; mv "$records.new" "$records"; echo "records kept in $records"
    fi ;;
  down)
    # The name is one for every session: another's run may be going on.
    if [ "${2:-}" != --running ] && on "pgrep -f '[s]hare.sh' >/dev/null"; then echo 'a run is going on: see status, or down --running'; exit 1; fi
    gcloud compute instances delete "$name" "${place[@]}" --quiet
    gcloud compute instances list --project="$FCK_RENTED_PROJECT" --format='value(name,status)'; gcloud compute disks list --project="$FCK_RENTED_PROJECT" --format='value(name)' ;;
  weekly)
    out=${2:?a directory}; export FCK_RENTED_HOURS=${FCK_RENTED_HOURS:-3}
    "$0" up # fails when somebody else has the machine: theirs is not to be deleted
    trap '"$0" down --running' EXIT
    "$0" cold; end=$((SECONDS + 7200))
    until s=$("$0" status) && { [ "$(grep -c '^[1-4].log exit' <<<"$s")" = 4 ] || grep -q '^fast.log exit [^0]' <<<"$s"; }; do
      [ $SECONDS -lt $end ] || { echo 'not done after two hours'; break; }; sleep 30
    done
    echo "$s"; "$0" get "$out"
    [ "$(cat "$out"/out/[1-4].log | grep -c ' | report: ')" = 4 ] || { echo 'not every share has its verdicts'; exit 1; }
    last=$(dirname "$records")/cold-undetected.txt; touch "$last"
    grep -hE '  (Survived|NoCoverage) ' "$out"/out/[1-4]-cold-*.txt | sort > "$out/undetected.txt"
    echo "undetected: $(wc -l < "$out/undetected.txt"); not in the last run's:"
    grep -vFf <(grep -o ' id=[^ ]* ' "$last") "$out/undetected.txt" || echo '  none'
    cp "$out/undetected.txt" "$last"
    grep -qx 'exit 0' "$out/out/models.done" || { echo 'the models did not all pass: see models.log'; exit 1; } ;;
  *) sed -n '2,/^set /{/^#/p;}' "$0"; exit 1 ;;
esac
