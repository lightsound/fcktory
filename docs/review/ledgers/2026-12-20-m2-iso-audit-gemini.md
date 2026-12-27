# #19 隔離層（m2-iso）Gemini 監査 1 回目の台帳

- 監査：Gemini、対象 `4459a6c`、判定 CHANGES_REQUESTED（Blocking 8・Non-Blocking 8・仮説 3）。全文は親が保管（`/tmp/fck-parent/audit-19-gemini.md`）。
- 仕分け：親（2026-12-20）。直したものは RED 先行で、落ちた出力を下に記録する。

| ID | 主張 | 場所 | 区分 | 処分 | commit・根拠 |
|---|---|---|---|---|---|
| B1 | broker ソケットに TRACE などを送ると未捕捉の例外で制御側が落ちる | `src/sandbox/serve-socket.ts` | 安全 | fixed-now | `b5aa1e4`、下記「B1〜B3」 |
| B2 | broker ソケットに本文・接続数・時間の上限がない | `src/sandbox/serve-socket.ts`・`src/mcp/submit.ts` | 安全 | fixed-now | `b5aa1e4`、下記「B1〜B3」 |
| B3 | `splitHead` が終端済みの 8 KiB 超を通す、プロキシに接続数・ヘッド・上流の時間の上限がない | `src/sandbox/connect-policy.ts`・`src/sandbox/proxy.ts` | 安全 | fixed-now | `b5aa1e4`、下記「B1〜B3」 |
| B4 | Mac で rw の中の ro が書ける | `src/sandbox/mac/sbpl.ts` | 安全 | fixed-now | 下記「B4〜N7」 |
| B5 | Mac で作業木の symlink がネストのマウントに掛かると外が許可される（H3 も同じ検査で） | `src/sandbox/mac/driver.ts` | 安全 | fixed-now | 下記「B4〜N7」 |
| B6 | Mac で hide の中の Unix ソケットに届く | `src/sandbox/mac/sbpl.ts` | 安全 | fixed-now | 下記「B4〜N7」 |
| B7 | Mac の Box から `launchctl print gui/<uid>` が読める | `src/sandbox/mac/sbpl.ts`・`test/sandbox/conformance.ts` | 安全 | fixed-now | 下記「B4〜N7」 |
| B8 | D2・D4・D12・D17・D19 が拒否そのものを確かめていない | `test/sandbox/conformance.ts` | 安全（テスト） | fixed-now | 下記「B4〜N7」 |
| N1 | `buildClaudeArgs` が HTTP の mcp-config のまま | `src/sandbox/claude/args.ts` | 安全以外 | fixed-now | 下記「B4〜N7」 |
| N2 | Mac の記録で pid 1 を許す | `src/sandbox/mac/records.ts` | 手組みのみ | fixed-now | 下記「B4〜N7」 |
| N3 | Mac の解放処理が途中の中断でデッドロック | `src/sandbox/mac/driver.ts` | 安全以外 | fixed-now | 下記「B4〜N7」 |
| N4 | Mac で broker の host と box の不一致を拒否しない | `src/sandbox/mac/driver.ts` | 手組みのみ | fixed-now | 下記「B4〜N7」 |
| N5 | secret-scan の `**`・鍵の種別・複数行の秘密 | `src/sandbox/claude/secret-scan.ts` | 安全以外 | fixed-now | 下記「B4〜N7」 |
| N6 | `declared[port]` に `Object.hasOwn` がない | `src/mcp/submit.ts` | 安全以外 | fixed-now | 下記「B4〜N7」 |
| N7 | boxDir の権限・ps のロケール | 両 driver | 設計上の異議 | fixed-now | 下記「B4〜N7」 |
| N7 | sweep が複数の制御プロセスで衝突 | 両 driver | 設計上の異議 | confirmed-open | 1 ホスト 1 制御プロセスの前提。並走を許すときに制御プロセスごとの識別子で分ける |
| N8 | oracle ファイルがない・mutator-disable の除外 | `test/sandbox/**` | 設計上の異議 | confirmed-open | 2026-12-20 の進め方で I/O 層は適合テストが主。異常入力の回帰テストは B1〜B8 で足す |
| H1 | 符号化・分割した秘密は scanSealed をすり抜ける | `src/sandbox/claude/secret-scan.ts` | 仮説 | confirmed-open | 平文の事故防止に限る。意図的な持ち出しは 8c（使い捨て HOME）と人の Gate で扱う |
| H2 | 実 claude の通信先・作業木の CLAUDE.md・使い捨て HOME | `src/sandbox/claude/args.ts` | 仮説 | confirmed-open | 通信先はカナリアで api.anthropic.com だけと確認。CLAUDE.md と HOME は「本物の ClaudeExecutor」の単位で実測 |
| H3 | Linux の hide が symlink のときの揺れ | `src/sandbox/linux/driver.ts` | 仮説 | fixed-now | 下記「B4〜N7」（B5 と同じ検査で fail closed） |
| 8a | sudoers の `ALL=(fck-worker) NOPASSWD: ALL` | `scripts/lima/provision.sh` | 設計 | accepted-design | 降格だけで root に届かない（監査も延期に同意） |
| 8b | Mac の Tool Box が loopback に届く | `src/sandbox/mac/driver.ts` | 安全 | fixed-now | 下記「B4〜N7」（既定を network none に） |
| 8c | ベンダー HOME の持ち越し | 設計 | 安全 | design-decision | Box ごとの使い捨て HOME を採る。実装は「本物の ClaudeExecutor」の単位。それまで決まった指示のカナリア以外で本物の claude を動かさない |
| 8d | Mac で `/` の一覧が読める | `src/sandbox/mac/sbpl.ts` | 設計 | accepted-design | dyld に必要。見えるのは標準の名前だけ |

## B1〜B3（制御側の DoS）

RED（変更前、26 件失敗）：

```text
× serve-socket.test.ts > answers TRACE with 405 and keeps serving（応答なしのまま 3 s で打ち切り）
× serve-socket.test.ts > answers an absolute-form target with 400 instead of crashing
× serve-socket.test.ts > refuses a declared body over the limit with 413 without calling the handler
× serve-socket.test.ts > cuts a chunked body at the limit and answers 413
× serve-socket.test.ts > closes connections beyond the limit at once
× serve-socket.test.ts > drops a head that never ends
× serve-socket.test.ts > brokerRequestProblem ×15（未実装）
× connect-policy.test.ts > splitHead > refuses a complete head longer than 8 KiB, blank line included
× proxy.test.ts > refuses a complete head longer than 8 KiB, sent at once or in two parts
× proxy.test.ts > drops a client whose head never ends
× proxy.test.ts > answers 502 when resolution or the upstream connection hangs
× proxy.test.ts > closes connections beyond the limit at once
```

直したこと：

- broker ソケット：メソッド（POST・GET・DELETE）と origin-form のパス、宣言された本文の長さを `Request` を作る前に検査する（`brokerRequestProblem`、405・400・413）。本文は 1 MiB で切って 413、接続は 16 まで、ヘッドは 5 秒・リクエストは 30 秒。1 件の処理全体を try で包み、例外は 500 か切断にする。
- プロキシ：`splitHead` は終端済みでも 8 KiB を超えたら too-large。接続は 32 まで、ヘッドは 5 秒（ヘッドが揃ったら外す）、名前解決と上流への接続はそれぞれ 15 秒で 502。

## B4〜N7（Mac の隔離、偽陽性のテスト、カナリアの残り）

RED（変更前のコードで落ちたもの）：

