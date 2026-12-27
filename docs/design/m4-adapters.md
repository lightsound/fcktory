# M4 アダプタの設計メモ（共通の実行部と CLI ごとの差）

M4-2a（2026-12-22）で、claude 専用だった `AiExecutor` を、共通の実行部とアダプタに分けた。claude の振る舞いは変えていない。M4-2c（同日）で codex のアダプタを足した（§4）。M4-2h（2026-12-23）で、agy・devin に共通の ACP の部品を足し（§6）、agy のアダプタを足した（§7）。devin は設計だけで、M4 の対象外（§8）。

## 1. 配置

| ファイル | 役目 |
|---|---|
| `src/sandbox/ai/box-executor.ts` | `boxExecutorLayer`。全 CLI に共通の殻（旧 `claude/executor.ts`） |
| `src/sandbox/ai/adapter.ts` | アダプタの型と、役の束縛からアダプタを選ぶ `selectAdapter`（安全の中核） |
| `src/sandbox/claude/adapter.ts` | `claudeAdapter`。setup-token、使い捨て HOME、argv、stream-json |
| `src/sandbox/codex/adapter.ts`・`home.ts` | `codexAdapter` と、永続 HOME のロック・作り直し |
| `src/sandbox/codex/policy.ts`・`stream.ts` | codex の argv・設定・接続先・版、JSONL の読み取りと失敗の分類（安全の中核） |
| `src/sandbox/files/policy.ts`・`tools.ts` | Box の中で動く、読む道具と書く道具（§5）。`policy.ts` は引数・順序・切り方・置き換えの純関数、`tools.ts` は作業木の外を読ませず書かせない本体（どちらも安全の中核） |
| `src/sandbox/acp/firewall.ts`・`stream.ts` | ACP を話す CLI（agy・devin）の許可の判定と、出力の読み取り（§6。どちらも安全の中核） |
| `src/sandbox/claude/outcome.ts` | `settleOutcome`（全 CLI 共通の判定）と `claudeFailure`（claude の分類）に分けた。場所は同じ（安全の中核） |

`execKey`・`renderPrompt`・`takeLines`・`scanSealed`・`SEAL_DEFAULTS` は CLI に依存しないが、`src/sandbox/claude/` に置いたまま共通部から読む。中核の純関数を動かす差分を避けるため。

## 2. 分担

**共通部が持つ（アダプタに任せない）もの**：作業木の作り直しと展開、Box の起動・上限・回収、行の切り出しと 1 行の上限、無音と制限時間、提出の合図（ストアだけ）、freeze から drain までの封印、シークレット検査（自前の規則と gitleaks）、再開時の封印、使用量を 0 で返すこと。

**アダプタが持つもの**：

```
AiAdapter { cli, authProfile, violations, login }
  login   → { secrets, open(run) }        失敗は auth_required（run でも再開の seal でも）
  open    → AiSession                     HOME・MCP の設定・argv の用意。Scope は run と同じ
                                          AiRefused なら、Box を作らずその失敗で終わる
AiSession { argv, env, mounts, allowHosts, macPreferences?, input(stdin),
            onLine(line), onDropped?(), violated?(), failure(exit) }
```

- **選択**：`binding.cli` で選び、`authProfile` が違えば拒否する。どちらも `PartDefect` で、ログイン情報の取得、sweep、Box の起動より前に止まる。
- **秘密**：`login.secrets` と能力トークンを合わせた一覧を共通部が作り、封印の検査と、観測の伏せ字の両方に使う。アダプタにも `run.knownSecrets` として渡す。broker の検査は、同じアダプタの `login` を提出のたびに読み直す（§3 の 1）。
- **HOME**：種類を表す値は型に置かない。アダプタが `open` で用意し、`env` と `mounts` に入れて返す。使い捨てなら Scope の後始末で消し、永続なら消さない。
- **入力**：`input` は専用の fiber で走る。claude は 1 回書いて閉じる。双方向の CLI は、`onLine` からアダプタ内の待ち行列に渡し、`input` が書き続ければよい。偽のアダプタで、行を受けてから 2 回目を書く往復を試験している。
- **違反**：`violated()` が真になると、共通部は Box を止め、提出があっても `sandbox_violation` にする。`"stream"` のアダプタの出力を最後まで読めなかったとき（Box の終了から 5 秒での打ち切り、読み取りの失敗）も、違反が無かったと言えないので `submitted` にしない（M4-2e 監査 N1）。
- **違反の見つけ方（M4-2e）**：アダプタは `violations` を必ず宣言する。`"stream"`（出力の流れからしか分からない。今は codex）なら、`open` が返すセッションに `violated` が必須で、再開した封印は作業木を見ずに `lease_lost` で断る。`"none"`（違反を探さない。今は claude）なら `violated` を持てず、再開した封印は今までどおり検査して通す。書き忘れも食い違いも型検査で落ちる。
- **終わり方**：`settleOutcome` が、拒否した提出 → 違反 → 提出（出力を読み終えたもの） → 実行器の上限 → Box の上限（時間・メモリ） → 出力を読み終えていない提出（`lease_lost`）の順に決め、残りだけを `failure` に聞く。`failure` が返せるのは `AdapterFailure`（§3 の 10）だけなので、アダプタが提出を作り出すことも、拒否した提出や時間切れを上書きすることもできない。

## 3. codex のアダプタを作る単位への申し送り

3〜8 は M4-2c で済み（§4）。経緯として残す。

1. **broker は束縛に合うアダプタの秘密を検査する（M4-2b で済み）**。`socketBrokerHostLayer({ dir, adapters })` は、実行の束縛をストアの `run.created`（graph と cast）から引き（`readExecBinding`）、`selectAdapter` で選んだアダプタの `login` だけを提出のたびに読む。束縛が無い、アダプタが無い、`login` が失敗・例外のときは、すべての提出を拒否する。ほかのアダプタの `login` は読まない。`login` は 10 秒で打ち切り、失敗として扱う（`loginOf`。実行部の `run`・`seal` も同じで `auth_required`）。`login` は非同期でもよい（`submitBrokerLayer` の `screen` を Effect にした）。codex は `live.ts` の `adapters` に 1 つ足せば、実行部と broker の両方に入る。`fallback` への切り替え（M4-3a）を入れたので、`readExecBinding` は `node.started` に記録した候補の束縛を返す。
2. **codex のログイン情報の形を見つける規則（M4-2b で済み）**。`secrets` が空でも、封印・broker・伏せ字の 3 か所で効く。根拠は `github.com/openai/codex` の `3f7c6c3`（2026-12-22）の `codex-rs/login/src`。
   - `jwt`：署名まである JWT。`token_data.rs` が `id_token`・`access_token` を、`auth/access_token.rs` が agent identity を JWT としている。発行元は見ないので、codex 以外の JWT も拒否する（親が了承）。JWT の見本を含むファイルを変更した実行も拒否される。
   - `codex-access-token`：`at-` で始まる 32 文字以上の値（`auth/access_token.rs`）。続きの形は公開されていないので、先頭の 32 文字に数字があるか、全体に数字と大文字があるものとした。ファイル名や URL の `a-look-at-node-26-…` と区別できないため、**直前が `-` のもの（`-at-<本物>`）は見逃す**。逆に、`at-` で始まり数字を含む 32 文字以上の名前（`at-2026-12-22-…` など）は拒否する（受け入れた代償）。
   - `codex-refresh-token`：数字と大文字を含む、次のどれか。`rt_` と 40 文字以上（`pkg.go.dev/github.com/idelchi/aura/pkg/auth/codex`）、`rt.` と 160 文字以上（全体で 211 文字という記載。`github.com/fwdai/fletch/pull/885`）、2 文字・1 文字・160 文字以上を `.` でつないだ形（実測 2・1・191 文字。`github.com/ghbmrk/agentOS/pull/2354`）。**OpenAI の公開情報に形の記載は無く**、根拠は別のクライアントの公開資料だけ。
   - `codex-auth-json`：`auth.json` の項目名（`auth/storage.rs`・`token_data.rs`）と 32 文字以上の値の組。
   - **見つけられないもの**：上の形から外れた裸の値、途中で切れた値、符号化（base64 など）した値。refresh token の形が違えば、項目名と一緒に書かれたときしか見つからない。
3. **`login` は中身を読まずに確かめる**。同期の処理で長く止めず、中断できるように作る（止まると `loginOf` の 10 秒では打ち切れず、ほかの実行も待たされる）。永続 HOME の有無や `codex login status` 相当で判定する。
4. **永続 HOME を `homeRoot` の下に置かない**。後片付けの対象は `x`＋16 進 24 桁の名前だけだが、根を分けておく。同じ HOME を複数の Box が同時に使ってよいかは未確認。
5. **永続 HOME は Box から書ける**。前の実行が残した設定や MCP を次の実行が読みうる。起動のたびに設定を工場のもので上書きする。
6. **`run-spec.ts` の「claude だけ」の検査は外した**。今は claude・codex・agy を受ける。
7. **`renderPrompt` は道具を `mcp__<server>__submit_<port>` と書く**。codex での呼び名を確かめる。
8. **使う道具の一覧の検査**（`web__run` など、カナリアの事実 2）は、`onLine` で見て `failure` で返せる。実行中に止める口は無いので、要るなら型に足す。
9. **観測の伏せ字は共通部でも通す（M4-2b で済み）**。`onLine` が返した観測のすべての文字列を `redactStrings` に通してから `observe` へ流す。オブジェクトのキーも通す。既知の秘密（12 文字以上の断片も）と秘密の規則を、書かれたままの文字列と、制御文字・書式文字を除いた文字列の両方で探し、見つけた所だけを `…` にする。何も無ければ文字列は変わらない。**受け入れた代償**：秘密を見つけたとき、改行などをまたいで次の単語まで伏せることがある。規則だけで見つける値（codex のトークン）は、アダプタが先に切ると形が崩れて見つからない。**切り詰める前に `redactSecrets` を通す**のはアダプタの役目として残る。
10. **`AiSession.failure` の戻り値は `AdapterFailure`（M4-2b で済み）**。返せるのは `crash`・`no_submit`・`refusal`・`cli_version_mismatch`・`lease_lost`・`auth_required`・`rate_limited`・`quota_exhausted` だけ。共通部・エンジン・検査が決める残りの 9 種類は型エラーになる。

agy・devin（ACP）では、提出の後に stdin を閉じる合図を共通部は出さない。閉じなければ drain（6 秒）の後に SIGTERM になる。ターンの終わりの応答を見て、アダプタが閉じる。

## 4. codex（M4-2c）

版は `0.179.0` に固定する。`codex --version` が `codex-cli 0.179.0` でなければ、Box を作らず `cli_version_mismatch` で終わる。測った事実は `docs/review/ledgers/2026-12-22-m4-2c.md` にある。

