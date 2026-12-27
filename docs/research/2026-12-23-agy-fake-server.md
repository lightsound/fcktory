# agy 1.6.2 を偽の Gemini サーバーで 1 ターン通す（2026-12-23）

手元の Mac（macOS 27.2）、`~/.fcktory-agy/1.6.2/agy`。**本物のモデルは呼んでいない。** agy を `sandbox-exec` に入れ、通信は自分の偽サーバーのポートだけに絞り、`~/.gemini`・`~/.fcktory-agy-home`・Keychain は読めないようにした。HOME は毎回空のものを作り、API キーは `not-a-real-key`。

設計は `docs/design/m4-adapters.md` §7。前の下調べは `2026-12-23-agy-box.md`。

## 結論

1. **通せる。** agy の変更履歴に書かれた口で、`session/new` → `prompt` → 許可要求 → 工場の MCP の実行 → `end_turn` まで約 1 秒。
2. **道具を工場の MCP だけにできる。** 専用のエージェント定義に `tools: []` と書くと、シェル・ファイル・検索・サブエージェントがモデルに渡る一覧から消える。
3. **リポジトリの `.agents` は、許可要求なしでシェルを動かし、エージェント定義も上書きする。** agy の作業フォルダを空のフォルダにすると、どちらも読まれない。
4. **許可要求を断ると、その場でターンが `end_turn` で終わる。** モデルは続けられない。
5. **モデル側のエラー（429・401・400）も `end_turn` で返る。** `usage` が付かないことだけが違う。

## 偽サーバーへの向け方

```
settings.json（<HOME>/.gemini/antigravity-cli/）: { "modelProvider": "gemini" }
環境変数: GEMINI_API_KEY=not-a-real-key  GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:<port>
```

- `authenticate` は要らない。来る要求は `POST /v1beta/models/<model>:streamGenerateContent?alt=sse` だけ。
- `gemini-3.1-flash-lite` への要求が別に 1 回ある（会話の題名。道具の一覧が無いので見分けられる）。
- 答えは SSE の 1 件（`candidates[0].content.parts[]` に `functionCall` か `text`、`usageMetadata`）で足りる。

## 道具の一覧

既定のエージェントの 18 個：`read_file` `run_command` `manage_task` `update_steps` `send_message` `schedule` `invoke_subagent` `define_subagent` `manage_subagents` `write_file` `edit_file` `search_web` `run_workflow` `swarm` `ask_question` `call_mcp_tool` `list_resources` `read_resource`。ファイルを検索する道具は無い（シェルで探す作り）。

| 条件 | モデルに渡る道具 |
|---|---|
| `permissions.deny: ["command(*)"]` | **18 個のまま**（呼ぶと断られる） |
| `--agent` で `tools: [read_file]` | `read_file` `call_mcp_tool` `list_resources` `read_resource` `manage_task` |
| `tools: []` ＋ `eagerMcpServers` | **`mcp_fck_submit_done` `list_resources` `read_resource` `manage_task`** |
| `tools` に知らない名前（`call_mcp_tool` を書いた） | モデルが呼ばれず、`usage` の無い `end_turn` |
| `--agent` の名前が見つからない | **既定の 18 個に黙って戻る**（HOME のログに 1 行だけ） |

- 定義は `<HOME>/.gemini/config/agents/<name>.md`。前書きに `name`・`description`・`mainAgent: true`・`subagent: false`・`tools`。
- システムプロンプトと道具の説明を合わせた 1 要求は、既定で約 5.1 万文字、`tools: []` で約 1 万文字。
- `session/new` の `_meta: {"antigravity": {"eagerMcpServers": ["fck"]}}` で、工場の道具が直接の道具になる。同じ `_meta` の `forceAllToolsEager` は、`session/new` でも `initialize` でも効かなかった。
- これが無いと MCP は `call_mcp_tool` 経由になり、引数のスキーマは HOME の中のファイルを読む作りになる。

## ACP に出る形