```text
mac/sbpl.test.ts（3 件）
× denies writes to a read mount inside a write mount after the write allow (audit B4)
× refuses Unix sockets under a hidden path (audit B6)
× refuses running launchctl, which reads launchd's GUI domain (audit B7)
mac.it.test.ts、変更前の sbpl.ts で（FCK_SANDBOX_IT=mac）
× D3 refuses writes to a read-only mount inside a write mount, and renaming it
× D6 refuses Unix sockets under a hidden path
× D17 cannot reach the worker's service manager, sudo or the control plane
mac.it.test.ts、変更前の mac/driver.ts で
× D5 refuses to open when a nested mount or hidden path is a symlink out of its mount
× D8 refuses raw TCP and UDP (none)（ホストの loopback の実ポートに届いた：8b）
× D12 gives a box without network no proxy, and no way to another box's proxy
× A4 allows loopback inside a box that asks for it
spec.test.ts：nestedSymlinks（未実装で import が落ちる）
linux/systemd-args.test.ts：signalTargets（未実装）
claude/args.test.ts：43 件（stdio のブリッジ・maxTurns の形に書き換えた期待）
claude/secret-scan.test.ts（3 件）：lone **、sk-ant-admin01-、複数行の knownSecrets
test/mcp/submit.test.ts：submit_toString・submit_constructor・submit___proto__ が -32602 にならず、試行回数も壊れた
```

Linux の SIGTERM の終了コード（カナリアの残り）は、VM で `systemd-run` を直接動かして再現した：SIGTERM で死んだ `sleep`・node は `rc=0`、unit は `LoadState=not-found`。原因は bwrap 自身に SIGTERM が届き、systemd がそれを正常停止と数えること。

直したこと：

- B4：SBPL のマウント規則を浅い順に出し、`rw` の中の `ro` には `rw` の allow の後で書込と Unix ソケットの bind を拒否、改名も拒否。
- B5・H3：純関数 `nestedSymlinks`（spec.ts）で、入れ子のマウントと `hide` の経路に symlink があれば両ドライバとも起動前に `LaunchFailed`。
- B6：`hide` の下の Unix ソケットの bind・接続を拒否。
- B7：SBPL では塞げない（`mach-bootstrap`・`mach*` を足しても `launchctl print` が読めた、macOS 27.2）。`/bin/launchctl` の実行だけ拒否し、能力 `hidesHostServices`（Linux true・Mac false）として宣言、設計メモ §6 に制約を書いた。D17 に `launchctl print` を足した。
- B8：D2・D4 はコマンドごとの終了コード（D2 は OS ごとに実在し、ホストでは一覧できるディレクトリ）、D12 は実際に開いた別の AI Box のプロキシへの接続、D8 はホストの loopback の実ポート、D17 は `XDG_RUNTIME_DIR` 付き、D19 は Box の中から禁止 syscall を実際に呼んで errno を確かめる。
- 8b：Mac の Tool Box の既定を IP なし（`none`）にし、`network: loopback` を明示したときだけホストの loopback を許す。A4 は `loopback` の Box で確かめ、`none` では `privateLoopback` のドライバだけが loopback を使えることを確かめる。
- Linux の SIGTERM：`terminate` は cgroup の中の bwrap 以外にだけ SIGTERM を送る（純関数 `signalTargets`）。A7 は `{ code: 0, reason: "terminated" }` を確かめ、trap しないコマンドが 143 か SIGTERM で報告されることも足した。
- N1：`buildClaudeArgs` は stdio のブリッジ（`mcpBridge`）を渡し、`--max-turns` を必ず付ける。トークンを `${FCK_BROKER_TOKEN}` で Box の環境変数から渡す形は、本物のカナリア 2 回目（上限 3 回のうち）でツールが現れず封印されなかったので採らず、設定の `env` に書く形（1 回目で通ったもの）に戻した。argv に出るが、読めるのは同じ Box と制御側だけ。
- ターン数：カナリアは `maxTurns: 6`（1 回の submit に 3 ターン要った）。
- N2：記録の pid は 2 以上、`signalGroup` も 2 未満には送らない。`records.test.ts` の「pid 1 を受け付ける」期待は、POSIX の `kill(-1)` が全プロセスを意味するという根拠で書き換えた。
- N3：解放処理は `exited` ではなく子プロセスの終了そのものを待つ。
- N4：Mac で `broker.host !== broker.box` は `Unsupported`。
- N5：単独の `**` は全パス、`sk-ant-` の種別は 2〜10 文字、改行を含む `knownSecrets` はファイル全体で照合。
- N6：`declared[port]` は `Object.hasOwn` を通してから引く。
- N7：Linux の boxDir は `0711`、Mac の `ps -o lstart=` は `LC_ALL=C` で `/bin/ps`。

## 中核だけのミューテーション（`verify diff --base origin/main`、main `03a9113` の上）

- 1 回目：Survived 16・NoCoverage 1・RuntimeError 0（212.9 秒、1022 件）。生き残りはすべて今回の修正で足したコード：`spec.ts` の `nestedSymlinks`（8）、`mac/sbpl.ts` の深さ順と規則の行（4）、`linux/systemd-args.ts` の `signalTargets` の正規表現（2）、`claude/secret-scan.ts` の複数行の秘密（3）。
- 穴埋め（約 10 分）：
  - テストを足した：ホストの並びが深さ順でない入れ子・同じホストの 2 つのマウント・ホストが `/` のマウント、深さ（文字数や入力順でない）で並ぶマウントの規則、規則以外の行が無いこと、`signalTargets` の行全体の数字、複数行の秘密が無いとき・ファイルの先頭にあるとき。
  - 等価だったのでコードを簡単にした：`scanSealed` で 1 行ずつの照合から複数行の秘密を外す filter（改行を含む値は 1 行の中に現れない）、`nestedSymlinks` の「最も深い」含むマウントの選択（深い方のマウント自身が浅い方に対して検査されるので、どれを根にしても見つかる symlink は同じ）を `find` に置き換えた。
- `--only` と、4 ファイルを絞った再実行（`--since origin/main --include …`）で Survived 0・NoCoverage 0（Killed 469、Timeout 1）。

## 2 往復目（Gemini、APPROVED、Non-Blocking 3 件）

| ID | 主張 | 処分 | 根拠 |
|---|---|---|---|
| R2-N1 | 終了済みの unit で `ControlGroup` が空だと、`terminate` がルート cgroup の `cgroup.procs` を読む | fixed-now | `cgroupProcsPath`（`src/sandbox/linux/cgroup.ts`）が、自分の unit で終わる絶対パス以外（空・`/`・相対・別の unit・`..`）では読まない。RED：モジュールが無く `cgroup.test.ts` が落ちた |
| R2-N2 | プロキシのヘッド待ちがアイドルタイマーで、1 バイトずつの送信で居座れる | fixed-now | 接続からの絶対期限に変えた（ヘッドが揃うか切断で解除）。RED：`proxy.test.ts` の「drops a client that trickles its head a byte at a time」が 3 秒たっても切れずに落ちた |
| R2-N3 | Linux で作業木の外の host を作業木の中の box にネストするとき、box 側の経路の symlink を事前に検査しない | confirmed-open | bwrap が `Can't mkdir` で起動に失敗する（fail-closed、Gemini が Lima で確認）ので隔離は破れない。起動前のエラーに揃えたくなったら、`nestedSymlinks` で box 側の経路も `hostPathOf(containers, mount.box)` で検査する |

## 3a-1（TreeStore・使い捨て HOME）Gemini 監査 1 回目