### 起動の順番

1. **ロック**：HOME ごとに 1 つの SQLite の排他ロックを取る（`codexLockFile`）。続けて、前にこの HOME を使った Box が残っていないことを確かめる。待っている間も中断できる。
2. **HOME の作り直し**：`auth.json` と印 `.fcktory-codex-home` だけを残して空にし、`config.toml`（0600）と `ca.pem` を書く。名前がおかしいもの、消し残しがあれば起動しない。Box が書いたものを読ませないため、codex を動かすより先に行う。
3. **版**：`codex --version`。
4. **ログイン**：`codex login status`。終了コード 0 で `Logged in using ChatGPT` の行があるときだけ進む。違えば `auth_required`。
5. **Box**：`codex exec --json --ephemeral …`。プロンプトは stdin で渡す。終わったら `config.toml`（能力トークン入り）を消す。

提出のたびに走る `login` は、`auth.json` と印の有無を見るだけで、codex は起動しない。中身は読まない。

**同じ HOME を使う実行は同時に 1 つ。** codex のトークン更新の排他は 1 プロセスの中だけで、refresh token は 1 度しか使えない。2 つ同時に更新すると片方のログインが壊れうる。起動のたびに HOME を空にする作りとも両立しない。

- **ロックの置き場**：Mac は `~/.fcktory-locks/`（環境変数の `HOME` ではなく、利用者の登録情報のホーム）、Linux は `/var/lib/fck-control/codex-locks/`。名前は HOME の実体（デバイス番号と inode）のハッシュなので、`TMPDIR`・`--state-dir`・パスの書き方（`/System/Volumes/Data/…` を含む）が違っても同じロックになる。
- **残った Box**：ロックの隣の `.box` に、最後に使った Box の名前を書く。次の実行は、その名前が `SandboxDriver.alive` から消えるまで待つ。一覧が取れなければ、残っているものとして待つ。Mac の一覧は `TMPDIR` によらず、この利用者の工場すべての Box を含む（`~/.fcktory-boxes/`）。工場が起動の途中で死んでも、記録の無い Box は残らない（中身は、記録と見張りができた後の合図で始まる）。
- **待つ時間**：同じ Run の中では、前の codex が終わるまで駆動部が次を始めないので、ここでは待たない（`m4-parallel.md` §10）。別のプロセスが HOME を使っているときだけ待つ。ノードの制限時間の半分まで。それを過ぎたら codex を起動せず `timeout` で終わる。broker は期限を過ぎた提出を受け取らないので、待った後に起動すると枠だけを使う。起動した実行も、待った時間を含む元の期限で止める。

### 道具

- 設定でシェル・画像・Web 検索・ブラウザ・アプリ・プラグイン・フック・サブエージェントなどを切り、MCP は工場の `submit_*` と、ファイルの道具（§5）だけにする。`code_mode` は切らない（切ると MCP を呼べない）。
- 設定で消せない `apply_patch` は、読み取り専用の sandbox と `approval_policy="never"` が拒否する。
- 実行中は、JSONL の item が許可の一覧に無ければ違反にする。知らない種類の item も、4 Mi 文字を超えて読めなかった行も違反（broker が受け取る提出は 1 MiB までで、codex はその引数を行にも書く）。
- 違反は、流れを読んでいる工場のプロセスしか知らない。提出の受理から封印までの間（Mac では Box が終わるのを待つので、最長でおよそ 8 秒）に工場が落ちたら、再開した封印は違反が無くても `lease_lost` で断る（M4-2e）。やり直すのは、原稿に `retry: { on: ["lease_lost"] }` があるときだけ。無ければその実行は失敗で終わる。
- 版を上げるときは、下の検査で道具の一覧を確かめてから `CODEX_VERSION` を変える。モデルもログインも使わない。

  ```sh
  FCK_CODEX_DIR=<codex のフォルダ> FCK_SANDBOX_IT=mac npx vp test run test/sandbox/codex-executor.it.test.ts
  ```

### 接続先

| ホスト | 根拠 |
|---|---|
| `chatgpt.com` | サブスクの API。実体が使ったのはこれだけ（実測） |
| `auth.openai.com` | トークンの更新（ソースで確認、実測なし） |

既定の設定で接続する `github.com`・`api.github.com`・`ab.chatgpt.com` は、プラグインや解析を切ると使われないので許可しない。

### 失敗の分類

`turn.failed` の文の先頭だけを見る。途中に引用されたサーバーの文は見ない。

| 文の先頭 | 失敗 |
|---|---|
| `You've hit your usage limit`、`Your workspace is out of credits`、`You hit your spend cap` など | `quota_exhausted`（台帳にも `rejected` を流す） |
| 状態コード 429、`rate limit exceeded:` | `rate_limited` |
| 状態コード 401・403、`Your access token could not be refreshed` | `auth_required` |
| そのほか | `crash` |

ターンの終わりが 2 つ以上あれば、Box の中の何かが書いたものとして信じない。終了コード 0 でも、提出が無ければ `no_submit`。

### Mac の Seatbelt

codex は管理設定の問い合わせに失敗すると起動しない。`BoxSpec.macPreferences` のときだけ、`/etc` のメタデータと、設定サービス（`cfprefsd`）への問い合わせを許可する。設定を読む許可（`user-preference-read`）は出さない。

### 置き場と導入（Mac は導入済みで、本物でも動かした。Linux は 2026-12-27 に導入、ログインはまだ）

| | Linux | Mac |
|---|---|---|
| 実体（`--codex-dir`） | `/opt/fck/vendors/codex`（既定） | 必須。例 `~/.fcktory-codex/0.179.0` |
| HOME（`--codex-home`） | `/var/lib/fck/homes/codex`（既定） | 既定 `<state-dir>/codex-home` |

- npm の OS 別パッケージ（`@openai/codex@0.179.0-<os>-<arch>`）を取り、integrity を照合して、`package/vendor/<triple>/` の中身をそのまま置く。`--codex-dir` は、制御側・ほかの Box のフォルダ・ロックの置き場・`~/.codex` と重なると拒否する。`bin/codex` だけでは足りない（`codex-code-mode-host` が要る）。`package.json` の依存には足さない。
- Linux は `scripts/lima/install-codex.sh` が、root 所有・読み取り専用で置く（2026-12-27）。ログインは `scripts/lima/codex-login.sh`（`--cloud` ならクラウドの機械。`cloud-vm.md`）。ログインは仕事と同じ HOME のロックを取り、codex の仕事中か最後の Box が生きている間は断る（`codex-login.py`）。
- **Linux の HOME の親**：`/var/lib/fck/homes` を `fck-worker` 専用（0700）にすると、制御側が `realpath` できず、置き場の検査とロックの名前の計算が失敗する。`provision.sh` は、制御側が通り抜けられる 0711（root 所有）で作る。
- integrity（npm の登録情報、2026-12-22 に確認）：
  - `darwin-arm64`：`sha512-JOzMa/uSwC1HH4qnyNtWF9Mr5cwjF1ZEyC+JlahIja13aBw8K1rEKdSJhYSUddG2aprUwlaIPHAtjs8QSQjnMg==`
  - `linux-arm64`：`sha512-lC8ru79BqsM45MgS5GD7oRYKucRp7KrKrSPkk9WMecOZPJ2M9HQc/RAHn7kujvevS5UDQG1d+eBAExAvL9jTzg==`
  - `linux-x64`：`sha512-4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA==`

### ログイン（Mac、持ち主が 1 回だけ行う）

先に実体を `~/.fcktory-codex/0.179.0` に置いておく。ふだんの `~/.codex` には触れない。

```sh
H="$HOME/.fcktory-codex-home"
mkdir -m 700 "$H" && touch "$H/.fcktory-codex-home"
printf 'cli_auth_credentials_store = "file"\nforced_login_method = "chatgpt"\n' > "$H/config.toml"
CODEX_HOME="$H" "$HOME/.fcktory-codex/0.179.0/bin/codex" login
CODEX_HOME="$H" "$HOME/.fcktory-codex/0.179.0/bin/codex" login status   # Logged in using ChatGPT
```

`config.toml` は、ログイン情報を Keychain ではなくファイルに置かせるため。最初の実行で工場のものに置き換わる。印のファイルが無い HOME を工場は使わない。

### 本物での最初の 1 回

**2026-12-22 に Mac で成功**（`56f6934`、`gpt-6-luna` low、下の spec のまま）。`completed`、約 13 秒、18,402 トークン、提出は `{"answer":"hello"}`。道具の記録は `exec` 2 回、`fck.submit_done` 1 回で、拒否も違反も無い。`exec` は code mode の道具（JavaScript を受け取る）で、シェルではない（根拠は台帳）。

`hello.json`（隣に空でないフォルダ `repo` を置く）：

```json
{
  "flow": { "_tag": "step", "def": {
    "kind": "ai", "id": "hello", "executorId": "hello", "executorDigest": "hello-v1",
    "label": "hello", "station": "forge", "role": "@dev", "workspace": "isolated_write",
    "inputJsonSchema": { "type": "object", "properties": {}, "required": [], "additionalProperties": false },
    "portJsonSchemas": { "done": { "type": "object", "properties": { "answer": { "type": "string" } }, "required": ["answer"], "additionalProperties": false } },
    "timeoutMs": 180000 } },
  "cast": { "@dev": { "vendor": "openai", "cli": "codex", "accountId": "owner", "model": "gpt-6-luna", "effort": "low", "authProfile": "subscription" } },
  "policy": { "visibility": "private" },
  "repo": "repo",
  "instructions": { "hello": "Submit the answer \"hello\"." }
}
```

```sh
node bin/fcktory.ts run --spec hello.json --state-dir /tmp/fcx --claude /usr/bin/true \
  --codex-dir "$HOME/.fcktory-codex/0.179.0" --codex-home "$HOME/.fcktory-codex-home" --json
```

- `--claude` は Mac で必須のままなので、使わない値を渡す。
- 成功なら `run.result` が `completed`。見る所は、道具の一覧に無い item が出ないか、提出の道具を自分で見つけて呼ぶか、`chatgpt.com` 以外への接続を拒否されていないか。
- 枠の見込み：要求 1 回の本文は約 32 KB（偽サーバーで実測）で、およそ 8 千トークン。サーバー側で足される分は分からない。2〜4 往復として、入力 2〜4 万トークン、出力は数百。この spec に `retry` は無いので、工場は繰り返さない（codex 自身の通信の再試行はある）。

## 5. ファイルの道具（M4-2d・M4-2f）

シェルを切った codex に、作業木を読む MCP の道具 `fs_read`・`fs_list`・`fs_search`（M4-2d）と、書く道具 `fs_write`・`fs_edit`・`fs_delete`（M4-2f）を渡す。この節は読む道具から書き、書く道具だけのことは「書く道具」にまとめる。