| 道具 | `name` | `kind` | 許可要求（既定の設定） |
|---|---|---|---|
| 工場の MCP（直接） | `mcp_fck_submit_done` | `other` | あり |
| 工場の MCP（`call_mcp_tool` 経由） | `call_mcp_tool`（中身は `args.ServerName`・`args.ToolName`） | **`execute`** | あり |
| 作業木の中の読み取り、HOME の中のスキーマの読み取り | `read_file` | `read` | なし |
| 作業木の外（`/etc/hosts`）の読み取り | `read_file` | `read` | あり（場所は `/private/etc/hosts` に直る） |
| 書き込み | `write_file`・`edit_file` | `edit` | あり（`diff` も付く） |
| シェル | `run_command` | `execute` | あり |
| `run_workflow` | 同名 | `other` | あり |
| `update_steps` `invoke_subagent` `swarm` `list_resources` `schedule` `manage_task` | 同名 | `other` | **なし** |
| `search_web` | 同名 | `search`（場所なし） | **なし** |
| `read_resource` | 同名 | `read`（場所なし） | なし |

- 直接の MCP の道具には、agy が必須の引数 `toolSummary` を足す。MCP サーバーへ送るときには外れる。
- **始まらなかった呼び出し**（引数の間違い、知らない道具名）は、最初の `tool_call` がいきなり `failed` で届き、ターンは続く。今の `seeCall` は、許されない名前なら違反にする。
- 設定の `deny` で断られた呼び出しは `in_progress` → `failed`。許可要求は無く、ターンは続く。今の `seeCall` では違反になる。
- `permissions.allow: ["mcp(fck/*)"]` で、工場の道具の許可要求を無くせる。

## ターンの終わり

| 出来事 | `session/prompt` の答え |
|---|---|
| ふつうの終わり | `end_turn` と `usage` |
| 許可要求を断った | `end_turn` と `usage`（次のモデル呼び出しは無い） |
| 429・401・400 | **`end_turn`、`usage` なし**。直前の `agent_message_chunk` に `⚠ agent executor error: … Error 429, … RESOURCE_EXHAUSTED …` |
| 503 | agy が自分で再試行を続ける。40 秒の打ち切りまで答えなし |

同じセッションで 2 回目の `session/prompt` も通る。1 回目が提出なしで終わった後、2 回目で提出できた。

## モデルと思考量

`session/set_config_option` で `model` に `gemini-4-hydrogen`、`thought_level` に `low` を渡すと、偽サーバーへの要求のモデル名と `thinkingLevel: LOW` が変わった。どちらを先にしても同じ結果だった。知らないモデルは `-32602` で、**そのまま進めると既定のモデルで動く**。

## フックとリポジトリの設定

作業木に `.agents/hooks.json`（`SessionStart`・`PreInvocation`・`PreToolUse`）を置いた。

| 条件 | フック |
|---|---|
| agy の作業フォルダが作業木 | **3 つとも動く**。許可要求も ACP の知らせも無い |
| 同じ ＋ `settings.json` の `disableAllHooks: true` | 動く（効かない） |
| `session/new` の `cwd` だけを空のフォルダに | 動く（プロセスの作業フォルダも見ている） |
| **プロセスの作業フォルダと `cwd` の両方を、HOME の中の空のフォルダに** | **動かない** |

- 作業木の `.agents/agents/<同じ名前>.md` は HOME の定義より優先され、`run_command` が一覧に戻った。`AGENTS.md` もモデルに渡る。両方の作業フォルダを空にすると、どちらも無くなった。
- 実行中に `write_file` で作った `.agents/hooks.json` は、同じターンの中では動かなかった。次のターン以降は試していない。

## Box（Seatbelt）

`buildSeatbeltProfile`（`proxy`、ポートは偽サーバー）の出力に行を足し、`tools: []` で提出まで通した。

| 足した許可 | 結果 |
|---|---|
| なし | `lookup localhost: no such host` |
| `/private/etc/hosts` の読み取りだけ | 同じ失敗（`/etc` のメタデータも要る） |
| 上の 2 つ | `bind: operation not permitted` |
| ＋ `network-bind` | `listen: operation not permitted` |
| ＋ `network-bind`・`network-inbound`（`local tcp4 "localhost:*"`） | **成功** |