- 対象 `77ead03`、判定 CHANGES_REQUESTED（Blocking 6）。全文は親が保管（`/tmp/fck-parent/audit-3a1-gemini.md`）。仕分けは親（2026-12-20）。

| ID | 主張 | 処分 | 根拠・RED |
|---|---|---|---|
| B1 | Box が `.credentials.json` を FIFO・`/dev/zero`・外への symlink に差し替えると、解放時に制御側がハング・OOM・外のファイルの読み書き | design-decision（保留） | 持ち主の判断待ち。長期トークンを環境変数で渡す案が通れば、書き戻しのコードごと消える。それまで手を付けない |
| B2 | `chmod 000`・`500` のディレクトリを残されると HOME を消せず、Linux は失敗を無視して持ち越し、Mac は未捕捉の defect | fixed-now | 消す前に symlink を辿らず親から `u+rwx` を戻し、残れば失敗。開くときに消せなければ起動を止める。RED：`ephemeral-home.test.ts` の 0o000・0o500 が `ENOTEMPTY` で落ち、一時ファイル名の例と `omit` の例も落ちた。Linux は `home.it.test.ts`（本物の Box と `workerHomeFs`）で確かめた |
| B3 | `credentialsWriteBack` が accountUuid の省略を許す・大きさや期限の上限が無い | design-decision（保留） | B1 と同じ |
| B4 | 作業木の `.gitattributes` が snapshot と materialize に効く | fixed-now | `attr.tree=<空ツリー>`・`core.attributesFile=/dev/null`・`GIT_ATTR_NOSYSTEM=1`、置き場は `--object-format=sha1`。RED：`store.test.ts` の 3 例（eol=crlf・ident・working-tree-encoding）がすべて落ちた（展開後の内容、または置き場の blob が変わった） |
| B5 | `openForReading` が `chmod 000` のディレクトリで失敗し、snapshot も後片付けもできない | fixed-now | 本番の部品 `openForReadingAs`（2 段の find）。`tree.it.test.ts` で 3 段の `chmod 000` を取り込み、制御側が作業木を消せることを確かめた（RED は監査の Lima での再現） |
| B6 | `workerHomeFs` がどこでも試されていない | fixed-now | `test/sandbox/claude/home.it.test.ts`（Lima、本物の Box） |
| N1 | 書き戻しの一時ファイル名が固定 | fixed-now | 手元は乱数＋排他作成、Linux は `mktemp`。RED：固定名の場所にディレクトリを置くと書き戻しが黙って失敗した |
| N2 | 実行ビットのあるファイルに `g+x` が付かない | fixed-now | `g+rwX`。RED：umask 077 で 0760 になった。あわせて、展開したツリーのディレクトリへの symlink を辿って外の権限を変えていたことも見つけて直した（RED：外のファイルが 0600 から変わった） |
| N3 | snapshot に大きさ・件数・時間の上限が無い | confirmed-open | 3b の SnapshotToolRunner の単位で上限と GC を決める |
| N4 | コミットの無い入れ子のリポジトリ・外の gitdir を指す `.git` が NestedRepository にならない | fixed-now | git を呼ぶ前に作業木の `.git`（ディレクトリ・ファイル・symlink）を symlink を辿らず探す（`nestedGitEntries`）。RED：4 例が落ちた（`.git` の symlink では、Node の再帰の readdir が `/etc` まで辿っていた） |
| N5 | 重複したコメント・待つ上限が長いテストの検出力 | fixed-now（コメント）／accepted-design（待ち時間） | コメントは消した。待ち時間は混雑に強くするための選択で、上限の値の配線は単体テストで見る |
| D1 | 書き戻しのモデル自体が危ない | design-decision（保留） | B1 と同じ。`openEphemeralHome` に `credentials: "omit"` を足し、長期トークンの形に差し替えられるようにした |
| D2 | 本番の `trees.git` と scratch の置き場 | design-decision | `fck-worker` から届かない場所（`/var/lib/fck-control`、0700）に置くと設計メモ §8 に書いた。配線は 3a-2 |
| H1 | Box が生きている間の snapshot | confirmed-open | 3a-2 の「止めてから取り込む」（freeze）で塞ぐ |
| H2 | 本物の claude が最小の HOME で動くか・更新できるか | confirmed-open | 動くことは本物で確かめた（3a-1）。更新と書き戻しは B1 の決定次第 |

### 3a-1 の中核だけのミューテーション（`verify diff --base origin/main`）

- 1 回目：Survived 23・NoCoverage 8（70.6 秒）。すべて今回の修正か 3a-1 のコード（`src/tree/**`・`claude/home.ts`）。
- 穴埋め（約 15 分）：失敗の文と理由の名前、`TreeError`・`TreeStore` の名前、`GIT_INDEX_FILE` を env に入れないこと（`undefined` でも入ると child_process が文字列 "undefined" を渡す）、symlink の先の権限を変えないこと、`openForReadingAs` を手元で自分の UID で走らせる（3 段の `chmod 000` と失敗の文）、資格情報の持ち主を名乗らない保存中のログイン。
- 簡単にして消したもの（等価・到達不能）：`parseJson` の catch、git の `maxBuffer`（出力はオブジェクト名だけ）、`execFile` の `encoding`（既定が utf8）、取り込んだ後の gitlink の確認と `newGitlinks`（gitlink は作業木の `.git` からしか生まれず、事前の `nestedGitEntries` がすべて拒否する）。
- 再実行（`--since origin/main --include 'src/tree/**' --include src/sandbox/claude/home.ts`）：Survived 1 → 上の `encoding` を消して 0。Killed 211。
- 途中で見つかったこと：BSD（Mac）の `chmod` はモードの後の `--` をファイル名と読む。`find` が渡すパスは絶対パスなので `--` を外した。

### 3a-1 Gemini 監査 2 往復目（最後）

- 対象 `cee4169`、判定 CHANGES_REQUESTED（Blocking 3）。全文は親が保管（`/tmp/fck-parent/audit-3a1-gemini-r2.md`）。これで 3a-1 の監査は打ち切り。

| ID | 主張 | 処分 | 根拠・RED |
|---|---|---|---|
| R2-B1 | macOS で `sub/.GIT` が `nestedGitEntries` を素通りし、gitlink の封印（ファイルの消失）と、`.GIT/commondir` の symlink を通じた制御側のファイルの中身のエラー文への漏れ（`newGitlinks` を消したことによる退行） | fixed-now | 照合を大文字小文字・HFS+ の無視文字・NTFS の末尾のドットと空白・`git~1` に広げ、`newGitlinks` を二重の守りとして戻した（到達しない枝は理由付きで mutator から外した）。作業木を読む `git add` の失敗では git のエラー文を入れない。RED：`git-args.test.ts` の 8 綴りと `newGitlinks`、`store.test.ts` の `.GIT` の例が落ちた |
| R2-B2 | `credentials: "omit"` でも解放時に `.credentials.json` を読み、FIFO や `/dev/zero` で制御側が止まる・落ちる | fixed-now | omit では一切読まない。file でも、symlink を辿らない 64 KiB 以下の通常のファイルだけ、Linux は 5 秒で打ち切る。RED：omit・file × FIFO・`/dev/zero`・2 MiB の 6 例で、vitest ごと 120 秒で打ち切られた |
| R2-B3 | `mkfifo .gitignore` で `git add` が永久に止まる | fixed-now | 事前の走査で FIFO・ソケット・デバイスを `SpecialFile` で拒否、git の呼び出しはすべて時間の上限で殺す。RED：`.gitignore`・`sub/.gitignore` の FIFO で 5 秒の上限まで止まり、`pipe` は SpecialFile にならなかった |
| R2-N1 | Mac の HOME の削除の `chmod` が symlink を辿りうる（残った孫プロセスとの競合） | fixed-now | macOS は `/bin/chmod -R -P u+rwx`（物理走査、`fchmodat` の NOFOLLOW）。Node の `open`＋`fchmod` は 000 のディレクトリで EACCES、`lchmodSync` もディレクトリで EISDIR だった（Mac で確かめた）。Linux の本番は worker の `find` |
| R2-N2 | 413 の後、catch の `res.destroy()` で応答が消える | fixed-now | overflow のときは何もしない。まとめて送る chunked の回帰テストを足した（手元では 20 回試しても RED にならなかった。タイミング次第の競合で、Gemini の Mac では既存のテストが実際に落ちた） |
| R2-N3 | カナリアの偽モードの不整合・`storedChangedSince` の `-type f`・acquire 途中の失敗で平文が残る | confirmed-open | 偽モードはカナリアの仕掛けの中だけ。`-type f` は symlink の差し替えも見たほうがよいが、保存の HOME を書くのは制御側だけで、カナリアの報告用。acquire の途中の失敗は、次に同じ id を開くときに消すか起動を止める（B2）。資格情報の扱いが決まる単位（B1・B3）で見直す |
| R2-N4 | `attr.tree` の git の版の下限と、設計メモの `newGitlinks` の記述 | fixed-now | `--attr-source`（2.40 以上、古い版では確実にエラー）に替え、設計メモに下限を書いた。`newGitlinks` は戻したので記述と一致 |