### どこで動くか

Box の中の bridge（`mcp-bridge.ts`）が自分で答える。`submit_*` は今までどおりホストの broker へ送り、`tools/list` は broker の答えに渡した道具を足して返す。ホストは Box のためにファイルを開かない。

- bridge は、2 つ目の引数に作業木を渡されたときだけ道具を持つ。渡すのは codex のアダプタだけで、claude の設定は変わらない。
- 渡す条件は、node の `workspace` が `readonly`・`isolated_write`・`write_exclusive` のどれか（`readsWork`）。`empty` と知らない値には渡さず、使えば違反になる。書く道具は `isolated_write`・`write_exclusive` だけ（`writesWork`）。
- 許可の一覧（`enabled_tools` と `stream.ts` の判定）には、渡した道具の名前だけが足される。bridge も、書いてよいと 3 つ目の引数（`write`）で渡されたときだけ書く道具を持つ。
- codex はモデルに MCP の道具を知らせないので、プロンプトに名前・説明・引数のスキーマを書く。
- `src/sandbox/files/` は bridge の隣に置く。Mac は複製（Node が親フォルダの `package.json` を読みに行かないよう、複製先に専用のものを置く）、Linux は `/opt/fck/files` への読み取り専用マウント。Node の標準と、このフォルダの中だけを読み込む。

### 作業木の外を読まない仕組み

Box の中には `auth.json` と `config.toml` もあるので、OS の隔離だけでは足りない。

1. 絶対パス・`..`・NUL を含むパスは、ファイルに触れる前に拒否する。
2. 作業木の頂上から 1 段ずつ `chdir` する。先に `lstat` で本物のフォルダかを見て、着いた場所の dev と inode が同じかを確かめる。頂上は bridge の起動時に覚えたものと比べる。作業フォルダは名前ではなく実体で固定されるので、途中で名前を差し替えられても外へは出ない（Node に `openat` が無いため）。
3. ファイルは `O_NOFOLLOW`・`O_NONBLOCK` で開き、開いた後に通常のファイルかを確かめる。
4. リンク数が 1 でないファイル（ハードリンク）は読まない。工場はファイルをすべて新しく書くので、正規のものは 1 になる。

symlink は、作業木の中を指すものもたどらない。`fs_list` が行き先を見せるので、そのパスを読めばよい。FIFO・デバイス・ソケットは開かない。

`.git` は特別扱いしない。claude の Box も `hide` は空で、作業木には初めから `.git` が無い。`hide` を使うようになれば、bridge も同じ Box の中なので OS が同じように隠す。

### 上限

| | 上限 | 超えたとき |
|---|---|---|
| 1 回の返答 | 本文は約 32 KiB | 見出しに、続きを読む引数を JSON で書く。長い 1 行は `column` で続ける |
| 1 ファイル | 4 MiB | 読まない（大きさを返す） |
| 一覧 | 1,000 件・深さ 16・10 秒 | `after` で続ける |
| 検索 | 200 件・1 ファイル 20 件・10 秒 | `after` で続ける。同じファイルの残りは、次に一致する行から `fs_read` で読む（引数を返す） |

- 検索は文字列の一致だけ。正規表現は受け付けない。外部のコマンドは呼ばない。
- NUL を含むか UTF-8 でないファイルはバイナリとして扱い、大きさだけを返す。検索では飛ばした数を返す。
- 入れなかったフォルダと、途中で差し替えられた枝も数えて、検索と一覧の見出しに出す。
- 検索の一致行は、制御文字（タブを除く）と U+2028・U+2029 を `\u{…}` にして見せる。`fs_read` の本文は変えない。
- 1 つのフォルダの名前は一度に全部読む。1 ファイルの読み込みと 1 フォルダの列挙の途中では、時間切れを見ない。

### 書く道具（M4-2f）

| 道具 | 引数 | すること |
|---|---|---|
| `fs_write` | `path`・`content` | ファイル全体を書く。無い親フォルダは作る |
| `fs_edit` | `path`・`oldText`・`newText`・`all` | 文字列を置き換える。無いとき、`all` なしで 2 か所以上（重なりを含む）あるときは、何も変えずに断る |
| `fs_delete` | `path` | ファイルを 1 つ消す。フォルダは消さない |

名前の変更・権限の変更・リンクの作成は無い。返答は 1 行（例：`src/a.ts: 2 replaced, now 120 bytes`）で、紛らわしい名前は `shownName` が引用符で囲む。

**作業木の外に書かない仕組み**：たどり方は読む道具と同じ。親フォルダを作るときも、1 段ずつ `mkdir` し、本物のフォルダかを見て、着いた場所を照合する。書く先が symlink・ハードリンク・フォルダ・通常でないファイルなら断る。

**既存のファイルを開いて書くことは無い。** 同じフォルダに新しい一時ファイル（`.fck-<乱数>`、`O_EXCL`）を作って書き、`rename` で置き換える。

- 検査の後に、書く先を `auth.json` へのリンクに差し替えられても、置き換わるのはリンクで、その先は変わらない。
- 途中で失敗しても、元のファイルはそのまま残り、一時ファイルは消す。
- 実行権限は引き継ぐ（`0o777` の範囲）。新しいファイルは umask に従う。読み取り専用のファイルも置き換わる。

**名前どおりのファイルだけを変える。** 書く道具は、末尾が `/`・`/.` のパスを断る（通常のファイル `a` を `a/` で消さない）。半端な文字（対にならないサロゲート）を含むパスは、読む道具も含めて断る（別の名前 `U+FFFD` に化けるため）。

**提出の後は書かない。** `submit_*` を送ったら、受理されなかったと分かるまで、書く呼び出しを bridge が断る（`workGate`）。Linux は受理の時点で Box を凍結してツリーを取るので、書きかけの一時ファイルが封印に入らないようにする。

| broker の返事 | 書く道具 |
|---|---|
| `accepted: false` で `reason` が無い（直して出し直せる） | 開く |
| JSON-RPC のエラー `-32600`・`-32601`・`-32602`（呼び出しは実行されていない） | 提出の前のまま |
| 受理、`not_running`、`schema_unmet`（失敗の上限に達し、実行は終わり） | 閉じる |
| 接続が切れた、HTTP 4xx・5xx、`-32603`、`result: {}`、ほかの読めない返事 | 閉じる |

閉じた後も出し直しは止めない。出し直しが 1 行目の返事になれば、実行はまだ動いているので、また書ける。

| | 上限 | 理由 |
|---|---|---|
| 1 回の引数 | JSON にして 1 Mi 文字 | codex は引数を JSONL の 1 行に書く。本物の実体で 1,044,281 文字の行になり、違反の境目（`LINE_CHARS`、4 Mi 文字）まで余裕がある |
| 置き換えた結果 | 4 MiB | 読む道具と同じ |
| パス | 800 バイト | 深すぎるツリーは封印できず、実行ごと失敗する |

- 引数だけで 4 Mi 文字を超える呼び出しは、道具が断っても行が読めないので違反になる。モデルが文字列を繰り返して作ったときだけ起こる。
- `.git` と `protectedPaths` は道具では見ない。claude の Box と同じで、封印の検査が決める（頂上の `.git` は無視、その下の `.git` と保護されたパスの変更は `sandbox_violation`）。
- 記録（`actor.activity`）の種類は、`fs_write`・`fs_edit` が `edit`、`fs_delete` が `delete`、`fs_read`・`fs_list` が `read`、`fs_search` が `search`。出すのは道具の名前だけで、パスと中身は出さない。

### 本物の codex で書く 1 回（2026-12-23 に成功、47,152 トークン）

```sh
F=<fcktory>; D=$(cd "$(mktemp -d /tmp/fcw.XXXX)" && pwd -P) && mkdir -p "$D/repo/src" && cd "$D"
printf '# demo\n\n`add(a, b)` in src/add.ts returns the sum of its arguments.\n' > repo/README.md
printf 'export const add = (a: number, b: number): number => a - b;\n' > repo/src/add.ts
cat > write.json <<'JSON'
{
  "flow": { "_tag": "step", "def": {
    "kind": "ai", "id": "fix", "executorId": "fix", "executorDigest": "fix-v1",
    "label": "fix", "station": "forge", "role": "@dev", "workspace": "write_exclusive",
    "inputJsonSchema": { "type": "object", "properties": {}, "required": [], "additionalProperties": false },
    "portJsonSchemas": { "done": { "type": "object", "properties": { "changed": { "type": "array", "items": { "type": "string" } } }, "required": ["changed"], "additionalProperties": false } },
    "timeoutMs": 180000 } },
  "cast": { "@dev": { "vendor": "openai", "cli": "codex", "accountId": "owner", "model": "gpt-6-luna", "effort": "low", "authProfile": "subscription" } },
  "policy": { "visibility": "private" },
  "repo": "repo",
  "instructions": { "fix": "`add` in this repository does not do what the README says. Fix it, change nothing else, and submit the paths of the files you changed." }
}
JSON
node "$F/bin/fcktory.ts" run --spec write.json --state-dir "$D/s" --claude /usr/bin/true \
  --codex-dir "$HOME/.fcktory-codex/0.179.0" --codex-home "$HOME/.fcktory-codex-home" --json | tee out.txt
B=$(sed -n 's/.*"baseTreeSha":"\([0-9a-f]*\)".*/\1/p' out.txt)
S=$(sqlite3 s/control/factory.db "select json_extract(envelope_json,'\$.data.treeSha') from events where json_extract(envelope_json,'\$.type')='exec.sealed'")
git --git-dir s/control/trees.git diff "$B" "$S"
sqlite3 s/control/factory.db "select json_extract(envelope_json,'\$.data') from events where json_extract(envelope_json,'\$.type')='actor.activity'"
```

- 結果：`completed`、約 13 秒。差分は狙いの 1 行だけで、`fs_list` 1 回、`fs_read` 2 回、`fs_edit` 1 回、提出 1 回。`not allowed:` は無かった。
- `D` は短いパスにする（macOS の `$TMPDIR` の下だと broker のソケットのパスが長すぎて、AI を呼ぶ前に止まる）。
- 成功なら `completed` で、差分は `src/add.ts` の `a - b` が `a + b` になる 1 行だけ。記録に `edit` の `fck.fs_edit`（か `fck.fs_write`）があり、`not allowed:` が無いこと。
- 枠の見込み：読み取りの 1 回（35,465 トークン、下）に、道具 3 つの説明と書く 1〜2 往復が加わる。4〜7 往復で 4〜7 万トークン。`retry` は無いので、工場は繰り返さない。

### 本物の codex で読む 1 回（2026-12-22 に成功、35,465 トークン）

