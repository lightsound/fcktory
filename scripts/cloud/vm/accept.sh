#!/bin/bash
# accept.sh <plan|start|answer|cancel|state|report|bundle|received> <plan id> [...], accept.sh left and
# accept.sh <retire|unretire> <number of the delete>: what the Mac asks of this machine, as root over
# SSH (docs/design/cloud-vm.md §3). Says one line of JSON;
# only `bundle` sends a file as it is, which never begins like JSON.
# Asked the same again, it does nothing twice: src/do/cloud/side.ts sees to that.
#
# It holds the lock of busy.sh until the service it starts has it, so the machine is not turned off
# in between. The run itself is a service of systemd's: it goes on when the connection is gone.
set -uo pipefail
run=${FCK_IDLE_DIR:-/run/fck-cloud} keep=${FCK_KEEP_DIR:-/var/lib/fck-cloud}
code=${FCK_CODE_DIR:-/srv/fck/fcktory} plans=${FCK_PLANS_DIR:-/srv/fck/cloud}
here=$(cd "$(dirname "$0")" && pwd)
what=${1:-} plan=${2:-}
reply() { printf '%s\n' "$1"; exit 0; }
control() {
  sudo -n -u fck-control -H env PATH=/opt/fck/node/bin:/usr/local/bin:/usr/bin:/bin "FCK_CODE_DIR=$code" "$@"
}
side() {
  control "FCKTORY_HOME=${FCK_HOME_DIR:-/srv/fck/home}" "FCKTORY_CLOUD_DIR=$plans" \
    /opt/fck/node/bin/node "$code/$sha/bin/fcktory.ts" "do" cloud-side "$@"
}
mkdir -p "$keep"
exec 7>> "$run/accept" 9< "$run/busy" || reply '{"failed":"the machine is not prepared"}'

# The plans that the Mac has not received; that they cannot be read is no empty list.
left() {
  sha=$(readlink "$code/current") && side left </dev/null || echo '{"failed":"the plans cannot be read"}'
}
case $what in
  left)
    flock --exclusive --timeout 60 7 || reply '{"refused":"busy"}'
    reply "$(left)" ;;
  retire | unretire)
    [[ $plan =~ ^d-[0-9a-f]{12}$ ]] || reply '{"failed":"not the number of a delete"}'
    flock --exclusive --timeout 60 7 || reply '{"refused":"busy"}'
    if [ -e "$keep/retired" ] && [ "$(cat "$keep/retired")" != "$plan" ]; then
      reply '{"failed":"another delete closed the machine"}'
    fi
    if [ "$what" = unretire ]; then
      rm -f "$keep/retired" && reply '{"left":[]}'
      reply '{"failed":"the mark cannot be taken away"}'
    fi
    # Nothing is taken from here on, also not after a restart; and nothing is going on now.
    flock --exclusive --nonblock 9 || reply '{"refused":"busy"}'
    echo "$plan" > "$keep/retired.new" && sync "$keep/retired.new" && mv "$keep/retired.new" "$keep/retired" &&
      sync "$keep" || reply '{"failed":"the mark cannot be written"}'
    said=$(left)
    [ "$said" = '{"left":[]}' ] || rm -f "$keep/retired"
    reply "$said" ;;
esac

[[ $plan =~ ^p-[0-9a-z]{1,16}-[0-9a-f]{6}$ ]] || reply '{"failed":"not the id of a plan"}'
if ! flock --shared --timeout 5 9 || [ -e "$run/closed" ]; then reply '{"refused":"closing"}'; fi
# One at a time for each plan: making one takes minutes, and the others are not to wait for that. A
# delete finds all of them in the lock of busy.sh.
exec 7>> "$run/accept-$plan" && flock --exclusive --timeout 1800 7 || reply '{"refused":"busy"}'
if [ -e "$keep/retired" ]; then case $what in plan | start | answer) reply '{"refused":"retired"}' ;; esac; fi

