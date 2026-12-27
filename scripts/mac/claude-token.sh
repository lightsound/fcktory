#!/bin/bash
# fcktory: claude の長期トークン（claude setup-token）を発行し、この Mac の
# ~/.fcktory-claude/oauth-token（フォルダ 0700、ファイル 0600）に保存する。
# 持ち主が手で実行する（ブラウザでの承認が要る）。仮想マシンの側は
# scripts/lima/claude-token.sh。月 1 回を目安に作り直し、漏れたときは
# claude.ai でログアウトしてから実行し直す（docs/design/m2-sandbox.md §9）。
# このスクリプトはトークンを表示せず、コマンド行にも載せない（claude 自身が
# 1 度だけ画面に出すので、端末で直接動かしたときだけ発行し、どう終わっても画面と
# さかのぼれる履歴を消す）。
# claude は使い捨ての HOME で動かし、普段の ~/.claude・~/.claude.json と
# Keychain は sandbox-exec で読み書きとも断つ。
# 保存の後、claude -p を 1 回短く通して使えることを確かめる（--no-check で省ける）。
set -uo pipefail
umask 077

CHECK=true
CLAUDE=$HOME/.local/bin/claude
while [ $# -gt 0 ]; do
  case "$1" in
    --no-check) CHECK=false ;;
    --claude=/*) CLAUDE=${1#--claude=} ;;
    *) echo "使い方: $0 [--no-check] [--claude=/絶対パス]" >&2; exit 2 ;;
  esac
  shift
done

DIR=$HOME/.fcktory-claude
DEST=$DIR/oauth-token

step() { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
ok() { printf '\033[1;32m%s\033[0m\n' "$*"; }
ng() { printf '\033[1;31m%s\033[0m\n' "$*"; }

[ "$(uname)" = Darwin ] || { ng "これは Mac 用です。"; exit 1; }
[ -x "$CLAUDE" ] || { ng "claude が見つかりません（$CLAUDE）。--claude=/絶対パス で教えてください。"; exit 1; }
if [ -L "$DIR" ] || { [ -e "$DIR" ] && [ ! -d "$DIR" ]; } || [ -L "$DEST" ] || [ -d "$DEST" ]; then
  ng "$DIR か、その中の oauth-token が、普通のフォルダ・ファイルではありません。確かめてから、もう一度実行してください。"
  exit 1
fi

# ファイルやパイプにつながっていると、claude が出すトークンがそこに残り、後から消せない。
if ! { [ -t 0 ] && [ -t 1 ] && [ -t 2 ]; }; then
  ng "端末で直接実行してください（出力をファイルやパイプにつなぐと、トークンがそこに残ります）。何も発行していません。" >&2
  exit 1
fi

REAL=$(cd "$HOME" && pwd -P) || exit 1
SCRATCH=$(mktemp -d "${TMPDIR:-/tmp}/fck-claude-token.XXXXXX") || exit 1
NEW=
SHOWN=false # claude の出したものが、画面に残っているかもしれない
UNKEPT=false # 発行したかもしれないトークンを、まだ保存していない
WHY=
wipe() { printf '\033[H\033[2J\033[3J'; SHOWN=false; }
finish() {
  rm -rf "$SCRATCH"
  [ -z "$NEW" ] || rm -f "$NEW"
  if $SHOWN; then wipe; fi
  [ -z "$WHY" ] || ng "$WHY"
  if $UNKEPT; then
    echo "  画面にトークン（sk-ant- で始まる文字列）が出ていたなら、発行済みのトークンは有効です。保存はしていません。"
    echo "  使わないなら取り消してください：claude.ai の 設定 → アカウント → ログインしている場所 で、Claude Code のトークンをログアウトします。"
  fi
}
stop() { WHY=$1; exit "${2:-1}"; }
trap finish EXIT
trap 'stop "途中でやめました。何も保存していません。" 130' INT TERM HUP QUIT

PROFILE='(version 1)
(allow default)
(deny file-read* file-write* (subpath (param "CLAUDE")) (literal (param "CLAUDE_JSON"))
  (subpath (param "KEYCHAINS")) (subpath "/Library/Keychains"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.secd"))
(deny process-exec (literal "/usr/bin/security"))'

# 使い捨ての HOME で claude を動かす。環境変数は、要る物の名前だけを残す。
apart() (
  for name in $(compgen -e); do
    case "$name" in
      PATH|TERM|COLORTERM|LANG|LC_*|USER|LOGNAME|SHELL|TOKEN_FILE|SCRATCH) ;;
      *) unset "$name" 2>/dev/null ;;
    esac
  done
  mkdir -p "$SCRATCH/home" "$SCRATCH/tmp"
  export HOME=$SCRATCH/home CLAUDE_CONFIG_DIR=$SCRATCH/home/.claude TMPDIR=$SCRATCH/tmp DISABLE_AUTOUPDATER=1
  if [ -n "${TOKEN_FILE:-}" ]; then
    CLAUDE_CODE_OAUTH_TOKEN=$(cat "$TOKEN_FILE") || exit 1
    export CLAUDE_CODE_OAUTH_TOKEN
  fi
  cd "$SCRATCH/home" || exit 1
  exec /usr/bin/sandbox-exec -D CLAUDE="$REAL/.claude" -D CLAUDE_JSON="$REAL/.claude.json" \
    -D KEYCHAINS="$REAL/Library/Keychains" -p "$PROFILE" "$@"
)

step "【1/3】トークンを発行します"
echo "  ・ブラウザが開いたら承認してください。開かなければ、下に出る URL をブラウザで開いてください。"
echo "  ・コード（途中に # が入ったもの）を求められたら、ここに貼り付けて Enter を押してください。"
echo "  ・最後に sk-ant- で始まる長い文字列が表示されます。それをコピーしてください。"
echo
SHOWN=true UNKEPT=true
apart "$CLAUDE" setup-token
STATUS=$?
echo
[ $STATUS -eq 0 ] ||
  stop "トークンの発行が最後まで進みませんでした（終了コード $STATUS）。何も保存していません。もう一度最初から実行してください。"

step "【2/3】コピーしたトークンを貼り付けて Enter を押してください（画面には表示されません）"
while :; do
  if ! read -rs -p "  トークン: " T; then
    stop "入力が終わりました。何も保存していません。もう一度最初から実行してください。"
  fi
  echo
  T=$(printf '%s' "$T" | tr -d '[:space:]')
  if [ -z "$T" ]; then
    ng "  → 何も貼り付けられていません。もう一度どうぞ。"
  elif [[ "$T" == *"#"* ]]; then
    ng "  → これはブラウザの承認コード（途中に # が入ったもの）のようです。上の画面の最後に出た sk-ant- で始まる文字列を貼り付けてください。"
  elif [[ "$T" != sk-ant-* ]]; then
    ng "  → sk-ant- で始まっていません。上の画面の最後に出た文字列を貼り付けてください。"
  elif [[ "${T#sk-ant-}" == *sk-ant-* ]]; then
    ng "  → sk-ant- が 2 回以上入っています（貼り付けが重なったようです）。トークン 1 つだけを貼り付けてください。"
  elif [ "${#T}" -gt 200 ]; then
    ng "  → 長すぎます（${#T} 文字）。貼り付けが重なっていないか確かめて、トークン 1 つだけを貼り付けてください。"
  elif [ "${#T}" -lt 40 ] || [[ "$T" == *[!A-Za-z0-9_-]* ]]; then
    ng "  → 形が想定と違います（短すぎるか、使えない文字が入っています）。もう一度どうぞ。"
  else
    # claude が出したトークンを、画面とさかのぼれる履歴から消す。
    wipe
    ok "  → 形は正しそうです（${#T} 文字）。"
    break
  fi
done

step "【3/3】この Mac に保存します"
# 同じフォルダに書いてから置き換える。途中で失敗しても、前のトークンは残る。
if ! { mkdir -p "$DIR" && chmod 700 "$DIR" && NEW=$(mktemp "$DIR/.new.XXXXXX") &&
  printf '%s' "$T" > "$NEW" && chmod 600 "$NEW" && mv -f "$NEW" "$DEST"; }; then
  unset T
  stop "保存に失敗しました。上のエラー文（トークンは含まれません）を教えてください。"
fi
NEW=
UNKEPT=false
EXPECT=${#T}
unset T
trap 'echo; stop "確認の途中でやめました。トークンは保存してあります。" 130' INT TERM HUP QUIT
INFO="$(/usr/bin/stat -f '%Lp' "$DIR") $(/usr/bin/stat -f '%u %Lp %z' "$DEST")"
if [ "$INFO" = "700 $(id -u) 600 $EXPECT" ]; then
  ok "保存できました（$DEST、$EXPECT 文字、権限 600）。"
else
  ng "保存したファイルの確認が合いません（$INFO）。このメッセージを教えてください。"
  exit 1
fi

if ! $CHECK; then
  echo "  （--no-check：claude での確認は省きました）このウィンドウは閉じて大丈夫です。"
  exit 0
fi

step "確認：claude に 1 回だけ短く聞きます（利用枠をほんの少し使います）"
REPLY=$(TOKEN_FILE=$DEST apart /usr/bin/perl -e 'alarm shift; exec @ARGV or exit 127' 120 \
  "$CLAUDE" -p "Reply with the single word OK." --model haiku --max-turns 1 </dev/null 2>&1)
STATUS=$?
if [ $STATUS -eq 0 ] && printf '%s' "$REPLY" | grep -qiw 'ok'; then
  ok "claude が答えました。トークンは使えます。このウィンドウは閉じて大丈夫です。"
else
  ng "claude での確認に失敗しました（終了コード $STATUS）。トークンが正しく貼り付けられていないかもしれません。"
  echo "  claude の答えの最後："
  printf '%s\n' "$REPLY" | tail -5 | sed 's/sk-ant-[A-Za-z0-9_-]*/sk-ant-…/g; s/^/    /'
  exit 1
fi