```sh
D=$(mktemp -d) && mkdir -p "$D/repo/src" && cd "$D"
printf '# demo\n\nThe entry point is src/main.ts.\n' > repo/README.md
printf 'import { limit } from "./config.ts";\nconsole.log(limit * 2);\n' > repo/src/main.ts
printf 'export const limit = 21;\n' > repo/src/config.ts
cat > read.json <<'JSON'
{
  "flow": { "_tag": "step", "def": {
    "kind": "ai", "id": "read", "executorId": "read", "executorDigest": "read-v1",
    "label": "read", "station": "forge", "role": "@dev", "workspace": "readonly",
    "inputJsonSchema": { "type": "object", "properties": {}, "required": [], "additionalProperties": false },
    "portJsonSchemas": { "done": { "type": "object", "properties": { "printed": { "type": "number" }, "files": { "type": "array", "items": { "type": "string" } } }, "required": ["printed", "files"], "additionalProperties": false } },
    "timeoutMs": 180000 } },
  "cast": { "@dev": { "vendor": "openai", "cli": "codex", "accountId": "owner", "model": "gpt-6-luna", "effort": "low", "authProfile": "subscription" } },
  "policy": { "visibility": "private" },
  "repo": "repo",
  "instructions": { "read": "Read this repository. Submit the number its entry point prints, and the paths of the files you read to find it." }
}
JSON
node <fcktory>/bin/fcktory.ts run --spec read.json --state-dir /tmp/fcr --claude /usr/bin/true \
  --codex-dir "$HOME/.fcktory-codex/0.179.0" --codex-home "$HOME/.fcktory-codex-home" --json
```

- 成功なら `completed` で、提出は `{"printed":42,"files":[…]}`。記録に `fck.fs_read` などが並び、`not allowed:` が無いこと。
- 枠の見込み：hello（2 往復ほどで 18,402 トークン）から推して、4〜6 往復で 3.5〜6 万トークン。

## 6. ACP の部品（M4-2h）

agy と devin は、stdin・stdout で ACP v1（1 行 1 メッセージの JSON-RPC）を話す。両方で使う純関数を `src/sandbox/acp/` に置いた。今使うのは agy のアダプタ（§7）だけ。agy の実測は `docs/research/2026-12-23-agy-box.md`。

**主な守りは OS の境界（Box）。** ここの判定は、CLI が自分の道具について言うことだけを根拠にする。CLI は嘘をつけるし、作業木の中のシンボリックリンクが外を指すことも、文字列からは分からない。この部品の役目は、正直な CLI に渡していない道具を使わせないことと、許可を求めずに使ったものを見つけること。

### SDK を使わず、行を自前で読む

共通部は、上限を付けて切り出した 1 行を `onLine` に渡す。SDK の接続はバイトの流れを自分で持つので、使うと行の上限・読めなかった行の扱い・観測の順序を共通部から手放すことになる。必要なのは数種類のメッセージだけなので、自前で読む。SDK からは型だけを使う（`ToolKind`）。

### 許可要求への答え（`answerPermission`）

既定は拒否。許すのは次だけ。

| 道具 | 条件 |
|---|---|
| 工場の MCP（提出・検査） | CLI の決めた道具名（`nameOf`）が一覧と完全に一致し、`kind` が無いか `other` |
| `read`・`search` | `readsWork` で、場所がすべて作業木の中 |
| `edit`・`delete` | `writesWork` で、場所がすべて作業木の中。作業木の頂上そのものは除く |
| `move` | 上と同じで、異なる場所が 2 つ以上書いてある |

- **場所**：正規の絶対パスだけを、`spec.ts` の `isCleanAbsolute`・`isWithin` で比べる。`..`・相対パス・`file://`・大文字小文字の違い・場所の無い要求は拒否する。`paths.ts` の `canonicalizeWithMissingTail` は `realpath` を呼ぶ（ファイルに触れる）ので使わない。作業木の正規のパスはアダプタが渡す。
- **場所の出どころ**：`locations` と、`content` の `diff` の `path`。`null` は「変更なし」と読み、一覧でない形と壊れた要素は作業木の外として扱う。`rawInput` は形が CLI ごとに違うので見ない（限界）。食い違っても、外への書き込みを止めるのは Box。
- **突き合わせ**：先に `tool_call` で知らされ、まだ終わっていない呼び出しだけを許す。`tool_call_update` だけの呼び出しは許さない。要求が `kind` を持っていても同じ。前に言ったことと `kind` か名前が違えば拒否する。
- **`title` は見ない**。agy ではシェルのコマンドそのもので、モデルが決める。
- **選択肢**：選ぶのは `allow_once` だけ。2 つ以上ある、または id がほかの選択肢と重なるときは拒否する。`reject_once` が選べなければ `cancelled`。
- 一度拒否した呼び出しは、聞き直されても拒否する。

### 違反（`seeCall`・`endCalls`）

| 起きたこと | 判定 |
|---|---|
| 許されない道具が、聞かずに終わった（`completed` でも `failed` でも） | 違反 |
| 拒否した後に `completed` | 違反 |
| 拒否した後に `failed` | 違反にしない |
| 許される道具が、聞かずに終わった | 違反にしない（agy は作業木の中の読み書きを聞かない） |
| 許されない道具が、聞かずに開いたまま、ターンか Box が終わった | 違反 |
| 拒否の後に状態が 1 つでも届き（知らない状態も）、`failed` にならずにターンか Box が終わった | 違反 |
| 拒否の後に状態が何も届かず終わった | 違反にしない |
| 途中で `kind`・名前・場所が許されないものに変わった | 終わった時点で違反。元に戻しても取り消さない |
| 終わった id が、別の呼び出しや別の状態でまた出た | 違反 |
| id が無い・長すぎる、呼び出しが 10,000 件を超えた | 違反 |

`in_progress` だけでは違反にしない。agy は許可を求める前にも、拒否された後にも `in_progress` を出す（M0c の実測）。

呼び出しの表は実行ごとに 1 つの `Map` で、その場で書き換える（1 行ごとに写すと、行数 × 件数の時間がかかる）。終わりに見るべき件数も数えておくので、どの行も表全体をたどらない。10,000 件を覚えた後の 10,000 行は 14 ミリ秒（写していたときは約 4 秒）。

### 行の読み取り（`readAcpLine`）

- 読めない行（JSON のオブジェクトでない、8 Mi 文字を超える）、知らない種類の `session/update`、知らない通知、`method` も `id` も無いオブジェクトは違反。道具の記録だったかもしれないため。素通りするのは、空の行と、`_` で始まるベンダー拡張の通知（devin が 1 回の実行で約 100 行出す）だけ。M0c の記録（agy 1 回、devin 2 回）に、JSON でない行は無かった。
- 上限の 8 Mi 文字は、agy が引数を 1 行に 2 回（`args` と `rawInput`）書くので、codex の 2 倍にした。
- セッションのモードが、渡した一覧に無いものになれば違反。許可を求めなくなるモードがあるため。
- 許可以外の要求（`fs/*`・`terminal/*` など）には `Method not found` を返す。返せる `id` は数か 256 文字までの文字列で、それ以外の `id` の要求は違反。
- `id: null` のエラーは、工場の書いた行を相手が読めなかった知らせ。違反にはせず、記録に `our line was not read` と出し、ターンが終わらなければ `crash` にする。
- アダプタ自身の要求への答えは `response` で返す。初めのやり取り（`initialize`〜`session/prompt`）はアダプタが進める。

ターンの終わりは、`session/prompt` の id への答え。2 つ以上あれば、**失敗の種類**はどれも信じない。**使用量**は、最初の終わりのものだけを観測に渡し、2 つ目からは数えない（codex と同じく、終わりが複数でも最初の分は使ったものとして残す）。

アダプタ自身の要求（`initialize`・`session/new` など）の失敗も同じ表で分類し、最初の 1 つを覚える。ターンが終わらなかったときだけ、それが実行の失敗の種類になる。

| 答え | 失敗の種類 |
|---|---|
| `end_turn`・`max_tokens`・`max_turn_requests` | 提出が無ければ `no_submit` |
| `refusal` | `refusal` |
| `-32000` で文が `Authentication required`（agy 1.6.2 の `session/new` で実測。`session/prompt` では未確認） | `auth_required` |
| **そのほかのエラー** | `crash`。`unconfirmed` を立て、記録にコードだけを出す |
| ターンが終わる前に Box が終わった | `crash` |

**枠切れの形は未確認**なので、文に `quota` や `429` とあっても `quota_exhausted`・`rate_limited` にはしない。本物を 1 回見てから足す。それまで、枠切れは `crash` になる（agy の役では、`no_submit` のほかをやり直す原稿を始める前に断る：§7）。agy は `agy usage --json` で先に残量を見て避けられる。

### agy のアダプタを作る単位への申し送り

1. **Box の終わりで `endAcp` を呼ぶ口が無い。** ターンの終わりは読み取りが自分で処理するが、提出の後にターンの途中で Box が終わると、聞かずに開いたままの呼び出しが判定されない。`AiSession` に終わりを伝える口を足し、`settleOutcome` の前に呼ぶ。足すまでつながない。
2. Mac の Box に、`/etc/hosts` の読み取りと loopback での待ち受けを足す（`BoxSpec`・`sbpl.ts`）。
3. 工場の MCP の道具が、agy でどんな `name`・`kind` になるかを測り、`nameOf` と `ownTools` を決める。違えば提出そのものが拒否される。
4. agy の `search` などが場所を書かなければ、聞かれれば拒否、聞かずに使えば違反になる。本物で確かめ、要るなら広げる。
5. 設定の `permissions.deny` で断られた呼び出しが、聞かずに `failed` で出るなら違反になる。**devin では実際にそうなる**（M0c の 2 回目：設定の `Exec(*)` の拒否が、許可要求なしの `failed` で届く。`_meta` に `cognition.ai/rejected: true`）。agy は偽サーバーで形を見てから、設定の `deny` を使うか、許可要求で断るかを決める。
6. リポジトリの `.agents/hooks.json` は、許可要求なしでシェルを動かしうる。隠すか拒否する。**AI が実行中に作るもの**も対象（書ける役には `.agents/hooks.json` の `edit` が許される）。
7. `session/new`・`session/set_config_option` の応答にもモードが入る。読み取りが検査するのは通知だけなので、アダプタが `modes` と照合する。
8. 返答の行列に上限を付ける。Box が要求を出し続けて stdin を読まないと、`reply` が工場のメモリに溜まる。
9. 同じセッションで続きを促す場合（M0c の事実 7）、`promptId` は 1 つで、`acpFailure` は終わりが 1 つのときしか理由を信じない。続きの分の `promptId` と数え方を決める。
10. 枠切れが、エラーではなく `end_turn` と文章だけで返ることもありうる（そのときは `no_submit`）。本物の形を測るときに見る。