#### 2 往復目の修正の後始末

- **R2-N2 の追加の修正**：overflow のときに `destroy` しないだけでは足りず、混雑の中で「chunked の本文を上限で切って 413」がまた落ちた（Box がまだ本文を送っている最中に閉じると、相手側でリセットが起き、413 が捨てられる）。拒否はすべて、本文を読み捨ててから答える（`refuseAfterBody`、リクエストの時間の上限で切れる）。負荷 36 の中で 30 回中 0 回。
- **テストの変更**：`tree.it.test.ts` の Box が作っていた FIFO（`pipe`）は、R2-B3 で拒否するようになったので外した（FIFO の拒否は `store.test.ts` が Lima でも確かめる）。時間切れのテストは、Linux の git が 1 ms 以内に終わって時間切れにならなかったので、ファイル 2000 個の取り込みにした。
- **中核だけのミューテーション**：`verify diff --base cee4169`（main は `a261207` に進んでいたので分岐点を基準にした）は 2 回とも、変異の前の素の実行で担当外のエンジンのテスト（`simulate.oracle`・`simulate.test`・`failure.test` の時間切れ）が落ちて止まった（負荷 8〜11、計測付き）。そこで同じ指定（`--since cee4169 --include-test-changes --scope scope --shared-cache -j 4 --include 'src/tree/**' --include src/sandbox/claude/home.ts`）で、テストを `test/tree`・`test/sandbox` に絞った一時の vitest 設定（commit していない）で mutator を直接回した。
  - 1 回目：Survived 7・NoCoverage 3（202 秒）。HFS+ の無視文字が 2 つ・末尾のドットが 2 つの綴り、`SpecialFile` の文、`git add` の失敗で git の言葉を入れないこと（読めないファイルで確かめる）をテストに足した。git の `cwd` はどちらに変えても同じ（`--work-tree` を明示している）なので消した。事後の gitlink の確認のブロックは、1 行の除外では中の文に届かなかったので範囲（`mutator-disable`〜`mutator-enable`）で除外した。
  - 2 回目：Survived 0・NoCoverage 0（Killed 224、除外 8、98 秒）。

## 3a-2（Box の止め方・世代つき sweep・長期トークン）Gemini 監査 1 回目

- 対象 `5607b3c..3b78ed6`、判定 CHANGES_REQUESTED（Blocking 5、すべて安全・再現済み）。全文は親が保管（`/tmp/fck-parent/audit-3a2-gemini.md`）。仕分けは親（B1 を最優先）。

| ID | 主張 | 処分 | 根拠・RED |
|---|---|---|---|
| B1 | Linux で長期トークンが bwrap の `--setenv` の argv に乗り、`ps`（6 プロセス）・unit の `Description`・`ExecStart`・journald・`/var/log/auth.log` に平文で出る | fixed-now | bwrap のオプション（env を含む）を NUL 区切りのファイル（fck-control・グループ fck-tree・`0640`）に書き、`bwrap --args 4` で渡す。`systemd-run --description=<unit 名>` を明示。コマンド（Box の argv）は bwrap 0.9 の `--args` が読まないのでコマンド行に残る（argv に秘密を載せない約束、3a-7）。RED：適合テスト E1 が `ps sudo`・`ps systemd-run`・`ps bwrap` などに秘密を見つけて落ちた。直した後は Linux・Mac とも空。後始末（トークンの作り直し・VM のログの消去）は親 |
| B2 | `parseBoxUnits` の 32 文字の上限が世代つきの名前と合わず、id が 16 文字以上の Box を sweep が回収しない | fixed-now | unit 名を読むのは `boxOfUnit` だけにし（id は spec と同じ `[a-z0-9][a-z0-9-]{0,31}`）、`parseBoxUnits` はそれで絞る。RED：`systemd-args.test.ts` の世代つき 32 文字・19 文字の例、適合テスト S3（32 文字の id、60 秒で時間切れ） |
| B3 | 見張りが Box と同じ cgroup にいるので、freeze 中に制御側が死ぬと見張りも凍って Box が残る | fixed-now | 見張りを Box ごとの別の unit（`fck-watch-<世代>-<id>`、`--pipe --collect`、`TasksMax=8`）にし、制御側が持つパイプの EOF で Box の unit を SIGKILL する（きれいに閉じるときは 1 バイト書く）。`/proc` を読まないので N1・N5a も消えた。RED：適合テスト L2（freeze してから制御側を SIGKILL）で Box が残った |
| B4 | Mac で setsid した子が SIGSTOP を逃れ、親に SIGCONT を送って Box ごと再開できる（status は frozen のまま） | fixed-now | Seatbelt では塞げないので、能力 `freezesAll`（Linux true・Mac false）を足し、`types.ts`・設計メモの「止まっている間はファイルが変わらない」を能力つきの約束に直した。本物の ClaudeExecutor は `freezesAll` が false なら terminate してから取り込む（3a-3 以降の設計メモ）。適合テスト F3（setsid した子が親に SIGCONT を送り続ける）を能力と対で足した。RED：能力の宣言が無く F3・能力のテストが落ちた |
| B5 | Mac で Box が TMPDIR に `chmod 000` のディレクトリを残すと、解放と sweep が ENOTEMPTY で落ち、後の回収が止まる | fixed-now | HOME と同じ `removeTreeSync`（`chmod -R -P u+rwx` の後で消す、`remove-tree.ts` に切り出した）で消し、解放では失敗を無視（次の sweep が消す）。sweep は記録ごとに後始末し、1 件の失敗で残りを止めない。RED：`mac.it.test.ts` の 2 例 |
| N1 | `TasksMax` に達すると見張りが fork できず Box を殺し、ホストのパスを stderr に出す | fixed-now | B3 で見張りが Box の外に出て消えた |
| N2 | sweep が古い `liveControllers` の一覧で、その後に開いた別の controller の Box を殺しうる | fixed-now | `sweep` の引数を Effect にし、Box の一覧を取った後で読む（Linux・Mac） |
| N3 | Mac の記録の並走削除の ENOENT、書きかけの記録の誤削除、`opened` が Scope に結ばれていない | fixed-now | 記録は先頭が `.` の一意の名前に書いて `rename`、sweep は `.` の名前と読む前に消えた記録を飛ばす。`opened.add` を `acquireRelease` に |
| N4 | `controlStart` が取れないと見張りが fail open | fixed-now | B3 で開始時刻を使わなくなった（`procStartTime` ごと消した） |
| N5 | (a) `hidepid=2` で見張りが動かない、(b) Mac で Box の自爆の SIGKILL が `reclaimed` になる | (a) fixed-now、(b) confirmed-open | (a) B3 で `/proc` を読まなくなった。(b) Mac は `sandbox-exec` がコマンドに exec するので、Box 自身の SIGKILL と外からの SIGKILL を見分けられない。Mac は Mode A（信頼済みの自分のリポジトリ）で、誤って `reclaimed` になっても再試行が 1 回増えるだけ。記録だけ |
| N6 | カナリアの偽モードが本物のトークンを読む、F2 の固定 1 秒 | fixed-now | 偽モードでは読まない。F2 は `ready` を待ってから freeze |
| H1 | `readClaudeToken` が `0600` と持ち主を確かめない | fixed-now | グループ・他人のビットが立っていれば、また持ち主が自分でなければ拒否。RED：`token.test.ts` の `0640` の例 |
| H2 | 本物の claude が作業木に設定や秘密の断片を書かないか | confirmed-open | 3a-5 の本物の受け入れで実測する |

