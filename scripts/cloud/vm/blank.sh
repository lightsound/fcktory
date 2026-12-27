#!/bin/bash
# Fails when anybody logged in on this machine or work reached it, naming the files and never reading
# them: an image is made only of one that is blank. As root; FCK_ROOT is for the tests.
set -uo pipefail
root=${FCK_ROOT:-}
shopt -s nullglob dotglob
found=(
  "$root"/var/lib/fck-control/claude-oauth-token* "$root"/var/lib/fck-control/codex-locks
  "$root"/var/lib/fck/homes/codex/* "$root"/var/lib/fck/box-homes/*
  "$root"/srv/fck/fcktory "$root"/srv/fck/work/*
  "$root"/{root,home/*,var/lib/fck-control,var/lib/fck-worker}/{.claude*,.codex,.gemini,.fcktory*,.netrc,.npmrc,.git-credentials,.config/{gh,gcloud}}
)
bad=0
for file in "${found[@]}"; do
  if [ -e "$file" ] || [ -L "$file" ]; then echo "not blank: ${file#"$root"/}" >&2; bad=1; fi
done
exit $bad
