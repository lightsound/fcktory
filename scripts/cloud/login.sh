#!/bin/bash
# クラウドの機械に、claude と codex をまとめてログインさせる。持ち主が Mac で 1 回動かす。
# どちらも、ブラウザで承認してコードを貼るだけ。片方が失敗しても、もう片方は続ける。
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd) lima=$(cd "$(dirname "$0")/../lima" && pwd)
echo "クラウドの機械を起動しています（1 分ほどかかることがあります）"
"$here/fcktory-cloud.sh" up </dev/null || { echo "機械を起動できなかったので、ログインはしていません。" >&2; exit 1; }
"$lima/claude-token.sh" --cloud "$@"; claude=$?
"$lima/codex-login.sh" --cloud; codex=$?
[ $claude = 0 ] && [ $codex = 0 ]