- **テストの変更**：L1 の「Box のプロセスが 1 つ」は、数えた時点で起動の途中のラッパー（sudo・systemd-run・bwrap。argv に目印がある）が何個あるかで揺れる（直す前のコードでも 2 で落ちた）。S2 と同じく「1 つ以上」にした。`boxOfUnit` の大文字の id の例は、B2 で読み方を spec の id に揃えたので `undefined` に変えた（監査の指摘が根拠）。
- **開いた直後の freeze**：L2 で、開いた直後は Box の unit がまだできておらず `systemctl freeze` が失敗した。`freeze`・`thaw` は 5 秒まで 100 ms ごとにやり直す。

### 3a-2 の中核だけのミューテーション（`verify diff --base 5607b3c`）

- 1 回目（`23b5371`）：Survived 1・NoCoverage 0（366 件、139.7 秒）。ゲート 1〜5 は通過。生き残りは `parseOauthToken` の正規表現の先頭の `^`（前に何か付いたトークンを受けてしまう）。
- 穴埋め：`home.test.ts` に「トークンの前に何かある」例を足した。`--include src/sandbox/claude/home.ts` で流し直して Killed 10・CompileError 9・Survived 0。

## 3a-3（本物の ClaudeExecutor の純粋な中核）Gemini 監査 1 回目

- 対象 `a1d144e..8414502`、判定 CHANGES_REQUESTED（Blocking 4）。全文は親が保管（`/tmp/fck-parent/audit-3a3-gemini.md`）。仕分けは親。前提：Box の stdout（stream-json）は Box の中の誰でも書ける（claude の子は stdout を受け継ぎ、`/proc/$PPID/fd/1` にも書ける）ので、信頼できない入力として扱う。

| ID | 主張 | 処分 | 根拠・RED |
|---|---|---|---|
| B1 | `gist()` が伏せ字の後で制御文字を消すので、`sk-\u0000ant-…` のように 1 文字挟んだトークンが平文で gist80 に残る | fixed-now | 制御文字と書式文字（`\p{Cc}`・`\p{Cf}`、ゼロ幅の空白やソフトハイフンも）を先に消してから伏せる。伏せる型は `secret-scan.ts` の規則を `redactSecrets` として使い回す（GitHub・AWS などのトークンも伏せる）。RED：NUL・ESC・ゼロ幅・ソフトハイフン・GitHub・AWS・パスの 7 例が落ちた |
| B2 | `state.messages` を毎行まるごと複製して O(N²)、件数も無制限。1 行からの増幅（activity・窓）も無制限 | fixed-now | 覚えるメッセージ id は直近 64 件だけ（古い id がまた来たら数え直す＝多めに数える側）、id は 128 文字まで、1 行は 1 MiB まで（超えたら無視）、1 行の activity は 32 件・1 つの rate_limit_event の窓は 16 件まで、窓の名前は `^[A-Za-z0-9_.:-]{1,64}$`。RED：5000 行（約 332 KiB）で 2366 ms → 直した後は数十 ms、1 行 10000 件の activity、100 窓、長い窓の名前、1 MiB 超の行が落ちた |
| B3 | result の行を最初の 1 行だけ採るので、Box の中から先に書いた偽の result で費用を 0 に隠したり、偽の 429 で再試行させたりできる | fixed-now | result の行はどれも合計を増やすだけ（tokens は未観測ぶん、費用は見えた中で一番大きい合計まで）で減らさない。同じ行が 2 回なら 1 回分。result が 2 行以上なら API の状態では分類しない（偽の 429 で再試行が回らず、偽の成功で 401 が隠れても再試行の対象にはしない）。ドライバが見た事実（外から回収＝lease_lost、上限）はそのまま使う。**理由**：claude は result を 1 行しか書かないので、2 行目があれば Box の中の誰かが書いた証拠で、どちらが本物かは stdout からは決められない。費用は多めに数える側に倒せば予算をすり抜けられない。分類は再試行しない側（no_submit）に倒せば、偽の行で利用枠を浪費させられない。**残る限界**：claude が result を書かずに死んだとき、Box が書いた 1 行の result はそのまま読まれる（偽の 401・429 が通りうる。被害は原稿の retry の回数まで）。submit の真偽はストア（broker）と TreeStore だけが決める。RED：偽の success → 本物の 401 の順で費用 0・tokens 0、偽の 429 → 本物の success で rate_limited になった |
| B4 | `feed()` が `JSON.stringify` を通すので `Infinity`・`NaN` が `null` になり、費用の上限と `isFinite` の枝にテストが届いていない | fixed-now | 生の行を渡すテストにした（`1e309`・`1000000`・`999999.5`・`-0.5`、utilization の `±1e309`・`-0.5`・`1.5`）。コードは正しく、テストが届くようになった（RED は無い） |
| N1 | 見張りの起動待ちが `is-active` を先に見るので、同じ名前の古い unit が残っていると取り違える。5 秒で終わらない見張りを回収しない | fixed-now | 見張りの unit 名に `open` ごとの乱数（8 桁）を付け、systemd-run の失敗終了を `is-active` の前に見る。解放で 5 秒たっても終わらなければ SIGKILL と `systemctl stop` |
| N2 | quotaRejected が別の窓の rejected で立って戻らない、resetsAt の上限（5138 年）、窓の名前の長さ | 窓の名前は fixed-now（B2）、残りは confirmed-open | M4 の QuotaLedger で扱う（直近の rate_limit_event の状態を使う、resetsAt を今から 14 日以内などに丸める） |
| N3 | `count()` の合計が安全な整数を超える、id の無いメッセージ同士が同じキーでまとまる | fixed-now | 1 つの数は 10 億まで、id の無い（空・長すぎる）メッセージはまとめず毎回数える |
| N4 | `fenced()` のスプレッドが長い本文でスタックを溢れさせる、スキーマが undefined で TypeError | fixed-now | ループにした。スキーマが無いときは `null`。RED：15 万個のバッククォートで RangeError |
| N5 | submit の JSON の出力から、次のノードのプロンプト・SQLite・SSE へ秘密が抜ける経路。プロンプトで「フェンスの中はデータ」と明示していない | 3a-4 の前提として引き継ぎメモに追記 | 3a-4 で ClaudeExecutor をつなぐ前に塞ぐ（`exec.sealing.output` も scanSealed に掛ける、プロンプトに一文） |
| N6 | `claude-token.sh` の `grep -qi ok` が "Invalid token" に一致する、`cwd=/tmp`、INT/TERM で一時 HOME が残る | (a)(c) fixed-now、(b) confirmed-open | `grep -qiw`、`trap … EXIT INT TERM`。(b) は 持ち主が手で 1 回流す確認で、Box の外の fck-control の一時 HOME で動かす。夜間のミューテーションの対象外なので記録だけ |
| N7 | F3 の子の 5 秒のタイマーが、待ちの上限（起動 10 秒＋freeze 5 秒）より短く、高負荷で偽って通りうる | fixed-now | 20 秒にした |
| N8 | 3 つの新しいテストの境界の穴 | confirmed-open | 夜間のミューテーションで拾う |
| H1 | gist80 を通じた既知の秘密（能力トークン）や符号化・分割での持ち出し | confirmed-open | gist は 1 行・80 文字・型の伏せ字まで。既知の秘密の値そのものを伏せるのは 3a-4 で knownSecrets を渡すときに考える |

