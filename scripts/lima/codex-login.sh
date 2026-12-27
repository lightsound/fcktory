#!/bin/bash
# fcktory: codex を、Linux の機械の、工場専用の HOME（/var/lib/fck/homes/codex、fck-worker の
# 0700）にログインさせる。--cloud なら Google Cloud の機械（scripts/cloud/）、無ければこの
# Mac の仮想マシン fck-sandbox。
# 持ち主が手で実行する。することは、開いたブラウザで、表示された（クリップボードにも
# 入る）使い捨てのコードを貼り付けて承認するだけ。ログイン情報は機械の外に出ない。
# ログイン済みなら何もしない（--again でやり直す）。codex が仕事をしている間は断る
# （機械の中の codex-login.py が、仕事と同じロックを取る）。
set -uo pipefail

AGAIN=once
for arg; do
  case "$arg" in
    --again) AGAIN=again ;;
    --cloud) GUEST=cloud ;;
    *) echo "使い方: $0 [--cloud] [--again]" >&2; exit 2 ;;
  esac
done
here=$(cd "$(dirname "$0")" && pwd)
. "$here/guest.sh"

step "codex のログイン"
guest_up </dev/null || { ng "機械を起動できませんでした。"; exit 1; }

pipes=$(mktemp -d)
trap 'exec 3>&- 4<&-; rm -rf "$pipes"' EXIT
mkfifo -m 600 "$pipes/in" "$pipes/out"
guest sudo -u fck-control -H $BUSY /usr/bin/python3 -I -c "$(cat "$here/codex-login.py")" \
  /opt/fck/vendors/codex/bin/codex /var/lib/fck/homes/codex /var/lib/fck-control/codex-locks "$AGAIN" \
  sudo -n -u fck-worker < "$pipes/in" > "$pipes/out" &
exec 3> "$pipes/in" 4< "$pipes/out" # what it reads ends with this script

URL='' DONE=false
while IFS= read -r line <&4; do
  case "$line" in
    "URL https://auth.openai.com/"*) URL=$(printf '%s' "${line#URL }" | tr -cd 'A-Za-z0-9/_.?=&%:-') ;;
    "CODE "*)
      CODE=$(printf '%s' "${line#CODE }" | tr -cd 'A-Z0-9-')
      echo "  ブラウザを開きます。開かないときは、この URL を開いてください： $URL"
      echo "  このコードを貼り付けて承認してください（クリップボードに入れました。15 分で切れます）： $CODE"
      if [ -z "${FCK_LOGIN_NO_OPEN:-}" ]; then
        printf '%s' "$CODE" | pbcopy 2>/dev/null
        open "$URL" 2>/dev/null
      fi
      echo "  承認を待っています" ;;
    ALREADY) DONE=true; ok "もうログインしています（やり直すときは --again）。" ;;
    SAVED) DONE=true; ok "codex にログインしました。" ;;
    "FAILED codex is working") ng "codex が仕事をしている最中です。終わってから、もう一度実行してください。"; exit 1 ;;
    "FAILED it was not approved") ng "承認されないまま終わりました。もう一度実行してください。" ;;
    "FAILED "*) ng "うまくいきませんでした。もう一度実行してください。" ;;
  esac
done
$DONE && exit 0
ng "ログインできませんでした。"
echo "  「デバイスコード」が使えないと出たときは、ChatGPT の 設定 → セキュリティ で、Codex のデバイスコードでのログインを許可してください。"
exit 1
