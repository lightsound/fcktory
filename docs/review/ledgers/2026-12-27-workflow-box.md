# 台帳：Linux の箱で自作の工程（`.ts`）を読む（#55）

- 前後の出力：`~/.cache/fcktory-reviews/2026-12-27-cloud-bun/red/workflow-box.txt`（前、`a04faec`）と `workflow-box-after.txt`（後）。中核は変えていない。

| 起きたこと | 原因 | 扱い |
|---|---|---|
| Linux では自作の工程を 1 つも読めない（`bwrap: Can't chdir to /tmp/fcktory-wf-…: Permission denied`。`48c7ba5` から） | 箱に渡すフォルダが `0700`・ファイルが `0400` で、箱は別の利用者 `fck-worker` として動く | 直した。`0700` のまま中身を書き終え、最後に箱と共有するグループ `fck-tree` へ渡す。ファイルは `0440`、フォルダは `0710`（通れるが、一覧は見えない）。ほかの利用者は入れず、箱も書き換えられない |
| それが分からなかった | 本物の箱の試験 `stage4-flow.it.test.ts` は Linux でも動く作りだが、VM の試験の一覧は `test/sandbox` と `test/tree` だけだった | 一覧に足した（`fcktory-cloud.sh test`・`scripts/lima/test.sh`）。箱から見た権限も確かめる |
| `repo-checks.test.ts`「makes none where a registered workflow has another command of that id」が VM で毎回落ちる（`stdin: write EPIPE`） | 上とは別。このファイルは Mac のふりをする（`asMac`）ので、Linux でも `sandbox-exec` を起動しようとする | Mac の箱を起動できない機械では飛ばす（`canStartMacBoxes`、ほかの試験と同じ）。Mac と、身代わりのある借りた機械では今までどおり動く |

- 箱のグループの番号の調べ方は、状態のフォルダを作る所（`src/cli/live.ts`）と 1 つにした（`src/sandbox/linux/shared-group.ts`）。
- `2026-12-27-cloud-bun.md` に、3 つ目も 1 つ目のせいと書いたのは誤り。正しくはこの表。

## 監査（2026-12-27、`gpt-6.2-sol`・`gemini-4-neon`。どちらも APPROVED）

| 指摘（どちらも Non-Blocking） | 扱い |
|---|---|
| 箱のグループへ渡す所（`chown`）で失敗すると、作りかけのフォルダが `/tmp/fcktory-wf-…` に残る | 直した。フォルダを作った時点で片づけを登録し、中身はその後に書く。試験 1 件（直す前は残って落ちる） |
| グループの番号を、ドライバは `getent`、工程の読み込みは `/etc/group` で調べる | 直さない。用意した機械（`provision.sh`）ではグループがその機械の `/etc/group` にあり、同じ番号になる |