### 3a-3 の中核だけのミューテーション（`verify diff --base a1d144e`、`80e7974` で実行）

- 1 回目：Survived 52・NoCoverage 3（370 件、170 秒）。ゲート 1〜5 は通過。すべて 3a-3 の新しいコード（stream・outcome・prompt と、secret-scan の `redactSecrets`）。
- 穴埋め（約 25 分）：gist の境界（制御文字が 2 つ以上・トークンが 2 つ以上・前後の空白・80 文字・何も残らないとき）、tool_use 以外のブロック、assistant 以外の行、id の長さ 128／129・空の id、同じメッセージが 3 回伸びる・65 件目で最古が追い出される、ちょうど 1 MiB の行、resetsAt の 0・1e11・その手前、窓の一部だけ rejected、result の subtype・is_error、tokens か費用の片方だけ伸びる result、outcome の oom（result の後）・シグナルでの終了、result が 1 行のとき API の状態で分類すること、prompt のちょうど上限の報告と出力・多バイト文字の切れ目・`undefined` の出力・最後の改行だけ落とすこと。
- 簡単にして消したもの（等価）：`dollars` の `value >= 0`（呼び出し側が `Math.max` で減らさない）、gist の `?? ""`（`split` は必ず 1 つ返す）、`before` の `id === undefined` の分岐（undefined は覚えた id に一致しない）、rate_limit_event の窓が 0 件のときの早期 return（結果が同じ）、`tail`・`head` のループの境界の条件（正しい UTF-8 では継続バイトが先頭にも末尾にも来ない）。
- 2 回目（同じ指定で mutator を直接）：Survived 2（等価）・NoCoverage 0、Killed 240 → prompt.ts を足して 0。残る 2 件は等価：`count` の `value >= 0` → `value > 0`（0 は 0 を足すだけ）、`JSON.parse` の catch の `return unchanged` → 空（`parsed` が undefined のまま次の `isObject` で同じく unchanged）。

## 3a-4（本物の ClaudeExecutor の Layer 本体）Gemini 監査 1 回目

- 対象 `136296a..99f69ea`、判定 CHANGES_REQUESTED（Blocking 6・Non-Blocking 5）。全文は親が保管（`/tmp/fck-parent/audit-3a4-gemini.md`）。仕分けは親。同じ commit への別のレビュー（Claude・Gemini の 2 本、指摘 #1〜#14）も合わせて突き合わせた。RED の記録は `/tmp/fck-3a4/red-review1.txt`・`red-audit-tree.txt`・`red-audit-exec.txt`。

| ID | 主張 | 処分 | 根拠・RED |
|---|---|---|---|
| B1（レビュー #4） | ファイル名・ディレクトリ名に入れた秘密が `scanSealed` を素通りする | fixed-now | 変わったパス・消したパスを 1 行 1 つの `(paths)` として、規則と knownSecrets の両方で検査する（パスの全体を見るので、`/` で区切った各成分も含まれる）。RED：能力トークンを名前にしたファイルで findings が `[]` |
| B2（レビュー #8） | submit の JSON を `JSON.stringify` の 1 行だけで見るので、エスケープされた改行・タブ・引用符の後ろの秘密と GCP の JSON が素通りする | fixed-now | 1 行目に JSON の文字列（値そのものの構造の GCP を拾う）、その後にすべての文字列（キーも）を書かれたまま 1 行ずつ並べて検査する。取り出しはスタックを使う反復（深さに依らない、長い配列もスプレッドしない）。RED：`\n` の後ろの `sk-ant-api03-…`、`\t` の後ろの `ghp_…`、文字列の中の GCP の JSON、引用符と改行を含む knownSecret の 4 例 |
| B3（レビュー #7） | Box がプロンプトを読む前に終わると stdin の EPIPE が未捕捉で制御側が落ちる。64 KiB を超えるプロンプトで書き込みが上限の外で詰まる | fixed-now | `childStdio` で `child.stdin.on("error")` を付けた（失敗は write のコールバックが返す）。実行器はプロンプトの書き込みと close を読み手の起動の後に別の fiber で行い、上限の待ちをすぐ始める。RED：この Mac（Node 26.15.1）では EPIPE が未捕捉にならず再現しなかった（`test/sandbox/process.test.ts` は守りとして残す） |
| B4（レビュー #5） | 改行だらけのファイルで `split("\n")` が数十秒イベントループを止め、GiB のメモリを使う | fixed-now | 行に分けず、内容の全体を規則ごとに `/g` で 1 回、knownSecrets ごとに `indexOf` で 1 回探し、当たった所だけ行番号を数える（数えるのも 1 回の走査）。1 つの規則で 1 ファイル 64 件まで報告（1 件で拒否に足りる）。RED：32 MiB の改行だけのファイルで 5375 ms → 直した後は数百 ms。32 MiB の改行の後に 1 件当たる例も足した |
| B5（レビュー #2・#13） | 深いディレクトリ（ENAMETOOLONG）・Mac の `chmod 000`・残った作業木の `rmSync` が `GitFailed` → PartDefect で Run を落とす | fixed-now | `walkTree` が ENAMETOOLONG を `OverLimit`（→ `sandbox_violation`）にする。Mac 用の `openForReadingLocal`（`chmod -R -P u+rwX`、symlink を辿らない）を足し、Mac の TreeStore は必ずこれを `openForReading` に渡す（結合テストも）。残った作業木は、`openWork`（Linux は `openForReadingAs`）で開いてから消し、無ければ `removeTreeSync`。RED：600 階層で GitFailed、`chmod 000` の入れ子で `openForReadingLocal` が無い、`chmod 000` と `0500` の残りの作業木で PartDefect。結合テストに「locked」（Box が `chmod 000` してから submit → submitted、中身も取れる）と「同じ exec の再実行」を足した |
| B6（レビュー #12） | `maxMs` を過ぎても `sudo find` が止まらず、同期の `walkTree` は時間で止まらない | fixed-now | `openForReadingAs` は中断で sudo に SIGTERM（sudo は子の find に送る。別 UID の find へ制御側から SIGKILL は送れないため）、`openForReadingLocal` は SIGKILL。`walkTree` は 1 件ごとに期限（`Date.now() + maxMs`）を見て `OverLimit`。RED：walkTree の期限は外から見て差が出ず RED は取れなかった（ミューテーションで守る）。git の SIGKILL を本物で確かめるテストは無い（記録） |
| N1 | `cat-file --batch-check` の `missing` や NaN の `maxBytes` で上限と読み出しを素通りする | fixed-now | 各行が「自分の sha・`blob`・0 以上の安全な整数」で件数も一致しなければ `GitFailed`、合計が `maxBytes` 以下でなければ（NaN を含む）`OverLimit`、batch の見出しが無い・短いときも `GitFailed`。RED：NaN の `maxBytes` で内容を返した |
| N2 | stdout の終わりで TextDecoder の残りと改行の無い最後の行を捨てる | fixed-now | 読み終えたら `decode()` の残りと保留の行を流す。RED：2 バイト文字が書き込みの間で切れ、改行の無い result 行の費用が観測されなかった |
| N3 | 消した保護パスを検出しない | fixed-now | `TreeDiff.deletedPaths`（`--diff-filter=D`）を `changedPaths` に足す。RED：保護した `README.md` を消して submitted |
| N4（レビュー #14） | `readReportTail` に `O_NONBLOCK`・`isFile()` が無い | fixed-now | 両方足し、読めたバイト数だけ使う。RED：FIFO の報告でイベントループが固まった |
| N5 | 大量の activity で `OUTPUT_DRAIN_MS` が result の費用を打ち切る（未検証の仮説） | confirmed-open | 安い上限が無いので記録だけ。3a-5 の本物の受け入れで observe の速さを測るときに確かめる。2026-12-23 追記：同じ打ち切りで違反の行を見落とす側は M4-2e の監査 N1 で直した（`5a4ffbc`、codex だけ）。費用の側は `confirmed-open` のまま |
| レビュー #1・#11 | 上限で止めると決めた後、止めている間に入った submit を見落として failed を返し、seal（未実装）で Run が落ちる | fixed-now | Box を止めた後にストアをもう一度読み、`sealing` なら取り込む。RED：terminate の猶予中に seal すると `timeout` が返った |
| レビュー #10 | 能力トークンが gist80 からイベントログに出る（3a-3 H1 の申し送り） | fixed-now | `readStreamLine` に knownSecrets（トークンと能力トークン）を渡し、gist は切る前に丸ごと伏せる。RED：Bash の description と長いパスの末尾に能力トークン |
| レビュー #3・#9 | submit の JSON の秘密は、検査の前に broker が `exec.sealing` として events と SSE に書いている | parked（3a-4 より前から） | broker の `seal`（`src/store/executions.ts`）が output をそのまま書くのは前から。検査で止まるのは次の AI のプロンプトと出荷まで。`ScanInput.submission` の説明を事実に合わせて直した。塞ぐには broker が書く前に検査する（能力トークンは broker が知っている、OAuth トークンは知らない）設計の判断が要る |
| レビュー #6 | 取り込みの上限が変わらないファイルや無視されるファイルも数える | disputed | 上限は制御側が作業木を読む手間（walk・git add は全部を読む）を抑えるためのもので、封印に入るかどうかでは決まらない。値は `snapshotLimits` で組み立てるときに変えられる。超えたら sandbox_violation は親の決定 |