live=no
going() { units=$(systemctl list-units --plain --no-legend --state=active,activating,reloading,deactivating "fck-do-$plan-*.service"); }
going || reply '{"failed":"systemd does not say what is going on"}'
[ -z "$units" ] || live=yes
# A plan keeps the version it was made with until the Mac has what came of it.
if [ "$what" = plan ] && [ ! -e "$plans/$plan/received.json" ]; then
  sha=$(control "$here/pin.sh" "$plan" current </dev/null) || reply '{"failed":"no fcktory was sent to the machine"}'
else
  sha=$(cat "$code/uses/$plan" 2>/dev/null) || sha=$(readlink "$code/current") || reply "{\"unknown\":\"$plan\",\"live\":$([ $live = yes ] && echo true || echo false)}"
fi

case $what in
  plan)
    said=$(side plan "$plan" "$live")
    [ -e "$plans/$plan" ] || control rm -f "$code/uses/$plan" ;;
  start | answer)
    # An answer comes in as `plan` does, never as a word of a command.
    if [ "$what" = answer ]; then said=$(side answer "$plan" "$live"); else said=$(side begin "$plan" "$live" "${3:-no}"); fi
    if [[ $said =~ ^\{\"begin\":([0-9]+)\}$ ]]; then
      n=${BASH_REMATCH[1]} out=$plans/$plan/run-${BASH_REMATCH[1]}
      # shellcheck disable=SC2016
      systemd-run --quiet --collect --unit="fck-do-$plan-$n" --uid=fck-control --gid=fck-control \
        --working-directory=/ --setenv=HOME=/var/lib/fck-control \
        --setenv=PATH=/opt/fck/node/bin:/usr/local/bin:/usr/bin:/bin \
        --setenv="FCKTORY_HOME=${FCK_HOME_DIR:-/srv/fck/home}" --setenv="FCKTORY_CLOUD_DIR=$plans" \
        --property="StandardOutput=append:$out.out" --property="StandardError=append:$out.out" \
        /usr/local/bin/fck-busy /bin/sh -c 'touch "$1" && shift && exec "$@"' begun "$out.on" \
        /opt/fck/node/bin/node "$code/$sha/bin/fcktory.ts" "do" cloud-side run "$plan" 7>&- 9<&- ||
        reply '{"failed":"systemd did not take the work"}'
      for ((i = 0; i < 300; i++)); do [ -e "$out.on" ] && break; sleep 0.1; done
      [ -e "$out.on" ] || reply '{"failed":"the work did not begin"}'
      said=$(side state "$plan" yes)
    fi ;;
  cancel)
    said=$(side cancel "$plan" "$live")
    if [ $live = yes ] && [[ $said == '{"state":'* ]]; then
      ended=no again=
      # What drives it sees the word within some 10 seconds, and puts away its own boxes.
      for ((i = 0; i < ${FCK_CANCEL_WAIT:-45}; i++)); do going && [ -z "$units" ] && ended=yes && break; sleep 1; done
      # It is only stopped when it was cancelled: else it hands in what it made, and is left to that.
      if [[ $said == *'"cancelled":true'* ]]; then
        if [ $ended = no ]; then
          systemctl stop "fck-do-$plan-*.service"
          if ! going || [ -n "$units" ]; then reply '{"failed":"the work was told to end, and did not yet"}'; fi
          ended=yes
        fi
        [[ $said == *'"already":true'* ]] || again=again
      fi
      [ $ended = no ] || said=$(side cancel "$plan" no $again)
    fi ;;
  state | report) said=$(side "$what" "$plan" "$live") ;;
  bundle)
    # Complete once it is there. Others may ask while it goes over; the machine stays on for it.
    [ -e "$plans/$plan/out.bundle" ] || reply '{"failed":"there is no result to send"}'
    flock --unlock 7
    control cat "$plans/$plan/out.bundle"
    exit ;;
  received)
    said=$(side received "$plan" "$live" "${3:-}")
    [ ! -e "$plans/$plan/received.json" ] || control rm -f "$code/uses/$plan" ;;
  *) reply '{"failed":"not known here"}' ;;
esac
[ -n "$said" ] || said='{"failed":"fcktory said nothing"}'
reply "$said"