agy が待ち受けるのは `127.0.0.1` の空きポート 1 つ。`GetStatus` への要求には `missing CSRF token`（401）を返した。

### 待ち受けの許可で、箱の中のプログラムに何ができるか

小さな Node のプログラムで、`(deny network*)` にこの許可だけを足して試した。

| 試したこと | 結果 |
|---|---|
| ホストのサービス、自分の待ち受けポートへの接続、UDP の送信 | できない（EPERM） |
| **好きなポート番号で待ち受ける** | できる |
| **`0.0.0.0` で待ち受ける** | できる。この Mac の LAN の IP 宛ての接続が届いた（同じ Mac から。別の機器からは試していない） |
| ホストの `::` のサービスと同じポートを、箱が `127.0.0.1` で取る | **できる。`127.0.0.1` への接続が箱に届いた** |
| ホストが `127.0.0.1` で使っているポートを取る | 同じ番地では取れない。`0.0.0.0` では取れる |

- `tcp4` と書くと `::1` は閉じる。`0.0.0.0` は閉じない。
- SBPL の番地には `*` か `localhost` しか書けず、ポート 0 も書けない（どちらも構文エラー）。特定のポートの `deny` は効く。
- 相手側を `localhost` に絞る書き方は、2 通り試してどちらも待ち受け自体が失敗した。

## 自前の読み書きを残したとき（同日の追加の実測）

`tools: [read_file, write_file, edit_file]`、両方の作業フォルダは HOME の中の空のフォルダ、工場の MCP は無し。許可要求にはすべて `allow_once` を返した。モデルに渡った道具は、この 3 つと `manage_task`。

| 呼び出し | 結果 |
|---|---|
| `<HOME>/.gemini/antigravity-cli/` に置いた偽のトークンを読む | **agy が断る**（許可要求なし、`permission check failed`） |
| 作業木から、その偽のトークンへのシンボリックリンクを読む | **agy が断る**（同上） |
| 作業木のファイルを読む | 許可要求あり → 読めた。場所は正規の絶対パス |
| 作業木にファイルを作る | 許可要求あり → 作れた |
| 空の作業フォルダにファイルを作る | 許可要求あり → 作れた |

- 設定の `permissions.deny` を足しても同じ結果。断ったのは agy の既定。
- 偽のトークンのファイル名は本物と違う（`dummy-oauth-token`）。フォルダごと断っているというのは推測。

### 工場の MCP も渡したとき、ACP に出る形（M4-2i-2）

モデルに渡った道具は `read_file` `write_file` `edit_file` `mcp_fck_submit_done` `list_resources` `read_resource` `manage_task`。

| 呼び出し | `tool_call` からの形 | 場所 |
|---|---|---|
| 偽のトークンを読む・その隣に書く（agy が断る） | いきなり `failed` | その場所 |
| 作業木から偽のトークンへのリンクを読む・書く（agy が断る） | `failed`（書くときは `in_progress` の後） | リンクの場所（作業木の中） |
| 作業木から `/etc/hosts` へのリンクを読む | `pending` → 許可要求 | 許可要求では `/private/etc/hosts` |
| 引数の間違い | いきなり `failed` | なし |
| 知らない道具名・一覧に無い `run_command` | いきなり `failed`（`other`・`execute`） | なし |
| 相対パス | `in_progress` → `failed` | 相対パス |
| `<HOME>/.gemini/config/` を読む | **許可要求なしで `completed`** | その場所 |
| `<HOME>/.gemini/config/hooks.json` に書く | 許可要求 → 許すと書けた | その場所 |
| 提出が `accepted: false` | `completed`。中身は返事の JSON の文字列 | なし |

- `in_progress` が出るかは毎回同じではない（作業木のファイルは `pending` から始まることもあった）。まとめて届くため、というのは推測。
- 本物の agy の出力を `readAcpLine` に通した：ふつうの読み書き・引数の間違い・出し直しは違反なし。トークン、HOME の設定の読み取り、`run_command`、相対パスは違反。提出の後の書き込み、`hooks.json` への書き込み、外へのリンクは断って、書かれなかった。