### 3a-4 の中核だけのミューテーション（`verify diff --base 136296a`、`fba3a0b` で実行）

- 最初の試み（`85c9a84`）は変異の前の空走で止まった：「32 MiB の改行の後に 1 件」のテストが時間（2 秒）を見ていて、計測下で 9 秒かかった。時間ではなく行番号だけを見る 1 MiB のテストにした（`fba3a0b`）。速さは当たりの無いファイルのテストで見る（計測下でも通る）。
- 1 回目（`fba3a0b`）：Survived 56・NoCoverage 11（Killed 626・Timeout 7、約 9.5 分）。ゲート 1〜5 は通過。
- 穴埋め（約 25 分）：submit の文字列の順序（キーが値の前）、変わったパスは 1 行 1 つ（2 つの名前がつながって秘密にならない）、1 つの規則の報告は 1 ファイル 64 件まで、gist の knownSecrets は 12 文字から（空の値も無視）、submit した後に superseded になった exec は ended、読めないディレクトリは openForReading が無ければ GitFailed（ENAMETOOLONG だけが OverLimit）と ENAMETOOLONG の文言、置き場から 2 つのうち 1 つの blob が消えたら `unexpected answers` で失敗。行ごとの規則のソートは要らない（規則の順に探して Set に入れるので順序は保たれる）ので消した。`--only` で 22 件流して 18 件 Killed、足したテストで 1 件 Killed。
- 等価・届かないとして残したもの（理由つき）：
  - `cat-file --batch-check` の答えの検証の 3 件（`sha === 名前 && type === "blob" && …` を `||` に変える）：git は自分に渡した名前に、その名前か `missing` で答える。`missing` の行はどの条件も満たさないので、組み合わせを変えても結果が同じ。
  - batch の見出しが無い・短い（`header === -1 || end > batch.length` の 7 件、`unexpected answers` の分岐が届かない 2 件）：検証を通った後の batch は git が sizes どおりに書くので届かない守り。
  - `lineCounter` の `scanned < index` → `<=`：当たりの始まりは改行ではないので数が変わらない。`walkTree` の期限の `>` → `>=`、期限の `throw` を消す：期限を過ぎていれば外側の `timeoutOrElse` が同じ `OverLimit` の文言で止めるので、外から区別できない。
  - submit が無いとき・パスが無いときの空のファイル（`submission === undefined`・`length > 0` の 5 件）：中身の無いファイルは何にも当たらない。
  - `MAX_GIT_OUTPUT` の `- 1` → `+ 1`、TreeDiff のサービス名、git の stdin の error の口（EPIPE はこの Mac で起きない）、中断で git を殺す口（git が速く終わるので届かない）、diff-tree・cat-file の `readsWorkTree`（エラー文だけが変わる）、gitlink の `160000`（snapshot が gitlink を拒むのでツリーに入らない）。
  - `openForReadingLocal` の OS の分岐（Mac で走る mutator は darwin の枝しか通らない。Linux の枝は Lima の tree・sandbox のテストで通っている）。
  - stream.ts の `value >= 0`・JSON の catch（3a-3 で等価と記録済み、行がずれただけ）、`knownSecrets` の既定値 `[]`（中身を変えても伏せる対象が増えるだけ）。

## 3a-5（再開の seal・後片付け・broker の秘密検査・受け入れ）

### 先行レビュー（Claude Mythos・Gemini のパネル、対象 `8066c76`、修正 `c809f2b`）

| # | 指摘 | 処分 | 内容 |
|---|---|---|---|
| #1・#7 | 再開の seal がトークンを読めないと PartDefect → drive が `run.failed{crash}` を書き、二度と再開しない | fixed-now | `{ rejected: "auth_required" }`（`SealRejection` に追加）。RED：PartDefect が返った |
| #2・#8 | run が終わっても `sealing` の行が残り、作業木と HOME を消さない | fixed-now | `sweepableExecs`：run が終端・scope が古い行は済み。RED：取り消した run の sealing の作業木が残った |
| #3 | ストアに無い鍵（別のストアの動いている Box）まで消す | fixed-now | このストアの済んだ exec だけ消す。RED：`gone` を消した |
| #6 | 生きている Box の作業木を消す | fixed-now | `settleMs`（既定 60 秒）。公式監査 B1 で `alive` も足した |
| #9 | sticky bit のディレクトリを消せない | fixed-now | worker の chmod に `-t`。RED：コマンドの期待値 |
| #12 | broker の置き場が無いと落ちる、lease が正でないと sweeper が空回り | fixed-now | `mkdirSync`、10 秒の下限 |
| #5・#11 | 受け入れが H2・N5 を確かめない、Box の世代と Controller の id が違う、置き場が残る | fixed-now | `expect` を足し、`controllerId` を渡し、後片付けする |
| #4・#10 | 再開の seal の能力トークンは再起動で別の値になる | 公式監査 B3 で fixed-now | 当初は disputed。`fck_cap_` の規則で値を知らなくても見つかるようにした |