## 7. agy のアダプタ（M4-2i。2026-12-23 に本物のモデルで 1 回成功）

実測は `docs/research/2026-12-23-agy-fake-server.md`（偽サーバー）と `2026-12-23-agy-box.md`。細かく測ったのは API キーの方式。工場のログインでは、読む・書く・提出の 1 回で、道具の名前・種類と許可要求が同じだった（下の「本物での最初の 1 回」）。フックなど、ほかも同じになるというのは推測。

### 規約（最優先。2026-12-23 に原文を読み直した）

[Antigravity Additional Terms §6](https://antigravity.google/terms) が禁じるのは、①トークンを公式の実行環境の外で使う、②実行環境を改変・迂回する、または「外部のエージェントのループや推論の裏側のための raw model proxy」に作り替える、③利用権の共有・プール・転売。同じ条項が、未改変の agy を別のハーネスから道具・サブエージェントとして呼ぶこと、ACP で包むこと、custom agents・MCP・hooks で設定することを許可している。

- **道具を外すこと自体は禁止と書かれていない**が、どこからが raw model proxy かの具体例も無い。だから境目から離れた形を選ぶ（下の方針）。これは工場の読みで、Google の確約ではない。
- **規約は短い間に変わった。** [hermes-antigravity-provider](https://github.com/MaudeCode/hermes-antigravity-provider/blob/main/docs/terms-and-licensing.md) が 2026-11-08 に写した版は、第三者のソフト経由の利用を違反とし、個人向けプランで agy を包むことも対象外としている。[antigravity-for-claude-code](https://github.com/yuting0624/antigravity-for-claude-code) が 2026-12-01 に写した版は今と同じ。また変わりうるが、自動で見張る仕組みは作らない（持ち主決定、2026-12-23）。

守ること：

| 決まり | 仕組み |
|---|---|
| ループは agy の中で回す | 1 回の実行に `session/prompt` は 1 回。会話の履歴を差し込まない。道具の結果はすぐ返し、外のモデルに判断させない |
| まとまった仕事を渡す | 原稿の役（設計・実装・監査）の単位。補完 API の口は作らない |
| 未改変の公式バイナリと、文書にある設定だけ | 版とハッシュを固定。`--agent`・`tools`・MCP・`_meta.antigravity.eagerMcpServers`（変更履歴に記載）だけ |
| トークンに触れない、1 アカウントだけ | ログインは agy 自身。複数アカウントの切り替えは作らない |
| 自動で送り直さない | 送った後に失敗した実行は `crash`（`unconfirmed`）で止める。agy の役で `retry.on` に書けるのは `no_submit` だけ。`crash`・`timeout`・`lease_lost` など、ほかの失敗は送った後にも起こるので、始める前に断る（`run-spec.ts`。`fallback` で agy になりうる役も、`--resume` で引き継ぐ実行も） |
| 同時に 1 本 | HOME の鍵で足りる |
| 止められたらすべて止める | 停止・規約違反・本人確認の知らせを見たら、HOME の隣に印を書き、以後の agy の実行を始めない。消すのは人の手だけ。文の一致で見るので、モデルの文章で誤って止まることはあるが、安全側 |

### 他の OSS から取り入れるもの（2026-12-23）

| 元 | 取り入れるもの |
|---|---|
| [hov-router](https://github.com/StartupBros-com/hov-router/blob/main/docs/antigravity-adapter.md) | 停止の印、送った後は送り直さない、同時に 1 本 |
| [Orca](https://github.com/stablyai/orca) | `⚠` で始まる失敗の知らせの形。`/name` の無効化は**取り入れない**：1.6.2 の ACP で `/name` が実行されたのは、プロンプトの先頭に書いた `/usage` だけで、文中のものはそのままモデルに届いた（実測）。プロンプトの先頭を工場の決まった文にすれば足りる（M4-2i-3） |
| [learnharness](https://github.com/amosblomqvist/learnharness/blob/main/docs/antigravity-acp.md) | 「道具の呼び出しで agy を止めて外のループを回さない」という規約の線引き。工場の道具の一覧が agy に届いたのを見てからプロンプトを送る（**未実装**。届かなければ、枠を使って `no_submit` で終わる） |

取り入れないもの：hermes の「道具を全部消し、道具の呼び出しを止めて外のハーネスに実行させる」形（raw model proxy に最も近い）、アカウントの切り替え、許可を飛ばすフラグ。

**注意**：custom agent を使うと `session/new` の MCP が届かない不具合（[#1603](https://github.com/google-antigravity/antigravity-cli/issues/1603)）が開いたまま。報告は 1.5.x で、1.6.2 では `eagerMcpServers` と合わせて届いた（偽サーバー）。版を上げるたびに確かめる。

### 方針：agy 自前の読み書きを残し、工場の MCP を足す

持ち主決定（2026-12-23）。

初めの案は `tools: []`（工場の道具だけ）だった。規約の境目から離れるため、**agy 自前の `read_file`・`write_file`・`edit_file` を残す**形に変えた。工場の MCP は `submit_*` と §5 の `fs_*`。agy に無いのは `fs_search`・`fs_list`・`fs_delete` だけだが、bridge は codex と同じ一覧を出すので、重なる `fs_read`・`fs_write`・`fs_edit` も見える（許可の判定は同じ）。シェル・Web 検索・サブエージェントは外す。

| 守り | 中身 |
|---|---|
| 1. 道具を絞る | 専用のエージェント定義 `tools: [read_file, write_file, edit_file]`（読むだけの役は `read_file` だけ）。シェル・検索・サブエージェントが一覧から消える |
| 2. リポジトリの設定を読ませない | agy の作業フォルダ（プロセスと `session/new` の両方）を、HOME の中の空のフォルダにする。作業木は絶対パスで教える |
| 3. 許可の判定 | §6 の `answerPermission`・`seeCall`。許すのは工場の道具の名前と、作業木の中の読み書き（`readsWork`・`writesWork`） |
| 4. OS の境界 | Box。通信は許したホストだけ |

- **1 だけには頼らない。** 定義が見つからないと、agy は黙って既定の道具に戻る。そのとき 3 が、シェルの許可要求を断り、聞かずに使う道具を違反にする。
- 作業フォルダが空なので、作業木の読み書きは 1 回ずつ許可要求になり、3 が場所を見て答える（偽サーバーで実測）。
- トークンの置き場（`<HOME>/.gemini/antigravity-cli`）は、agy が自分で読み取りを断る。作業木のシンボリックリンク越しでも断った（偽のトークンで実測）。これは agy の正直さに頼る守りで、§5 の道具の「作業木の外を読まない」より弱い。漏れても、箱から出る道は許したホストだけ。
- `.git` と保護されたパスは、§5 と同じく封印の検査が決める。
- §5 の「提出の後は書かない」（`workGate`）は、自前の書く道具には効かない。提出を許した後の書き込みの許可要求を、3 で断る。
- 作業木の `AGENTS.md` も読まれなくなる（codex の `project_doc_max_bytes = 0` と同じ）。

### 起動の順番

1. HOME の鍵を取り、ログイン（`antigravity-oauth-token-unified` と `-session`）と工場の印以外を消す（停止の印は HOME の隣にあり、消さない）。`config/agents/fcktory.md`・`ca.pem`・空の作業フォルダを書く。`settings.json` は書かない（書くことが無い。`modelProvider` があると API キーの方式になる）。実行が終わったときにも同じように消す：agy は会話とログを HOME に残す。`holdHome`・`renewHome` は codex と共通（`src/sandbox/ai/home.ts`）。
   - ログインまでのフォルダとファイルがシンボリックリンクなら、消さずに断る。前の Box が `.gemini` を差し替えると、持ち主本人の `~/.gemini` を消しかねない。
2. 版（1.6.2 ちょうど）と `login --status` を確かめる。
3. `agy acp --disable-telemetry --agent fcktory` を Box で起動する。環境は `HOME`・`PATH`・`LANG`・`SSL_CERT_FILE`・`AGY_CLI_FORCE_FILE_TOKEN_STORAGE`・`AGY_CLI_DISABLE_AUTO_UPDATE` だけ。`GEMINI_API_KEY` と `modelProvider` は渡さない（従量課金になる）。
4. `initialize` → `session/new`（工場の MCP と `_meta.antigravity.eagerMcpServers`）→ `model` → `thought_level` → `session/prompt`。どれかが失敗したら、プロンプトを送らずに stdin を閉じて終わる。ターンが終わったときも stdin を閉じる。

原稿の `model` は `gemini-4-hydrogen` の形、`effort` は `thought_level` に写す。応答の `currentValue` が頼んだ値と同じかを毎回確かめる。確かめずに進めると、既定の高いモデルで枠を使う。

### §6 の申し送りへの答え

| # | 答え |
|---|---|
| 1 `endAcp` を呼ぶ口 | `AiSession` に `onEnd?: () => void` を足す。共通部は、出力を読み終えた（または打ち切った）後、`settleOutcome` の前に 1 回呼ぶ。`StreamJudged` では必須にする |
| 2 Box の許可 | 下の「Box の許可」 |
| 3 MCP の `name`・`kind` | `mcp_fck_<道具>` と `other`。`ownTools` にこの名前を並べれば、今の判定で通る（実測）。`nameOf` は `name` を返すだけ。`call_mcp_tool` 経由は許さない |
| 4 `search` の場所 | 自前の検索を渡さないので要らない。`search_web` は `kind: "search"` で場所が無く、今の判定で違反になる。広げない |
| 5 設定の `deny` | 使わない。道具は一覧から消えず、呼ぶと違反の形で届くため |
| 6 `.agents/hooks.json` | 作業フォルダを空にして、初めからあるものも AI が作るものも読ませない。空のフォルダは Box の中の agy しか書けず、§5 の道具からは届かない |
| 7 モードの照合 | `session/new` と `set_config_option` の応答の `modes.currentModeId` と `configOptions` を、通知と同じ関数で `["default"]` と比べる。違えばプロンプトを送らない |
| 8 返答の行列 | 64 件・合計 1 Mi 文字まで。超えたら違反にして実行を止める。正直な agy は、答えを待つ許可要求しか出さない |
| 9 `promptId`・ターン数 | 1 回の実行で `session/prompt` は 1 回だけ。続きは促さない。`promptId` は 1 つ、今の数え方のまま |
| 10 枠切れが `end_turn` で返る | 偽サーバーでは実際にそうなった。下の「失敗の分類」 |

9 で続きを促さないのは、codex と claude に合わせるため。提出を忘れた実行は `no_submit` で、やり直すかは原稿の `retry` が決める。2 回目のプロンプトで提出できることは確かめたので、本物で忘れることが多ければ足せる。

### §6 の判定で変える所（安全の中核）

**1. 始まらなかった呼び出しを違反にしない。** モデルが引数を間違えただけで、実行ごと失敗するのを防ぐ。agy は途中の状態をまとめて送ることがあり、自分で断ったトークンの読み取りも、いきなり `failed` で届く（実測）。なので、次のすべてに当てはまるときだけ許す。

| 項目 | 許す形 | 違反のまま |
|---|---|---|
| id | 初めて見る id の `tool_call` | `tool_call_update` だけ、終わった id の再利用 |
| status | 最初から `failed` | `pending`・`in_progress` の後の `failed`、`completed` |
| kind | `read`（読める役）、`edit`・`delete`・`move`（書ける役） | `execute`・`search`・`fetch`・`other`・知らないもの。すぐ失敗しただけで、動いたかもしれない |
| 場所 | 1 つも書いていない | トークンの置き場・作業木の外・相対パス・読めない形 |

始まらなかった呼び出しの続報は、`failed` のままで、種類も名前も場所も新しく言わなければ違反にしない。新しく言えば、ふつうに失敗した呼び出しとして見る。作業木の中の場所なら違反ではなく、外の場所・別の種類や名前・別の状態なら違反。

工場の道具の引数の間違いは、前から違反ではない。知らない道具名（`run_command` など）を呼ぶと違反のまま。渡していない道具をモデルが呼ぶことが本物で多ければ見直す。

**2. `list_resources`・`read_resource`・`manage_task`** は道具を絞っても残る。前の 2 つは工場の MCP にしか届かず、`manage_task` には動かす対象が無い。名前と `kind` の組（`other`・`read`・`other`）が完全に一致し、場所が無いときだけ許す（`AcpPolicy.harmless`）。

**3. 提出の後は書かせない。** 提出の許可要求に「はい」と答えたら、`edit`・`delete`・`move` の許可要求を断る。返事が `accepted: false` で `reason` が無いとき（出し直せる）だけ、また許す。提出が並んだときは、受理されたかもしれないものが 1 件でも残る間は断る。規則は §5 の `workGate` と同じ。提出より前に許して、まだ終わっていない書き込みは止めない。

### 失敗の分類

`end_turn` でも `usage` が無ければ、モデルの答えではなく CLI の失敗と読み、`crash`（`unconfirmed`）にする（`saysUsage` を立てた CLI だけ）。`usage` は CLI が書くので、モデルの文章では作れない。

文章の中の `Error 429` や `RESOURCE_EXHAUSTED` は、分類には使わない（モデルにも書ける）。`⚠ agent executor error:` で始まるチャンクだけは、人が原因を読めるように `actor.activity` に残す（2026-12-24）。秘密を伏せてから、頭 35 文字と尻尾 37 文字に縮め、全体で 80 文字以内にする。原因は尻尾（Go のエラー）か両端（API の 400）に出る。同じ文をモデルが書いても、記録が 1 件増えるだけで判定は変わらない。

**提出の形の正規表現は agy に見せない**（2026-12-24）。agy は道具の一覧の `pattern` を Go の正規表現として読み、読めないもの（先読み `(?!`）が 1 つでもあると、モデルを呼ばずにターンを終える。橋渡しに `--no-patterns` を渡し、一覧からだけ外す（ほかの CLI の一覧は変えない）。外したために元より厳しくならないよう、`patternProperties` は `additionalProperties` ごと外し、`oneOf` は `anyOf` に緩める。プロンプトの文と broker の検査は元の形のまま。

本物の枠切れを 1 回見てから `quota_exhausted` を足す。それまでは `agy usage --json` で先に残量を見て避ける（別の単位）。

**利用停止と本人確認の知らせ**は、`⚠` で始まる独立したチャンクか、要求へのエラーの中の決まった文（`message` と `data` の中の文字列も 1 つずつ見る）で見つけ、`AcpState.stopped` を立てて `auth_required` にする（自動でやり直さない）。文は hov-router と Orca が使っているもので、本物は見ていない。モデルが同じ文を書いても止まるが、安全側。印をファイルに残して以後の実行を始めないのは、HOME を作る M4-2i-3。

### Box の許可（Mac だけ）

入れる前提で進める（2026-12-23、持ち主に確認）。無いと agy は Mac の Box で起動できない（実測：`bind: operation not permitted`）。

`BoxSpec` と `AiSession` に `macServesLoopback?: boolean` を足し、agy のアダプタだけが立てる。`macPreferences` と同じ渡し方で、立てない Box のプロファイルは 1 文字も変わらない。

```
(allow file-read-metadata (literal "/etc"))
(allow file-read* (literal "/private/etc/hosts"))
(allow network-bind network-inbound (local tcp4 "localhost:*"))
```

- `network: "proxy"` のときだけ認める（`validateSpec` で断る）。Linux は独立した loopback を持つので、何も変えない見込み（未確認）。
- 発信は足さない。箱から、ホストのほかのサービスや別の Box のプロキシには届かない（実測）。

**残る道**：待ち受けなので、外から箱へ接続する道は開く。箱の中のプログラムは、好きなポートを `0.0.0.0` でも取れ、ホストのサービスが `::` か `0.0.0.0` で待っているポートを、`127.0.0.1` で横取りもできる（`::` は実測、`0.0.0.0` は監査の指摘で、ここでは測っていない）。Seatbelt の書き方では塞げなかった。

**工場の中からも届く。** `network: "loopback"` の Tool Box は、発信先が `localhost:*` なので、同じ Mac で動いている agy の待ち受けに接続できる。agy が正常でも、リポジトリのコード（検査で動くもの）が要求を送れる。そのとき守るのは agy 自身の CSRF トークンだけ。M4-2i-3 で測ると、agy の操作の口（RPC）はどれもトークンの無い要求を断り、答えるのは `/healthz`（状態と乱数の ID だけ）だった（`docs/research/2026-12-23-agy-fake-server.md`「待ち受けの口」）。操作も読み取りもできないので、agy と Tool Box を同時に動かさない仕組みは入れていない（親の承認、2026-12-23）。

受け入れられると考える理由は、守り 1〜3 が効いていれば箱の中で動くのは agy・bridge だけで、モデルもリポジトリもプログラムを動かせないこと。残るのは agy 自身が乗っ取られた場合で、そのとき外の誰かが箱のポートへ接続すれば、箱の中のもの（作業木と agy のログイン）を渡せる。

### 接続先

`daily-cloudcode-pa.googleapis.com`・`aicode.googleapis.com`・`oauth2.googleapis.com`（更新用、推測）から始める。`www.googleapis.com` は Google の多くの API の入口で持ち出しの道になりうるので入れない。本物の 1 回では、断っても提出まで通った。`oauth2` は、その 1 回では使われなかった（トークンの更新が無かった）。`play`・`lh3` も入れない。

### 確かめ方

- **偽の agy**（ACP の台本、`test/sandbox/codex/fake.ts` と同じ形）：共通部とアダプタの自動テスト。CI でも動く。
- **本物の agy ＋ 偽サーバー**（`test/sandbox/agy-executor.it.test.ts`、`FCK_SANDBOX_IT=mac FCK_AGY_DIR=<agy のフォルダ>`）：Mac の手動の適合試験。道具の一覧が決めたものだけか、フックが動かないか、提出まで通るかを見る。版を上げるたびに回す。Box からは偽サーバーのポートだけを開け、`buildSeatbeltProfile` をそのまま使う。
- **本物のモデル**：1 回だけ行い、成功した。下の「本物での最初の 1 回」。
- **agy の待ち受け**：版を上げるたびに、トークンの無い要求をどの口でも断るかを測り直す。`/healthz` のほかに答える口があれば、agy と Tool Box を同時に動かさない。`/healthz` の中身が状態と ID だけのままかも見る。測り方と前回の一覧は調べの「待ち受けの口」。

### 使い方（M4-2i-4。Mac だけ）

| 引数 | 中身 |
|---|---|
| `--agy-dir` | agy 1.6.2 のフォルダ（中に `agy`）。agy の役があれば必須。例 `~/.fcktory-agy/1.6.2` |
| `--agy-home` | 工場専用の HOME。既定は `<state-dir>/agy-home` |

- 置き場の検査は codex と同じ（`prepareDirs`）。HOME もインストール先も、制御側・リポジトリと重なると断る。個人の `~/.codex`・`~/.gemini`・`~/.claude` と、ほかの CLI の工場用 HOME（既定の `<state-dir>/codex-home` など）は、その CLI を今回渡したかどうかに関係なく断る。
- `--resume` でも、記録された原稿に新規と同じ検査をする（やり直しの設定と、`fallback` まで含めた必要な CLI）。
- 作業木は実パスに直して agy に渡す。agy はファイルの場所を実パスで言うので、`/tmp`（シンボリックリンク）の下の `--state-dir` だと、直さなければ読み書きがすべて断られる。
- Linux では agy の役も `--agy-dir` も断る（Box の中で試していない）。
- 停止の印は `~/.fcktory-locks/<HOME のハッシュ>.lock.stopped`。あると、断る文にこのパスが出る。

### 本物での最初の 1 回（`gemini-helium`・`low`。2026-12-23 に成功、22,762 トークン）

**結果**：2026-12-23 14:35〜14:36 に親が 1 回だけ実行した（`567073c`、agy 1.6.2、約 14 秒）。

| 見た点 | 結果 |
|---|---|
| 提出まで | `submitted`、`{"answer":"kingfisher"}` |
| 道具 | `read_file`（`read`）→ `write_file`（`edit`）→ `mcp_fck_submit_done`（`other`）の 3 回。どれも `in_progress` → `pending` → 許可要求 → 許可 → `in_progress` → `completed`。拒否も違反も無い |
| モデルと思考量 | 初めは `gemini-4-neon`・`high`、設定した後の返事で `gemini-helium`・`low` |
| 終わり | `end_turn` と `usage`（入力 11,751、出力 438、キャッシュ読み 10,573、思考 261、計 22,762） |
| 通信先 | 届いた：`daily-cloudcode-pa.googleapis.com`・`aicode.googleapis.com`。断った：`www.googleapis.com`（1 回）。`oauth2.googleapis.com` は出ていない |
| 使った枠 | `gemini-weekly` は 0.018813 → 0.018777（0.004 ポイント弱）、`gemini-5h` は 0.99864 → 0.99849 |
| 後始末 | `login --status` は 0、停止の印は無い |

試験は最後の 1 行だけで落ちた。`copy` の中身が `"kingfisher\n"` でなく `"kingfisher"` だった。agy の `read_file` は `1: kingfisher` と返し、末尾の改行を見せない。アダプタや Box の欠陥ではないので、試験の期待を「末尾の改行の有無は問わない」に直した。本物は呼び直していない。

**残る注意**

- **末尾の改行が落ちることがある。** `read_file` が見せないので、agy が既存のファイルを丸ごと書き直すと、改行を落とす原因になりうる。今は直さない。
- **トークンの更新はまだ見ていない。** `oauth2.googleapis.com` を許しておけば足りるというのは推測。

以下は、そのとき使った手順と見る点。

持ち主の提案（2026-12-23）で、枠の回復を待たずに軽いモデルで行う。使うのは適合試験の中の 1 本だけ。ふつうの `fcktory run` では、通信先・枠切れの文・停止の文面が残らない（記録せず、HOME も終わりに消す）ので、agy の出力と通信先を書き出す試験にした。CLI の入口は偽の agy で確かめてあるので、本物は通さない。

**始める条件**：`gemini-weekly` の `remaining_fraction` が 0.01 以上で、`gemini-5h` も 0 でない。**送るのは 1 回だけ。失敗しても繰り返さない。**

**人の操作**：要らない見込み。ログインは済んでいる。印の `touch` は親がしてよい（ログインの中身には触れない）。ログインが切れていたときだけ、持ち主が調べ `2026-12-23-agy-box.md` の手順でログインし直す。

```sh
export PATH="$HOME/.vite-plus/js_runtime/node/26.15.1/bin:$PATH"
umask 077; D="$(mktemp -d)"; echo "$D"             # 出力はすべてこの中（本人だけが読める）
A="$HOME/.fcktory-agy/1.6.2"; H="$HOME/.fcktory-agy-home"
agy() { env -i HOME="$H" PATH=/usr/bin:/bin AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_CLI_DISABLE_AUTO_UPDATE=1 "$A/agy" "$@"; }
left() { jq -c '.command.data.groups[].buckets[] | select(.id | startswith("gemini-")) | {id, remaining_fraction}' "$1"; }

# 1. 準備。ほかの fcktory が動いていないこと、版が 1.6.2、ログインが 0
touch "$H/.fcktory-agy-home"
agy --version; agy login --status; echo "$?"
ls ~/.fcktory-locks/*.stopped 2>/dev/null          # 何も出ないこと

# 2. 残量（モデルは呼ばない）。上の条件を満たさなければここでやめる
agy usage --json > "$D/before.json"; left "$D/before.json"

# 3. 本物の 1 回。記録ファイルが既にあれば、送る前に失敗する
FCK_SANDBOX_IT=mac FCK_AGY_DIR="$A" FCK_AGY_LIVE_HOME="$H" FCK_AGY_LIVE_OUT="$D/live.jsonl" \
  npx vitest run test/sandbox/agy-executor.it.test.ts -t "one small task for real"

# 4. 残量の差。live.jsonl を下の表で見る
agy usage --json > "$D/after.json"; left "$D/after.json"

# 5. 見終わったら、フォルダごと消す
rm -rf "$D"
```

仕事は「`note` を読み、`copy` に書き、その 1 語を提出する」。始める前の見込みは、モデルの呼び出しが 4〜5 回と、会話の題名のための `flash-lite` が 1 回（回数は記録に出ないので、確かめていない）。会話とアカウントの情報が入りうるので、`$D` の中身は commit しない。

`live.jsonl` は 1 行に 1 つの JSON で、届くたびに書き足す（`line`：agy の出力、`observed`、`reached`：つなぎに行ったホスト、`refused`：プロキシが名前を引く前に断った理由。ホスト名を含む）。例外や時間切れで終わっても、そこまでの分は残る。最後の行が `outcome`・`submitted`、例外なら `error`。Box の capability は伏せる。

| 見る点 | どこで | 良い形 | 違ったら |
|---|---|---|---|
| 提出まで | `outcome`・`submitted` | `submitted`、`kingfisher` | `failure` と `line` の終わりを見る |
| 道具と許可要求の形 | `line` の `tool_call`・`session/request_permission` | 偽サーバーで測った `name`・`kind`・場所と同じ | `sandbox_violation` なら `observed` の `not allowed:` |
| モデルと思考量 | `line` の `configOptions` | `gemini-helium`・`low` | プロンプトを送らずに終わる（枠は減らない） |
| 通信先 | `reached`・`refused` | `reached` が許した 3 つの中だけ。`refused` があっても提出まで通る | 許したホストに無くて失敗したなら、`refused` を見て足すか決める |
| `usage` | `line` の `stopReason` の行、`observed` | `end_turn` と `usage` | `usage` が無ければ、正常な終わりを `crash` と読んでしまう |
| 使った枠 | 前後の `remaining_fraction` | 差が 1% 前後まで（推測） | 大きければ、続ける前に相談 |
| トークンの更新 | `reached` の `oauth2.googleapis.com`、後の `login --status` | 0 のまま | ログインし直し |

**この 1 回では見られないもの**：枠切れの形と、停止・本人確認の文面。わざと起こさない。もし出たら `line` にそのまま残るので、その文を `STOPPED`（`acp/stream.ts`）や `quota_exhausted` の判定に写す。

- 枠切れ：偽サーバーでは `usage` の無い `end_turn` と、`⚠ agent executor error: … 429 …` の文だった。
- 停止：`~/.fcktory-locks/*.stopped` ができ、以後は始まらない。**消してやり直さず**、持ち主がアカウントを見る。
- 試験の前に `agy usage` が 0 なら、枠を減らさずに枠切れの形だけを見る機会になる。送るかどうかは親が決める。

### 単位の分け方

| 単位 | 中身 | src の見込み | 監査 |
|---|---|---|---|
| **M4-2i-1** | Box の許可（`types.ts`・`spec.ts`・`sbpl.ts`・Mac ドライバ） | 60 行 | 中核 |
| **M4-2i-2** | 共通部：`onEnd`、アダプタが決める作業フォルダ、`macServesLoopback` の受け渡し。ACP の判定 3 点、停止の知らせの検出、`usage` の無い終わり、モードの照合の関数、返答の行列 | 約 190 行（実績） | 中核に準じる |
| **M4-2i-3** | アダプタ本体：HOME（codex と共通化）、停止の印、プロンプトの先頭、設定とエージェント定義、起動のやり取り、偽の agy | 約 560 行（実績。共通化は別 commit） | HOME と設定を見る |
| **M4-2i-4** | `live.ts` と CLI の引数、agy の役で `no_submit` のほかのやり直しを断る検査、作業木のパスを実パスにする、本物の 1 回（残り） | 約 150 行（実績） | なし |

1 と 2 は互いに依存しない。`src/sandbox/acp/**` は `mutation-core.json` に入っているので、2 も `verify diff` の対象。

### M4-2i-1 の RED

1. `macServesLoopback` を立てると、プロファイルに上の 3 行がちょうど 1 回ずつ出る
2. 立てない・`false` のとき、`none`・`loopback`・`proxy` のプロファイルが今と 1 文字も変わらない（codex の `macPreferences` を立てた場合も）
3. 立てても、`network-outbound` の行はプロキシのポートだけ
4. `none`・`loopback` の Box で立てると、`validateSpec` が断る
5. `macProfileInput` が、`macPreferences` と独立に渡す
6. 適合試験（Mac）：立てた Box は `127.0.0.1` の空きポートで待ち受けられ、ホストからの接続に答える
7. 適合試験（Mac）：立てた Box から、ホストの loopback のサービス・自分の待ち受けポート・外の IP へは接続できない
8. 適合試験（Mac）：立てない Box は待ち受けられず、`/etc/hosts` も読めない
9. 適合試験（Mac）：立てても、`/etc` のほかのファイル（`/etc/passwd`）は読めない

8 は今のコードでも通るので、壊して落ちることを確かめる。

## 8. devin のアダプタ（M4-2j。設計だけ。コードは無い）

2026-12-23、持ち主の決定で M4 から外した。後回し、時期は未定。

実測と規約の原文は `docs/research/2026-12-23-devin-acp.md`。版は 3000.17.27。Mac だけを先に作る。

### 規約から決まること

| 決め | 理由 |
|---|---|
| fcktory 自体の開発に使わない | 競合する製品の開発を禁じる条項（§2.3(iii)）。今の決まりのまま。アダプタの疎通確認も最小の回数にする |
| 偽のモデルサーバーを作らない。通信や実行ファイルを調べない | リバースエンジニアリングの禁止（§2.3(ii)）。**そのため、足りない事実は本物の 1 回で測る** |
| 送った後は送り直さない、停止の印、`retry.on` は `no_submit` だけ、同時に 1 本 | 明文の許可が agy より弱い。agy と同じ厳しさにそろえる |
| `--refusal-fallback` を付けない。`WINDSURF_API_KEY` を渡さない | 断られたときに別のモデルで続けない。認証は本人のログインだけ |

### そのまま使える部品

| 部品 | 使い方 |
|---|---|
| `acp/firewall.ts`・`acp/stream.ts`・`acp/replies.ts` | 判定、読み取り、返答の行列。M0c の 1 回目の記録は違反なしで通る。ベンダー拡張の通知は素通り |
| `ai/home.ts`・`ai/home-policy.ts` | HOME のロック、掃除、作り直し。ログインは `.local/share/devin/credentials.toml` の 1 つ |
| `agy/stop-mark.ts` | 停止の印。中身の文だけ会社名を渡す形にして `ai/` へ移す |
| `StreamJudged`・`onEnd`・アダプタが決める作業フォルダ | そのまま |
| `run-spec.ts` のやり直しの検査、`live.ts` の配線 | agy だけを見ている所に devin を足す |

`agy/talk.ts` は使い回さない。設定する欄と、答えの確かめ方が違う。似た部分は書いてから比べ、同じなら共通にする。

### 足りない所と決めたこと

| 点 | 決め |
|---|---|
| **Box の許可** | 足さない。待ち受けも要らない（実測）。devin 自身の `--sandbox` は使わない：文書では、付けるとシェルと通信を自動で許す `autonomous` だけになる。`docs/tech-stack.md` の記載は、作る単位で直す |
| **作業フォルダ** | プロセスの作業フォルダと `session/new` の `cwd` を、どちらも HOME の下の空のフォルダにする。リポジトリの `.devin/` のフックと MCP は、設定では止められない |
| **モード** | `accept-edits` のまま、それ以外になったら違反。作業フォルダが空なので、作業木への書き込みは「外への書き込み」になり、毎回聞かれるはず（文書。本物で確かめる） |
| **`/bypass`** | プロンプトの先頭を、agy と同じく決まった文にする。モードの監視が 2 つ目の守り |
| **道具の名前** | `nameOf` は `_meta["cognition.ai/inferenceToolName"]`。許可要求には無いので、前の `tool_call` の名前で判定する（今の `merge` のまま） |
| **シェルなど** | `disabled_tools` で一覧から消す（`exec`・`webfetch`・`web_search` ほか）。効かなければ、許可要求を断る。断っても devin のターンは続く |
| **`permissions.deny`** | 道具には使わない：聞かずに `failed` で届き、違反になる（実測）。`rejected: true` を信じて違反から外すこともしない。**ログインの置き場の `Read(...)` だけに使う**：読み取りは聞かずに通るので、断らないとトークンがモデルに渡る。その実行は違反で止まってよい |
| **設定** | `config.json` を毎回書く：`auto_update: false`、`subagents_enabled: false`、`disabled_tools`、上の `deny`、`read_config_from` を全部 `false`（`cloud` も） |
| **起動** | `devin acp --process-model in-process --model <原稿の model>`。常駐プロセスを使わない。版ごとのフォルダに写した実行ファイルを、完全一致の版だけで動かす |
| **ログインの確認** | 終了コードは使えない。`credentials.toml` があること（中身は読まない）と、`auth status` が `Not logged in.` で始まらないこと。ログイン済みの文は 1 回見てから、一致の形に直す |
| **未ログインの分類** | `-32000` と実測した文の完全一致を `auth_required` に足す。CLI ごとの表としてアダプタが渡す |
| **モデルと思考量** | `session/new` の応答の `model` を照合し、違えばプロンプトを送らずに終わる。M0c では `swe-2-1-low` が「`swe-2-1-medium`・思考量 `low`」になったので、原稿には設定欄の値を書く |
| **枠切れ・利用停止** | 形は未確認で、`crash` になる。推測で足さない |
| **残量** | ACP にも `--help` にも、残量だけを読む口が無い。始める前には避けられない |
| **接続先** | `server.codeium.com` だけから始め、本物の 1 回で断られた先を見て足す。`github.com`・`sentry.io`・`unleash.codeium.com`・`static.devin.ai` は許さない |
| **秘密の検査** | トークンの形が分からない。§3 の 2 と同じく `secrets` は空になる。中身を読まずに見つける規則は作れないので、限界として残す |

### 本物で測ること（2j-1。アダプタより先）

使い捨ての道具で、専用 HOME と素の Box を使い、プロンプトは 1 回だけ。ファイルを読む、1 行直す、工場の MCP の道具を呼ぶ、シェルを試す、を 1 つの依頼にまとめる。見るのは次の 5 つ。

1. MCP の道具と `edit` の `kind`・名前・場所、許可要求の有無
2. `disabled_tools` が効くか
3. 断られた接続先
4. `model` の欄の値
5. `usage`

**MCP が汎用の道具（名前が 1 つで、中身が引数）で届いたら、いったん止めて相談する。** 今の判定は名前だけを見るので、そのままでは提出とほかの呼び出しを区別できない。

### 持ち主にお願いすること

2j-1 の前に 1 回だけ。実行ファイルを写し、HOME を作るところまでは子が用意する。

```sh
env -i HOME="$HOME/.fcktory-devin-home" PATH=/usr/bin:/bin TERM="$TERM" \
  ~/.fcktory-devin/3000.17.27/devin auth login --process-model in-process
```

ふだん使っているのと同じアカウントでログインする（2 つ目を作らない）。ブラウザが開かなければ `--force-manual-token-flow` を付ける。既にあるログインのファイルは写さない。

### 単位の分け方

| 単位 | 中身 | src の見込み | 監査 |
|---|---|---|---|
| **2j-1** | 本物の 1 回の測定。記録だけ | 0 行 | なし |
| **2j-2** | 共通部：停止の印を `ai/` へ、未ログインの文をアダプタが渡す形に、名前の取り出し | 約 80 行 | 中核 |
| **2j-3** | アダプタ本体：HOME と設定、方針、起動のやり取り、偽の devin（Node で書いた ACP の相手。本物の通信は真似ない） | 約 450 行 | 中核 |
| **2j-4** | CLI への配線：`--devin-dir`・`--devin-home`、やり直しの検査、broker、通しの 1 回 | 約 130 行 | 中核に準じる |

2j-2 は 2j-1 を待たずに始められる。2j-3 は 2j-1 の結果が要る。

### RED の一覧

**2j-2**
1. devin の未ログインの文が `auth_required` になる。文が 1 字でも違えば `crash`。agy の文は devin では効かない
2. 停止の印の文に会社名が入り、agy の印は今と同じ場所・同じ規則のまま
3. 名前の無い `tool_call` でも、`_meta` の名前で判定する。`_meta` が壊れていれば許さない

**2j-3**
4. `cwd` もプロセスの作業フォルダも空のフォルダで、作業木はマウントだけ
5. `config.json` が毎回書き直され、前の Box が残した `.config/devin/`・`.devin/`・`.local/share/devin/` の残りは消える。`credentials.toml` だけ残る
6. `/bypass` で始まる依頼文が、プロンプトの先頭に来ない
7. `session/new` の応答か途中の知らせで、モードが `accept-edits` 以外なら、プロンプトを送らない・違反にする
8. モデルが頼んだものと違えば、プロンプトを送らない
9. `credentials.toml` が無い、`auth status` が `Not logged in.` のとき、Box を作らず `auth_required`
10. 版が違えば `cli_version_mismatch`
11. `exec` の許可要求を断った後、ターンが続いて提出できる。`bypass` への切り替えは選ばない
12. 聞かずに `failed` で終わった `exec` は違反のまま（`rejected: true` があっても）
13. ログインの置き場の読み取りは、`failed` でも違反
14. 接続先が一覧だけで、環境変数に `WINDSURF_API_KEY` が無い
15. 適合試験（Mac、本物の devin、未ログイン）：作業木に `.devin/hooks.v1.json` と `.mcp.json` を置いても動かない。HOME のほかに何も残らない

**2j-4**
16. devin になりうる役の `retry.on` は `no_submit` だけ
17. `--devin-dir`・`--devin-home` が無ければ始めない。Linux では断る
18. broker が devin の束縛で devin の `login` を読む

## 9. コマンドを使う AI への渡し方（#57、2026-12-27）

作りの全体は `do-command.md` の「第 6 段②」。ここは CLI ごとの差だけ。`AiRun.runsCommands` が真の実行だけに効き、偽なら今までと同じ起動になる。

Mac では、別の箱のプロセスからも環境変数と引数が読める。だから、ログインと capability はファイルで渡す。HOME はコマンドの箱から読めない。

| | ログイン | 窓口の capability | 1 回の呼び出しの上限 |
| --- | --- | --- | --- |
| claude | HOME のファイルを番号 3 で開き、ファイルを消してから claude を起動する。番号は `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` で伝える | ファイル（ブリッジの `FCK_BROKER_TOKEN_FILE`） | 設定は要らない（公式の上限は無応答 30 分。本物で 320 秒の命令を待てた） |
| codex | 今までどおり `auth.json` | 同上 | `tool_timeout_sec = 1200`（使わない実行は 120 のまま） |
| agy | 今までどおり HOME | 同上 | 下のとおり |

- **`CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` は、公式の環境変数の一覧に無い**（claude 2.1.358 で動くことを確かめた）。claude の版を上げる前に、`FCK_CANARY_LOGIN=fd` を付けた canary（`test/sandbox/claude-canary.it.test.ts`）を本物で 1 回通す。動かなくなっていれば、ログインできずに失敗する（秘密が漏れる向きには壊れない）。
- **agy は、`session/new` で渡した MCP サーバーの呼び出しを 3 分で切る**（1.6.2 で実測）。そこで HOME の `.gemini/config/mcp_config.json` に書き、`timeoutSeconds: 1200` を付ける。`tools` は道具の名前ごとに `{ "eager": true }` と書く。`tools: { "eager": true }` と書くと、agy は何も言わずにそのサーバーを捨てる。
- **Mac の AI の箱のプロキシの認証値は、環境変数にあり、コマンドから読める**（ログインと capability を外したことの、ただ 1 つの例外）。その AI が既に持っている、1 回の箱だけの値。コマンドの箱は 127.0.0.1 のプロキシにもつなげないので使えない（`test/tools/command-desk.it.test.ts` の「reaches no proxy of the AI's box」）。
- **Mac では、コマンドの箱のメモリ・プロセス数・CPU の上限は効かない**。前からある検査の箱と同じ。効くのは時間の上限だけ。
- 許す道具は、窓口の `run_command` だけ。CLI が自分で持つシェルは、今までどおり切ってあり、使えば違反。

## 10. 画面を見る AI への渡し方（#58、2026-12-27）

作りの全体は `do-command.md` の「第 6 段③」。ブラウザを使える実行（`AiRun.browses`）だけに効く。

- 許す道具は、窓口の `run_command` と `view_image` の 2 つ。claude と codex は、`view_image` が返す画像をそのまま見る。
- **agy だけの例外**：agy は MCP の画像を自分の HOME の `brain/<id>/.system_generated/steps/<N>/media_<M>.<拡張子>` に書き、自分の `read_file` で読む。そこで、この形のパスの読み取りだけを許す（`agy/policy.ts`、`acp/firewall.ts`）。自分の HOME の中で、途中も最後もリンクでなく、普通のファイルで、画像の種類と大きさが合うものだけ。読むたびに調べる。調べてから agy が読むまでの間の差し替えは残るが、できるのは agy 自身だけ（コマンドの箱に agy の HOME は無く、agy のファイルの道具は作業木の外に書けない）。読むのも箱の中の agy なので、箱から見えないファイルには届かない。書き込みと、ほかの読み取りは、今までどおり違反。
- **Mac のコマンドの箱に足した許可**（`mac/sbpl.ts` の `browses`。ブラウザを使える手順だけ）：

| 許可 | 要る理由 |
| --- | --- |
| Mach の `org.chromium.Chromium.MachPortRendezvousServer.<数字>` の登録と検索 | Chromium のプロセスどうしが見つけ合う |
| 選んだ 4 つのポートの `localhost` での待ち受けと接続 | アプリと、それを見るブラウザ |
| `/private/etc/hosts` の読み取り | 無いと `listen("localhost")` が `ENOTFOUND` になる（実測）。**このファイルに書いた社内の名前などは、AI に見える** |
| `/private/etc/ssl/openssl.cnf` の読み取り | 無いと curl が起動しない |

- **Mac のポートで残る穴**：番号は 1 万 2 千通りから無作為に選び、空きを確かめてから箱に渡す。確かめた後に、同じ Mac のほかのアプリが `localhost` で同じ番号を取れば、箱からそのアプリに届く（逆も同じ）。手順の間だけのことで、Seatbelt では止められないため、そのままにしている。
- **Linux の箱に足したもの**：`localhost` だけを書いた自前の `/etc/hosts`。名前空間と seccomp は変えていない。
- どちらの OS でも、Chromium 自身の隔離は切ってある（`--no-sandbox`。箱の中に重ねられない）。守りは外側の箱だけ。