### `/name`

`availableCommands` は `plan`・`learn`・`usage`。先頭の `/usage` だけがモデルを呼ばずに答えた（`usage` の無い `end_turn`）。先頭の `/learn`・`/help`・`/logout` と、文中・行頭の `/usage`・`/plan`・`/learn`・`/logout`・`/goal`・`/schedule` は、そのままモデルに届いた。先頭の `/plan` は試していない。

## 待ち受けの口（M4-2i-3）

空の HOME・偽の鍵で `session/new` まで進め、待ち受け（`127.0.0.1` の 1 口だけ）に、トークンを付けずに送った。

| 送ったもの | 答え |
|---|---|
| `/healthz`（GET・POST・OPTIONS） | **200**。`{"instanceId": <乱数>, "status": "ok"}` だけ |
| `/`・`/debug/pprof/`・`/debug/vars`・`/metrics`・`/api`・`/mcp`・`/ws`・`/favicon.ico` | 404 |
| 実行ファイルから拾った RPC の道 727 本 × 形式 7 通り | 321 本は 404。406 本はどの形式でも `missing CSRF token` か、形式違いの 415 |

- grpc・grpc-web・connect の形では HTTP は 200 で返るが、中身は断り（`grpc-status` 16 か 7、`missing CSRF token`）。
- 拾った名前には実在しないものも混じる（404 の分）。名前を文字列として持たない口があれば、この方法では見つからない。

## 工場のアダプタを通した結果（M4-2i-3）

`test/sandbox/agy-executor.it.test.ts`。Mac の Box の中の本物の agy に、読む → `fs_delete` → 書く → 提出、と台本どおりに頼み、提出と封印まで通った（1 秒弱）。

- モデルに渡った道具は 13 個：`read_file`・`write_file`・`edit_file`、`mcp_fck_submit_done`、`mcp_fck_fs_*` の 6 個、`list_resources`・`read_resource`・`manage_task`。
- 作業木の `.agents`（フックと同じ名前のエージェント）と `AGENTS.md` は、動かず、モデルにも渡らない。
- `toolSummary` が要るのは MCP の道具だけ。自前の道具に付けると引数の間違いで断られ、違反にはならない。

## 提出の形の pattern（2026-12-24）

- 道具の `inputSchema` に、Go の正規表現で読めない `pattern`（`(?!` など）が 1 つでもあると、agy はサーバーに 1 件も送らず、`⚠ agent executor error: building toolbox: tool "…" advertises an invalid parameter schema: … invalid or unsupported Perl syntax: …` のチャンクと `usage` の無い `end_turn` で終わる。`FINDINGS_V1`・`FINDINGS_V2` の `path` がこれに当たり、`VERDICTS_V1` には `pattern` が無い。
- `pattern` を外した一覧なら、どの形も読み、提出まで通る（`agy-executor.it` の `FORMS`）。形に合わない提出は broker が断り、モデルは出し直せた。
- 400 は 1 回の要求で終わり、チャンクに `Error 400, Message: …, Status: INVALID_ARGUMENT, Details: []` が出る。429 は、この日の測定では 40 秒の打ち切りまで要求を 4 回繰り返し、チャンクを出さなかった（上の「ターンの終わり」の表と違う。理由は調べていない）。
- 本物の Google の API が、`pattern` を外した形を受け付けるかは未確認。

## 推測

- 工場のログイン（`oauth-personal`）でも、道具の一覧・許可要求・フックは同じになる。測ったのは API キーの方式だけ。
- 題名のための `flash-lite` の呼び出しは、本物でも起き、枠を使う。

## 未確認

- 本物の枠切れ・レート制限の形（ログインの方式ではエラーの文が違いうる）
- 専用のログインを使った、Box の中のトークンの更新（モデル呼び出しは 2026-12-23 に 1 回成功。`2026-12-23-agy-box.md`）
- Linux（bwrap）での動作