### 親が見つけた整合漏れ（`c809f2b` の `auth_required`）

- ストアの `refusesSeal`（`src/store/events.ts`）が `auth_required` を受け付けず、`{ rejected: "auth_required" }` の `node.failed{sealRefused}` が `NodeSealed` で拒否されていた。`(lease_lost || auth_required) && sealRefused === true` にした。`sealRefused` なしの `auth_required` は今までどおり `NodeSealed`。RED：ストアで `NodeSealed`、drive で `node.failed` が 0 件（`test/store/contract.test.ts`・`test/engine/contract2.test.ts`）。

### 公式監査 1 往復目（Gemini `f0b8f8b6`、対象 `8066c76`、CHANGES_REQUESTED、全文 `/tmp/fck-parent/audit-3a5-gemini.md`）

| # | 指摘 | 処分 | 内容 |
|---|---|---|---|
| B1（安全） | `sweepLeftovers` が、ストアでは終わったがまだ動いている Box（schema_unmet・run.cancelled の直後、別の run の lease を持つ controller）の作業木と HOME を消す | fixed-now | `SandboxDriver.alive?`（Linux：読み込まれている `fck-box-*` の unit、Mac：残っている記録）を足し、生きている Box の鍵は settle も始めず消さない。`alive` が答えられなければ何も消さない。`settleMs` と両方。適合テスト S4（別の controller のドライバからも見え、閉じたら消える）。RED：生きている鍵の作業木を消した・`alive` が失敗しても消した |
| B2（安全） | `PATH_MAX` 超の作業木で `openForReadingAs` の `find -exec chmod` が `File name too long` → `GitFailed`（crash）、sweeper も消せない | fixed-now | 起点の下は `-execdir`（`./name`）、起点そのもの（短いパス）は `-exec`（BSD find は起点の `-execdir` を誤ったディレクトリで走らせる）。`workerHomeFs.remove` も `-execdir`。sweeper は返してもらった作業木を `rm -rf`（深い木も辿る）で消す。Lima の結合テスト：深い木が `sandbox_violation` になり、run を取り消した後の sweep で消える。RED：コマンドの期待値 |
| B3（安全） | 再開の seal の能力トークンの検査が、`Layer.mergeAll` の配線では `Secrets` が見えず、再起動の後は値も合わない | fixed-now | 能力トークンを `fck_cap_` ＋ 43 文字（`newCapability`）にし、規則 `fcktory-capability`（`/fck_cap_[A-Za-z0-9_-]{20,}/`、語の境界なし）で `scanSealed`・`screenSubmission`・`redactSecrets` が値を知らずに見つける。`Secrets` は seal の呼び出し側（drive）の文脈から引く。RED：呼び出し側だけの Secrets で見つからない、`fck_cap_…` を書いた木が封印された |
| N1（安全） | broker の screen がトークンを open の時に 1 回だけ読み、読めなければ黙って外す | fixed-now | 提出ごとに読み直し、open の時と今の両方を knownSecrets にする。今読めなければすべて拒否（fail closed、文言に値は無い）。RED：差し替えた新しいトークン（`x_` の後ろ、規則の境界に掛からない形）が通った、トークンを消した後のきれいな提出が封印された |
| N2 | `run.cancelled`・`run.failed` の後の `sealing` 行が残る | fixed-now（`c809f2b`） | `sweepableExecs`。`test/sandbox/claude/sweeper.test.ts` の `cancelled`、Lima の深い木の試験（取り消した run の作業木が消える） |
| N3 | 再開の seal が `existsSync` をストアより先に見る、`binding.cli` を見ない | fixed-now | cli → sweep → ストア（`sealing` でなければ PartDefect）→ 作業木（無ければ `lease_lost`）の順。Lima の `lease_lost` は、本当に sealing の exec の作業木を消して確かめる。RED：codex のバインディングで sweep した、sealing でない exec に `lease_lost` |
| N4 | 細部 | fixed-now | 残りの確認は `lstatSync`（壊れた symlink も見る）、`broker-host.test.ts` は `/tmp/fbh-*`、sweeper の任意の `brokerDir` で済んだ exec の `<key>.sock` を消す（RED：残った）。`leaseMs` の下限・受け入れの `controllerId` は `c809f2b` |
| N5（設計上の異議） | 再開の seal の sweep は、別の run の lease を持つ生きている controller の Box を止めない。その間の `openForReadingAs`・`walkTree`〜`git add` に TOCTOU の窓が残る | confirmed-open | 1 ホスト 1 controller の前提での既知の制約として §11-2 に書いた。その controller はこの run の lease を失っているので、drive が `run` を中断して Box を止める。複数の controller を同じホストで動かすとき（M3 以降）に、再開の seal が `alive` を見て待つ・止めるを足す |

### 3a-5 の中核だけのミューテーション（`verify diff --base 5e1413f`、`aae23e1` で実行）

- 1 回目（`aae23e1`、約 8 分）：Survived 39・NoCoverage 5（Killed 582・Timeout 4）。ゲート 1〜5 は通過。中核で変わったのは `src/tree/store.ts`・`src/tree/worker.ts`・`src/store/executions.ts`・`src/store/events.ts`・`src/sandbox/claude/secret-scan.ts`。差分は変わったファイルの全体を回すので、3a-4 で等価と記録した行（`store.ts` の TreeDiff のサービス名・`MAX_GIT_OUTPUT`・git の stdin の error と中断の口・期限の `>`・gitlink・`cat-file` の答えの検証と batch の見出し、`worker.ts` の OS の分岐、`secret-scan.ts` の `lineCounter`・submit とパスが無いときの空のファイル）がそのまま出た。
- 穴埋め（約 15 分）：
  - `screenSubmission` の `.sort()`：規則の順と名前の順が違う組（private-key と aws-access-key）で並びを確かめる。
  - `sweepableExecs` の配列：使っていなかった `kept` を返り値から外し、`done` そのものを返す。`test/store/sweepable.test.ts` で、終わった exec・終わった run に残された running と sealing の exec が「ちょうど」返ること、全部動いていれば空なことを確かめる。
  - 穴埋めの後、`secret-scan.ts`・`executions.ts` だけを回し直して両方とも Killed を確かめた。
- 等価・届かないとして残したもの（3a-5 で増えた分）：
  - `screenSubmission` の `files: []`・`changedPaths: []` を `["Stryker was here!"]` にする 2 件：その文字列は規則にも 12 文字以上の knownSecrets にも当たらず、`files` の要素は `content` を持たないので `"undefined"` として探され、やはり何にも当たらない。`flatMap` の `[]`（届かない）：`protectedPaths` を空で渡すので、`protected` の結果は出ない。
  - `walkTree` の `named` の `limits !== undefined` → `true`（notInfected）：上限なしの `walkTree` は、制御側が作った木の `shareWithGroup` だけが使い、`PATH_MAX` を超える深さにならない。
  - `stringsOf` の `next.length - 1` → `+ 1`：配列の末尾の外（`undefined`）を積むだけで、文字列でもオブジェクトでもないので何も足さない。
