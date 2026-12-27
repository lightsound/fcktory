#!/bin/bash
# fcktory: claude の長期トークン（claude setup-token）を発行し、Linux の機械の
# 制御側（fck-control）だけが読める場所に保存する。--cloud なら Google Cloud の機械
# （scripts/cloud/）、無ければこの Mac の仮想マシン fck-sandbox。
# 持ち主が手で実行する。することは、開いたブラウザで承認し、出たコードを貼り付ける
# だけ。トークンは機械の中の claude-login.py が受け取って保存し、画面・コマンド行・
# 記録のどれにも出ない。月 1 回を目安に作り直し、漏れたときは claude.ai でログアウト
# してから実行し直す（docs/design/m2-sandbox.md §9）。
# 保存先は src/sandbox/claude/token.ts の CLAUDE_TOKEN_FILE と同じ。
# 保存の後、Box の外で claude -p を 1 回短く通して使えることを確かめる
# （--no-check で省ける）。
set -uo pipefail

CHECK=true
for arg; do
  case "$arg" in
    --no-check) CHECK=false ;;
    --cloud) GUEST=cloud ;;
    *) echo "使い方: $0 [--cloud] [--no-check]" >&2; exit 2 ;;
  esac
done
here=$(cd "$(dirname "$0")" && pwd)
. "$here/guest.sh"

CLAUDE=/opt/fck/vendors/claude/bin/claude
DEST=/var/lib/fck-control/claude-oauth-token

step "claude のログイン"
echo "  機械を起動しています（1 分ほどかかることがあります）"
guest_up </dev/null || { ng "機械を起動できませんでした。"; exit 1; }

pipes=$(mktemp -d)
trap 'exec 3>&- 4<&-; rm -rf "$pipes"' EXIT
mkfifo -m 600 "$pipes/in" "$pipes/out"
guest sudo -u fck-control -H $BUSY /usr/bin/python3 -I -c "$(cat "$here/claude-login.py")" "$CLAUDE" "$DEST" \
  < "$pipes/in" > "$pipes/out" &
exec 3> "$pipes/in" 4< "$pipes/out"

SAVED=false
while IFS= read -r line <&4; do
  case "$line" in
    "URL "*)
      url=${line#URL }
      [[ $url =~ ^https://(claude\.com|claude\.ai|platform\.claude\.com|console\.anthropic\.com)/[]A-Za-z0-9/_.~?=\&%:+,@#-]+$ ]] ||
        { ng "思っていたものと違う URL が来たので、開きませんでした。"; exit 1; }
      echo "  ブラウザを開きます。承認すると、コードが出ます。開かないときは、この URL を開いてください："
      echo "  $url"
      [ -n "${FCK_LOGIN_NO_OPEN:-}" ] || open "$url" 2>/dev/null || true
      code=
      while [ -z "$code" ]; do
        read -rs -p "  コードを貼り付けて Enter（画面には表示されません）: " code || { echo; exit 1; }
        code=$(printf '%s' "$code" | tr -d '[:space:]')
        echo
      done
      printf '%s\n' "$code" >&3
      unset code
      echo "  確かめています" ;;
    "SAVED "*) SAVED=true ;;
    "FAILED the code was not accepted") ng "コードが受け付けられませんでした。もう一度実行して、新しく出たコードを貼り付けてください。" ;;
    "FAILED "*) ng "うまくいきませんでした（${line#FAILED }）。もう一度実行してください。" ;;
  esac
done
$SAVED || { ng "トークンは保存していません。"; exit 1; }
ok "トークンを保存しました。"

$CHECK || exit 0
echo "  claude に 1 回だけ短く聞きます（利用枠をほんの少し使います）"
# トークンは sudo の後ろのシェルがファイルから読む。コマンド行には '$(cat …)' という
# 文字のままで、値は載らない。HOME は使い捨て（何も残さない）。
# shellcheck disable=SC2016
REPLY=$(guest sudo -u fck-control $BUSY sh -c '
  h=$(mktemp -d) || exit 1
  trap "rm -rf \"\$h\"" EXIT INT TERM
  cd "$h"
  CLAUDE_CODE_OAUTH_TOKEN=$(cat "$1") HOME=$h DISABLE_AUTOUPDATER=1 \
    timeout 120 "$2" -p "Reply with the single word OK." --model haiku --max-turns 1 </dev/null
' check "$DEST" "$CLAUDE" 2>&1 </dev/null)
STATUS=$?
if [ $STATUS -eq 0 ] && grep -qiw 'ok' <<<"$REPLY"; then
  ok "claude が答えました。使えます。"
else
  ng "claude での確認に失敗しました（終了コード $STATUS）。"
  printf '%s\n' "$REPLY" | tail -5 | tr -d '\000-\010\013-\037\177' | sed 's/sk-ant-[A-Za-z0-9_-]*/sk-ant-…/g; s/^/    /'
  exit 1
fi
