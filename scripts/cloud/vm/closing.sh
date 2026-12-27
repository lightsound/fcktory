# shellcheck shell=bash
# Sourced by idle.sh and close.sh, which turn the machine off. `closing` is the lock of the one that
# does; `closed` says to busy.sh that no more work is taken. Both are in `dir`.
# shellcheck disable=SC2154
turn_off() {
  touch "$dir/closed" || return 1
  # The job that `systemctl poweroff` makes, but not by way of logind, which may put it off without a
  # word: a job is there as soon as this returns.
  systemctl start --no-block --job-mode=replace-irreversibly poweroff.target || { rm -f "$dir/closed"; return 1; }
}
# Whether systemd is turning the machine off. What cannot be told counts as so: work that is taken is
# cut off if it is.
turning_off() {
  local state jobs
  state=$(systemctl is-system-running) || true
  case $state in
    '' | stopping | unknown | offline) return 0 ;;
  esac
  jobs=$(systemctl list-jobs --no-legend) || return 0
  [[ $jobs =~ (poweroff|halt|reboot|kexec|shutdown)\.target ]]
}
