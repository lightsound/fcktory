# fcktory 追加 6 論点 独立検証レポート（Claude Mythos 5.2 / 2026-12-18）

- 対象ブリーフ：`round5_six_questions_brief.md`
- 参照したのは `docs/tech-stack.md` / `docs/technical-decisions.md` / `docs/architecture-blueprint.md` の 3 本のみ（`docs/research/` は未閲覧）。
- 既存リポジトリ・VM・CLI ログイン状態には一切触れていない。実測は `/tmp/fck-q6-mythos` で行い、終了時に削除済み。
- 実測環境：Apple Silicon / macOS 27.2.1、Node `v26.15.1`（`~/.vite-plus/js_runtime/node/26.15.1`）、Bun `1.4.6`（一部ディレクトリでは vp の shim が `1.4.5` を解決）、`vp v1.8.0`（ローカル `vite-plus 1.11.0` / Vitest `5.1.2`）、`effect@4.2.1`。
- **実測できなかったもの**：Linux 上の挙動すべて（東京 VM への SSH 禁止、この Mac に OrbStack / Lima / `container` / Docker が未導入のため）。質問 4 の Linux 側の数値と systemd の版依存は一次ドキュメントと記憶に基づく机上評価で、その旨を各所に明記した。

---

## 0. 結論サマリ

| # | 質問 | 結論 |
|---|---|---|
| 1 | 規約 | 現方式（無改造の公式 CLI を本人が本人のタスクに使う）は 4 社とも許容範囲。明示度は Google ＞ Anthropic ≒ OpenAI ＞ Cognition。踏んではいけない線は「他人に使わせる」「複数アカウントで枠回避」「トークン抜き出し・バイナリ改造」「CLI を素の推論バックエンド化」。 |
| 2 | Mac 単独 | 設計上は可能だが、v4 文書には Mac ドライバの仕様が無く M0b は東京 VM 前提。Seatbelt 隔離は macOS 27 で実動を確認。ドライバは 2 種（Linux bwrap / Mac Seatbelt）で足り、「Mac 内 Linux VM」は第 3 のドライバではなく配置形態にするのが単純。 |
| 3 | Bun vs Node | **Node.js 26 へ完全統一を推奨**。`@effect/sql-sqlite-node@4.2.1` は `node:sqlite` 直結の公式ドライバで、I/O 層まで `vp test` と mutator（Vitest ランナー）が通った。Bun の優位（起動・配信速度）は fcktory の負荷では効かない。 |
| 4 | 隔離・FS | `bwrap` は維持。cgroup は自前操作でなく systemd 委譲に、XFS は不要（ext4 + git checkout + ro-bind + 必要時 overlay）、AppArmor は「防御層」ではなく userns 許可の設定 1 枚、と位置づけを修正。外向き通信の許可リストは実装手段が未定義なので明記が必要。 |
| 5 | 配信技術 | **SSE（下り）＋通常 HTTP POST（上り）**。`effect/http-api` の `HttpApiSchema.StreamSse` で型付き契約・OpenAPI・型付きクライアントが 1 定義から出る。UI は Effect 無しの `EventSource` / `curl` でも繋がる（実測）。`effect/rpc` は内部リンク用。 |
| 6 | 追加機能 | ①クォータ台帳つき配役スケジューラ ②決定論リスク階層による Gate 省略 ③失敗 Run の回帰ケース化と再生 ④flaky 検査の検疫 ⑤コミットへの証跡刻印と CI 側照合。 |

---

## 1. 質問 1：規約（ToS）の安全性

法的助言ではなく、2026-12-18 に取得した一次文書の読解である。

### 1-1. 以前問題になった方式との違い

| 観点 | サードパーティ製ハーネス方式（問題になった側） | fcktory 方式 |
|---|---|---|
| 認証 | OAuth トークンを抜き出し、自前クライアントから API を呼ぶ | 公式 CLI が自分でログイン・更新する。fcktory はトークンを読まない |
| 実行体 | ベンダー外のエージェントループ | ベンダー公式バイナリを無改造でサブプロセス起動 |
| 利用者 | ツール利用者一般 | 契約者本人のみ |
| 接続口 | 非公開エンドポイントの模倣 | 各社が文書化した口（`claude -p`、`codex exec`、`agy` のヘッドレス / ACP、`devin acp` / `devin -p`） |

### 1-2. 各社の一次情報

**Google Antigravity（最も明示的）** — [Antigravity Additional Terms](https://antigravity.google/terms)
- 禁止：「(a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users.」
- 明示許可：「running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (…MCP servers, skills, rules, hooks, plugins…)—is permitted.」
- 違反時は Antigravity アクセスの停止（異議申立て経路あり、Google アカウント全体には影響しないと明記）。
- fcktory の `agy --no-server acp` はこの許可文そのもの。注意点は (b)：`agy` からツールを全部剥がして「1 回推論して JSON を返すだけの部品」にし、ループを fcktory 側で回す使い方は「raw model proxy」に寄る。`agy` 自身のエージェントループ（読む・編集する・MCP を呼ぶ）を残す現設計は範囲内と読める。

**Anthropic** — [Claude Code Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)、[Consumer Terms](https://www.anthropic.com/legal/consumer-terms)（Effective Oct 8, 2025）、[headless](https://code.claude.com/docs/en/headless)、[authentication](https://code.claude.com/docs/en/authentication)
- 「OAuth authentication is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications.」
- 「Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription」
- 「Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users.」→ 他人に使わせた瞬間に該当。
- Consumer Terms：「Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the Services through automated or non-human means…」が禁止事項。`claude -p` は公式文書の機能で、さらに `claude setup-token` が「For CI pipelines, scripts, or other environments where interactive browser login isn't available」向けに 1 年有効のサブスク用トークン（`CLAUDE_CODE_OAUTH_TOKEN`）を出すと明記されている。これが「explicitly permit」に当たる。
- アカウント共有禁止：「You may not share your Account login information… You also may not make your Account available to anyone else.」
- 注意すべき文言：「Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK.」「Anthropic reserves the right to take measures to enforce these restrictions and may do so without prior notice.」— 量と使い方について裁量の余地が最も大きい。
- **将来の破壊的変更**：headless 文書に「`--bare` is the recommended mode for scripted and SDK calls that don't need hooks, and will become the default for `-p` in a future release」、かつ「bare mode doesn't use your subscription login」「Bare mode does not read `CLAUDE_CODE_OAUTH_TOKEN`」とある。既定が切り替わると、サブスクで `claude -p` を回す fcktory のプロファイル（インライン hook にも依存）は明示的な打ち消しが必要になる。手元の `claude 2.1.352 --help` には `--bare` だけがあり、打ち消しフラグは見当たらない。`factory doctor --canary` の検査項目に「非 bare で起動していること・認証種別がサブスクであること」を入れておくべき。

**OpenAI** — [Codex auth](https://developers.openai.com/codex/auth)、[non-interactive](https://developers.openai.com/codex/noninteractive)、[CI/CD auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth)、[Terms of Use](https://openai.com/policies/row-terms-of-use/)（Effective January 1, 2026）
- 「`codex exec` reuses saved CLI authentication by default.」
- 推奨の既定は API キー：「Use API key authentication for programmatic Codex CLI workflows, such as CI/CD jobs.」
- ただしサブスク認証での自動実行も「advanced」として公式に手順化：「users who need ChatGPT/Codex rate limits instead of API key usage」。条件は「Use one `auth.json` per runner or per serialized workflow stream」「Do not share the same file across concurrent jobs or multiple machines」「Do not use this workflow for public or open-source repositories」。
- Terms of Use の禁止：「You may not share your account credentials or make your account available to anyone else」「Automatically or programmatically extract data or Output」「circumvent any rate limits or restrictions」。
- fcktory への含意：`auth.json` を Mac と VM の間でコピーしない（各マシンで `codex login --device-auth`）。永続 `CODEX_HOME` を 1 ホスト 1 個に保つ現設計は条件に合う。

**Cognition（Devin、明示度は最も低い）** — [Terms of Service](https://cognition.ai/terms-of-service)（Last updated: November 16, 2026）、[AUP](https://cognition.ai/aup)、[CLI Commands](https://docs.devin.ai/cli/reference/commands)
- 利用権：「for your internal business purposes only, solely for use by you and your Authorized Users」。
- 制限：リバースエンジニアリング禁止、「use the Services to create or develop any competing products or services」禁止、Authorized Users 以外への提供禁止。
- AUP：「users must not provide other users with access to their account or their account credentials」「Users must adhere to any usage limits specified in their subscription」「crawling, scraping or harvesting data from our services」禁止。
- `devin acp` は公式サブコマンドだが、説明は「intended to be invoked by an ACP-aware editor or IDE (such as Windsurf or Zed) as a subprocess」。自作オーケストレータからの駆動を名指しで許可する文も禁止する文も無い。一方 `--print`（`-p`）は「non-interactive mode」「scripts and CI」と明記。
- 評価：禁止条項には当たらないが、Google のような明示許可は無い。`devin -p` を代替プロファイルとして持っておくと、ACP 側の解釈が厳しくなったときに逃げられる。

### 1-3. 公式 CLI を使っていても踏んではいけない線

1. **他人に使わせない**。タスク投入を 持ち主以外に開く、友人に工場を貸す、ホストして提供する、はいずれも 4 社で違反。閲覧だけの画面共有は AI 利用ではないが、投入口は本人認証で閉じる。ここを越えるなら API キー（または各利用者自身のログイン）が必須。
2. **枠回避目的の複数アカウント運用をしない**。OpenAI は「circumvent any rate limits」、Google は「pooling」、Anthropic は「ordinary, individual usage」で読める。`technical-decisions.md` の「1 ベンダー・1 アカウントの永続 HOME」という表現は複数アカウントを想起させるので、設定スキーマで「ベンダーごとに 1 アカウント」を型として固定するのがよい。
3. **トークンに触らない・バイナリを改造しない**。fcktory のコードは `.credentials.json` / `auth.json` の中身を読まない（HOME を見せるだけ）。公式に配られる `CLAUDE_CODE_OAUTH_TOKEN` の環境変数注入は範囲内。
4. **CLI を素の推論バックエンドにしない**（Google (b)）。エージェントループは CLI 側に残す。
5. **競合製品の開発に使わない**（Anthropic・Cognition・OpenAI に類似条項）。個人用の工場を自分で使う限り該当しないと読めるが、fcktory を製品・サービスとして外に出す段階ではグレーになる。そのときは規約の再確認が必要。
6. **量の裁量リスク（グレー）**。枠リセット待ち→自動再開は Claude Code 自身が公式機能として持つ（[errors](https://code.claude.com/docs/en/errors#youve-hit-your-session-limit) の auto-continue）ので挙動としては正当。ただし 24 時間 365 日枠を使い切り続ける運転は「ordinary, individual usage」から外れると判断され得る。本人が投入した実タスクだけを回し、同時実行数に上限を置き、枠を埋めるためのダミー仕事を作らない、が安全側。

### 1-4. 規約外だが知っておくべき点
- Antigravity の個人向けは、Interactions が既定で製品改善に使われ人のレビュー対象になり得る。非公開リポジトリを流す前に設定を確認する。第三者モデル（Anthropic 系）は telemetry 有効が必須と規約に明記。

---

## 2. 質問 2：東京 VM 無しでの Mac 単独稼働

### 2-1. 現状の正直な評価
- リポジトリは文書のみで実装は無い。v4 文書の Mac への言及は「開発時は Mac」「Mac 開発モード時のみ `exclusiveResources`」「APFS `clonefile`」程度で、**Mac 用サンドボックスドライバの仕様は書かれていない**。M0b ゲートは「東京 Linux VM 上での 2 UID + `bwrap`」を条件にしている。
- したがって「今の設計のまま東京 VM が消えても M2 以降が通る」とは言えない。ただし以下のとおり、足すべきものは小さい。

### 2-2. OS に依存せずそのまま動く部分
エンジン（GraphIR・Decider）、SQLite 正本、MCP ブローカー、HTTP/SSE、bare Git の Pin Ref、`ship`、4 CLI。この Mac には文書が固定した版がそのまま入っている（`claude 2.1.352` / `codex 0.171.0` / `agy 1.6.0` / `devin 3000.17.20`）。

### 2-3. モード A（Mac ネイティブ）の実測

`sandbox-exec`（Seatbelt）を macOS 27.2.1 で実測した。プロファイルは `deny default` に、作業木の読み書き許可、作業木内の `process-exec` 拒否、`localhost:<port>` のみ通信許可を足したもの。

| 検査 | 結果 |
|---|---|
| 作業木内で Node を実行 | 成功 |
| 他ベンダー HOME を模したファイルの読取 | `Operation not permitted` |
| 実際の `~/.claude` の一覧 | `Operation not permitted` |
| 作業木外への書込 | 拒否（ファイル未作成を確認） |
| 作業木内への書込 | 成功 |
| 作業木に置いたスクリプトの直接実行 | 拒否（`execvp() … Operation not permitted`） |
| `sh <作業木のスクリプト>`（インタプリタ経由） | **実行される** |
| 許可外ホストへの通信 | 失敗（HTTP コード 000） |
| 起動オーバーヘッド | 1 回あたり約 50ms（10 回で 0.55 秒） |

インタプリタ経由の実行が通るのは Linux の `noexec` も同じ性質で、`noexec` は境界ではなく補強にとどまる（主境界は「AI Box にシェルツールを持たせない」側）。

Linux との差と対処：

| Linux で使うもの | Mac ネイティブでの代替 | 残る弱点 |
|---|---|---|
| マウント名前空間で他 HOME を消す | Seatbelt の読取拒否（実測済） | パスは実パス。固定論理パスは使えない |
| PID 名前空間 | Seatbelt で他プロセスへの signal / 情報取得を拒否 | 存在自体は見える |
| `cgroup.kill` | プロセスグループ kill ＋ 環境変数マーカーによる掃討 | `setsid` で抜けた孫は pgid kill を生き延びる（Node・Bun 両方で実測）。メモリ・CPU 上限は掛けられない |
| `--unshare-net` の独立 loopback | `exclusiveResources` で直列化（設計済） | 固定ポート E2E は並列不可 |
| 外向き許可リスト | Seatbelt は localhost の代理ポートだけ許可し、ドメイン判定は代理プロキシで行う | `@anthropic-ai/sandbox-runtime`（npm `0.0.83`、公式文書上 beta research preview）がこの構成をそのまま提供 |
| `--ro-bind node_modules` | ベース `node_modules` への symlink ＋ Seatbelt で書込拒否 | `.cache` は環境変数で逃がす |
| 2 UID 分離 | 単一ユーザー＋Seatbelt で制御プレーンのディレクトリを拒否 | UID 境界は無い |

認証：
- `claude` は macOS では Keychain に保存し、エントリは `CLAUDE_CONFIG_DIR` ごとに分かれる（[authentication](https://code.claude.com/docs/en/authentication)）。この Mac でも `~/.claude` に `.credentials.json` は無く、`~/.codex/auth.json` は存在した（ファイル名のみ確認、中身は未読）。
- Seatbelt 内から Keychain を引くには securityd への mach 通信を許可する必要がある。`claude setup-token` の 1 年トークンを実行ごとに環境変数で渡せば Keychain を通らずに済む。
- 「単一 Keychain 制約」は、質問 1 の「ベンダーごとに 1 アカウント」と同じ形なので、個人利用では制約にならない。

**耐久性の落とし穴（実測）**：macOS では `PRAGMA synchronous=FULL` だけではディスクへの実フラッシュにならない。`PRAGMA fullfsync` の既定は 0 で、1 コミット 72〜90µs（Node・Bun とも）。`fullfsync=ON` にすると Node 同梱 SQLite で 1 コミット 2.4〜3.0ms になった。「常時 `synchronous=FULL` 固定」という v4 の規約は、darwin では `fullfsync=ON` を足さないと電断耐久の意味を満たさない。fcktory のイベント頻度なら 3ms は問題にならない。

作業木の複製（APFS、3,000 ファイル・15MB の合成リポジトリで実測）：

| 方法 | 時間 |
|---|---|
| `git worktree add` | 321ms |
| 一時 index で `read-tree` + `checkout-index` | 323ms |
| `git archive \| tar -x` | 450ms |
| `cp -cR`（APFS clonefile） | 422ms |
| `cp -R`（通常コピー） | 845ms |
| 1 ファイル編集後の `add -A` + `write-tree` | 183ms |
| `node_modules`（13,511 ファイル・324MB）clonefile | 2,478ms |
| 同 通常コピー | 6,884ms |

小さなソース木では clonefile は git checkout より速くならない（ファイル数ぶんのメタデータ操作が支配的）。`node_modules` は clonefile でも秒単位なので、複製ではなく共有（Linux は ro-bind、Mac は symlink）が正解。

判定：モード A は個人の試行と日常開発には十分。隔離は Linux より弱い（上限なし、孫プロセス回収が完全でない、UID 境界なし）ので、信頼できないリポジトリのテストを秘密と同居させて走らせる用途には向かない。

### 2-4. モード B（Mac 内の軽量 Linux VM）— 机上評価

- この Mac には OrbStack / Lima / Apple `container` / Docker のいずれも入っていないため実測していない。
- Apple [`container`](https://github.com/apple/container) は `1.8.0`（2026-12-15）、Apple silicon かつ macOS 26 以降が条件で、この Mac（27.2.1）は対象。ただしコンテナ単位の軽量 VM なので、その中で `bwrap` を入れ子にするには権限設定の検証が要る。
- Lima か OrbStack の「マシン」（systemd の動く通常の Ubuntu VM）なら実カーネルなので、`bwrap`・cgroup v2・AppArmor は東京 VM と同じ手順で動く見込み。東京 VM と同じ Ubuntu リリースを選べば `LinuxBwrapDriver` は無改造。
- 差分は CPU アーキテクチャ（arm64）。`toolchainDigest` / `depsDigest` に arch が入っているので `proof_cache` は自然に分かれる。4 CLI の linux-arm64 版は、Antigravity が公式サイトで「Linux (x64 and ARM64)」と明記、他は未確認。
- ログイン：4 CLI ともブラウザ無しの公式手順がある（`claude setup-token` / `/login`、`codex login --device-auth`、`agy login --no-browser`、`devin auth login --force-manual-token-flow`。いずれも手元の `--help` と公式文書で確認）。VM の中で 持ち主が各 1 回ログインすればよく、Mac から認証ファイルをコピーしてはいけない（OpenAI が明示的に禁止、更新トークンの競合も起きる）。
- 作業木と DB は VM 内の ext4 に置く。Mac 側ディレクトリの共有マウントに置くと遅く、overlay も使えない。

### 2-5. `SandboxDriver` の切り方

```ts
interface SandboxDriver {
  readonly id: "linux-bwrap" | "mac-seatbelt";
  readonly capabilities: {
    readonly mountNs: boolean; readonly pidNs: boolean; readonly netNs: boolean;
    readonly killAll: "cgroup" | "pgid+sweep";
    readonly limits: boolean;                       // memory / cpu / tasks
    readonly egress: "proxy-allowlist" | "none";
    readonly roDeps: "bind" | "symlink";
    readonly uidSeparation: boolean;
  };
  spawn(spec: BoxSpec): Effect.Effect<BoxHandle, SandboxError, Scope.Scope>;
}
// BoxSpec: { kind: "ai" | "tool", workTree, depsRef, vendorHome?, env, argv,
//            network: "none" | { allowHosts }, limits, noexecPaths }
// BoxHandle: { stdin, stdout, stderr, exit, kill(grace), drained }
```

- **ドライバは 2 種で足りる**。ブリーフの `MacLinuxVmDriver` を「Mac から VM へ 1 実行ずつ中継する第 3 のドライバ」にすると、制御プレーンと実行が 2 ホストに割れて「1 Run = 1 ホスト完結」（引き算③）を破る。VM の中で Linux 版 fcktory を丸ごと動かし、Mac はポート転送でブラウザから見るだけにすれば、それは `LinuxBwrapDriver` の配置形態にすぎない。
- `factory doctor` が能力表を出し、パイプライン側が `requireCapabilities: ["killAll:cgroup", "netNs"]` のように要求を宣言する。能力不足なら実行前に止まる。
- 両ドライバに同じ適合テスト（他 HOME 読取拒否・作業木外書込拒否・作業木内 exec 拒否・通信遮断・全子孫回収）を掛ける。上の Seatbelt 実測はそのまま Mac 側の適合テストの原型になる。
- 状態（SQLite と bare Git）はホスト非依存なので、東京 VM から Mac への引っ越しはディレクトリのコピーで済む。CLI セッションは引き継げないが、`sessionResumable=false` で Fresh 再開する既存規約がそのまま使える。
- M0b の条件を「東京 VM」から「いずれかのドライバで適合テスト通過」に書き換えれば、東京 VM 無しでも M2 に進める。

---

## 3. 質問 3：Bun vs Node.js のゼロベース再評価

### 3-1. 実測結果

**(1) SQLite**（同一スクリプトを両ランタイムで実行）

| 項目 | Node `v26.15.1`（`node:sqlite`） | Bun `1.4.6`（`bun:sqlite`） |
|---|---|---|
| SQLite 版 | `3.54.1`（同梱） | `3.54.0`（**macOS ではシステム SQLite**） |
| 実験的機能の警告 | 出ない | — |
| WAL + `synchronous=FULL` | 動作 | 動作 |
| 読取専用の別接続 | 書込は `attempt to write a readonly database` で拒否 | 同じ |
| 書込 TX 中の読取 | ブロックされず、コミット前の状態を返す | 同じ |
| TX 内での `synchronous` 変更 | `Safety level may not be changed inside a transaction` | 同じ |
| 1 行コミット（FULL、2,000 回） | 71〜85µs/回 | 72〜91µs/回 |
| 同（`fullfsync=ON`、300 回） | 2.4〜3.0ms/回 | 0.46〜0.60ms/回 |
| 200 行ページ読取 ×2,000（40 万行） | 183〜209ms | 64〜67ms |
| WAL 時の既定 `synchronous`（明示指定なし） | **2（FULL）** | **1（NORMAL）** |

- Bun は macOS で Apple のシステム SQLite を使っていた（`sqlite_source_id()` の末尾が `…aapl` で `/usr/bin/sqlite3` と一致、コンパイルオプションは `DEFAULT_WAL_SYNCHRONOUS=1`・`DQS=3`）。Linux の Bun は自前同梱なので、**Bun では Mac と Linux で SQLite のビルドが変わる**。Node は同じ `3.54.1`（`DEFAULT_WAL_SYNCHRONOUS=2`）をどの OS でも使う。
- `fullfsync=ON` 時に Bun が 5 倍速いのは、Apple 版ビルドのフラッシュ方式の違いによると推測している（未確認）。同じ設定でも耐久の強さが同じとは限らない、という意味で Mac/Linux 差の実例。
- 行の取り出しは Bun が約 3 倍速い。fcktory の読取は 200 行ページを人間の速度で引くだけなので効かない。

**(2) Effect SQL ドライバ**
- `@effect/sql-sqlite-node@4.2.1` は **`node:sqlite` を直接使う公式ドライバ**だった（ソース冒頭に「Connects Effect SQL to SQLite on Node.js using `node:sqlite`」、`dependencies` は空、peer は `effect` のみ、ネイティブアドオン無し）。ブリーフが想定した「薄いラッパーを何十行書くか」は **0 行**。
- `Semaphore(1)` による直列化は Bun 版と同じなので、Write / Read 接続の分離は引き続き必要。`SqliteClient.make({ filename })` と `SqliteClient.make({ filename, readonly: true })` を別 Service に載せる形で動作確認した。

**(3) テスト統一**
- `vp test`（Vitest `5.1.2`、Node 上）で、`node:sqlite` の直接利用と `@effect/sql-sqlite-node` + `@effect/vitest` による Write(FULL, WAL) / Read(readonly) 分離テストが 2 件とも通過。
- 初回は「Vitest failed to find the current suite」で失敗した。`@effect/vitest` 経由で Vitest が二重にロードされる既知の罠で、`pnpm-workspace.yaml` の `overrides` で `vite` を `npm:@voidzero-dev/vite-plus-core@8.4.4000` に向けると 1 本になり解消した。
- `@mizchi/mutator@0.5.9` を `--runner vitest` で `node:sqlite` の I/O モジュールに掛けたところ、26 ミュータントを 1.1 秒で実行（Killed 20 / Survived 6）。
- 生存した中に `PRAGMA synchronous=FULL` の削除があった。Node 同梱 SQLite は WAL 時の既定が既に FULL なので、これは等価ミュータントになる（Bun では既定が NORMAL なので検出される）。明示的な PRAGMA は残したうえで `mutator accept` に記録するのが妥当。
- 結論：**I/O 層を含む全コードが `vp test` + mutator（安定版の Vitest ランナー）に載る**。「純粋コア 8 割は Node、I/O 2 割は Bun」という二刀流は不要になる。

**(4) サブプロセス**
- `@effect/platform-bun@4.2.1` の `BunChildProcessSpawner` は `@effect/platform-node-shared/NodeChildProcessSpawner` の再エクスポートだった。**Effect 経由なら Bun 上でも `Bun.spawn` は使われず `node:child_process` 互換層を通る**。Bun のプロセス API の利点は Effect 採用の時点で消えている。
- `effect/process` の `ChildProcess` は非 Windows で `detached` が既定で有効（新しいプロセスグループ）、Scope を閉じると `kill(-pid)` でグループごと回収する。孫 2 つを持つ子で、Scope クローズ後の生存 0 を両ランタイムで確認。最初の 1 行が届くまで Node 10.2ms / Bun 14.0ms。
- `setsid` で新セッションに逃げた孫は pgid への SIGKILL を生き延びる（両ランタイム同じ）。完全回収には cgroup が要る、という設計の前提はランタイムと無関係。

**(5) HTTP / SSE**（同一ソースを両ランタイムで起動）

| 項目 | Node 26 | Bun |
|---|---|---|
| `HttpApiSchema.StreamSse`・NDJSON RPC・WebSocket RPC | すべて動作 | すべて動作 |
| クライアント切断時のストリーム解放 | finalizer 実行を確認 | 同じ |
| SSE 30,000 件の配信 | 1.45〜1.68 秒（約 2 万件/秒） | 0.35〜0.37 秒（約 8 万件/秒） |
| サーバー RSS | 175MB | 135MB |
| `effect` + `Schema` を読む最小スクリプトの起動 | 221ms（`NODE_COMPILE_CACHE` で 170ms） | 76〜111ms |

配信速度と起動は Bun が明確に速い。ただし fcktory の耐久イベントは毎秒数件〜数十件で、常駐サーバーなので起動時間も効かない。

**(6) TypeScript 直接実行**
- Node 26 は型の除去のみ（`process.features.typescript === "strip"`）。`enum` は `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` で失敗する。`tsconfig` に `erasableSyntaxOnly: true` を入れ、相対 import に `.ts` 拡張子を書く必要がある。今回の Effect コード（`Context.Service` クラス、`HttpApi`、`Rpc`）は無修正で動いた。

**(7) 運用上の観測**
- `bun` コマンドは vp の shim 経由で、ディレクトリによって `1.4.5` と `1.4.6` に分かれて解決された。`node` も既定は `26.13.1` で、`26.15.1` は別途入っている状態。ランタイムを 2 つ持つと版の固定対象も 2 倍になる。

### 3-2. 比較

| 観点 | Node 26 完全統一 | Bun 維持（二刀流） |
|---|---|---|
| ランタイム数 | 1 | 2（devtools・Vitest・oracle-gaps のため Node は消せない） |
| テストランナー | `vp test` のみ | `vp test` + `bun test` |
| mutator | 全層 Vitest ランナー（安定版） | I/O 層は `--runner bun`（ヘルプ上 experimental） |
| `@tanstack/oracles` | 全層に適用可 | I/O 層は対象外（`tech-stack.md` の記述による） |
| SQLite ビルド | 全 OS 同一 | Mac と Linux で別物 |
| Effect の platform / sql パッケージ | `-node` 系のみ | `-bun` 系（プロセス起動は内部で node 互換層） |
| 起動・配信性能 | 遅い側だが十分 | 2〜4 倍速い（効かない） |
| 本番依存数 | 5（`effect` / `@effect/platform-node` / `@effect/sql-sqlite-node` / `effect-machine` / ACP SDK） | 5 |

### 3-3. 判定
- **Node.js 26 完全統一を推奨する。** Bun を選ぶ決定的理由は見つからなかった。Bun が勝つ項目（起動、配信スループット、行の取り出し）はどれも fcktory の負荷では意味を持たず、Node に寄せると消えるもの（2 つ目のランタイム、2 つ目のテストランナー、experimental な mutator ランナー、Mac/Linux の SQLite 差、版固定の二重管理）は日々の保守に直接効く。
- AoT コンパイルは既に不採用と決まっているので、Bun 固有機能への依存は残っていない。
- 移行コストは文書の書き換えのみ（実装が無い）。`bun:*` の import 禁止 Lint も不要になる。
- パッケージマネージャはランタイムと独立に選べる。vp が既定で管理している pnpm（手元は `12.30.1`）を `vp install` 経由で使うのが最も素直。依存キャッシュのキーは `bunVersion` を `nodeVersion + pnpmVersion` に置き換える。pnpm はライフサイクルスクリプトを既定で止める（実測でも承認待ちの案内が出た）ので `--ignore-scripts` 相当は既定で満たされる。
- Deno は未導入で実測していない。`@effect/platform-deno` の公式パッケージは今回のインストールで確認した範囲に無く、採る理由が無い。
- 保険：Effect の platform 抽象のおかげで、後で Bun に戻す場合も差し替えは Layer の import 2 箇所で済む。両対応を維持する必要は無い。

---

## 4. 質問 4：隔離・FS の構成はこれがベストか

Linux 上の実測は無い。以下は一次ドキュメントと既知の性質に基づく評価である。

### 4-1. 前提にした脅威モデルと要件
相手は「自分の AI エージェントの誤動作・プロンプト注入」と「自分のリポジトリのテストコード・依存パッケージ」。敵対的な他テナントはいない。要件は、R1 他ベンダー HOME を見せない、R2 作業木の実行抑止、R3 外向き通信の許可リスト、R4 子孫プロセスの完全回収、R5 資源上限、R6 低い起動遅延と stdio の受け渡し、R7 VM 構築の手間が小さいこと。

### 4-2. プロセス隔離の比較

| 方式 | R1 | R3 | R4/R5 | 手間・難点 | 判定 |
|---|---|---|---|---|---|
| `bwrap` + cgroup 自前操作（現案） | ◎ | 単体では全遮断か全開のみ | cgroup の委譲を自前で用意する必要 | Ubuntu 24.04 以降は非特権 userns が AppArmor で制限される | 骨格は妥当、2 点修正 |
| `bwrap` + systemd が委譲した cgroup | ◎ | 同上 | ◎ | ユニット 1 枚 | **推奨** |
| `systemd-run` 一時サービスのみ | ○ | IP 単位（`IPAddressAllow`） | ◎ | 実行ごとに root 相当の権限が要る。PID 名前空間は新しめの systemd が必要 | 26.04 移行時に再評価 |
| nsjail | ◎ | 全遮断か全開 | 委譲は別途必要 | Ubuntu 標準パッケージでない | 利点なし |
| Landlock + seccomp | ○（アクセス拒否のみ） | ポート単位のみ | × | 名前空間を持たない | 追加層としてのみ |
| Rootless Podman / Docker | ◎ | ○ | ◎ | イメージ保守と起動遅延 | 不採用のまま |
| gVisor | ◎ | ○ | ◎ | ファイル I/O の多い Node 系で遅い | 過剰 |
| Firecracker 等 microVM | ◎ | ◎ | ◎ | KVM（GCP では入れ子仮想化）とイメージ管理 | 過剰。遠隔 `ToolRunner` の口で足りる |

要点：

1. **cgroup は systemd から委譲を受ける。** `fck-worker` が cgroupfs に書くには委譲された部分木が必要で、v4 文書はその入手方法を書いていない。ワーカーを systemd サービスとして `Delegate=yes` 付きで動かせば、その配下に実行ごとの子 cgroup を `mkdir` で作り、`memory.max` / `pids.max` の設定と `cgroup.kill` / `cgroup.events` の利用ができる。実行ごとの D-Bus 往復も polkit 設定も不要。コードを書きたくなければ `systemd-run --user --scope -p MemoryMax=… -- bwrap …` でも同じ効果になる。
2. **`systemd-run` 単独案の長所と短所。** 名前空間を PID 1 が root で組むので非特権 userns が不要になり、AppArmor の制限と無関係になる。`RuntimeMaxSec`（PID 1 による強制タイムアウト）、資源使用量の取得、`NoExecPaths` / `ExecPaths` も付いてくる。一方、実行ごとに一時ユニットを作る権限（polkit 規則か固定ラッパーへの sudoers）が要り、PID 名前空間の設定（`PrivatePIDs`）は 257 以降と記憶しているため 24.04（255 系）では使えない可能性が高い（版は未検証）。空のルートを精密に組む用途も `bwrap` のほうが素直。さらに Anthropic の sandbox-runtime が Linux で使うのは `bwrap` で（[公式文書](https://code.claude.com/docs/en/sandbox-environments)）、同じ部品に揃えておくと知見を流用できる。VM を 26.04 に上げる時点で `LinuxSystemdDriver` を試す価値はある。
3. **AppArmor の位置づけを直す。** v4 文書は構成要素として AppArmor を並べているが、防御層としての役割は定義されていない。実態は「Ubuntu 23.10 で導入され 24.04 で既定有効になった非特権 userns 制限（`kernel.apparmor_restrict_unprivileged_userns`）のもとで `bwrap` を動かすために、プロファイルを 1 枚足す」という設定作業である（[Ubuntu Discourse](https://discourse.ubuntu.com/t/understanding-apparmor-user-namespace-restriction/58007)、[LP#2046477](https://bugs.launchpad.net/bugs/2046477)）。24.04 では `bwrap-userns-restrict` プロファイルの手動導入が要り、25.04 以降は標準パッケージで動くという報告がある（[vscode#316046](https://github.com/microsoft/vscode/issues/316046)）。このプロファイルが flatpak を壊した事例もある（[LP#2072811](https://bugs.launchpad.net/ubuntu/noble/+source/apparmor/+bug/2072811)）ので、VM 構築手順に疎通確認を入れる。
4. **外向き通信の許可リストは手段が未定義。** 「当該ベンダー API のみに制限」と書かれているが、`bwrap` にあるのは `--unshare-net`（全遮断）だけでホスト単位の許可はできない。推奨は sandbox-runtime と同じ形：Box は常に `--unshare-net`、Unix ソケットを 1 本 bind して箱の中の小さな中継（`socat`）が `HTTPS_PROXY` を提供し、ホスト側プロキシがベンダー別のドメイン許可リストを適用する。MCP ブローカーも同じソケット経由にできる。IP ベースの防火壁が不要になり、Mac（Seatbelt + 代理ポート）と同じ構造に揃う。

### 4-3. ファイルシステムの比較

| 方式 | 評価 |
|---|---|
| XFS（`reflink=1`）別ボリューム | 追加ディスク・mkfs・マウント管理が要る。使い道は「書込が必要な特殊ツール用の `node_modules`」だけ |
| rootless OverlayFS | `bwrap` の `--overlay-src` / `--overlay` / `--tmp-overlay` / `--ro-overlay` は **0.11.0（2024-10-30）で追加**（[NEWS](https://cdn.jsdelivr.net/gh/containers/bubblewrap@0.13.0/NEWS.md)、setuid 導入時は不可）。Ubuntu の版は noble（24.04）が `0.9.0`、resolute（26.04）が `0.11.1`（Launchpad API で確認）。**24.04 の標準 `bwrap` では overlay オプションが使えない** |
| ext4 + 通常の git checkout | ソース木は数 MB。APFS での実測は 3,000 ファイルで約 320ms（§2-3）。ext4 は未測定 |
| Btrfs / ZFS | GCP Ubuntu の既定でなく、導入の手間に見合う用途が無い |

判定：
- 作業木は bare Git ストアからの checkout、`node_modules` は ro-bind で足りる。CoW が要る場面は「書込可能な `node_modules` が要る特殊ツール」だけで、そこは `--overlay-src <base> --tmp-overlay <dest>` で複製ゼロにできる。
- **XFS は要件から外す。** GCP 標準の ext4 のままでよい。Mac の clonefile も同じ理由で不要（§2-3 で git checkout より速くならないことを実測）。
- overlay を使うなら VM を 26.04 に上げるか、24.04 で `bwrap` を新しい版に差し替える。overlay が無くても、該当ツールだけ通常コピーすれば動くので必須ではない。

### 4-4. 推奨構成
- 名前空間：`bwrap`（維持）
- cgroup：systemd サービスの `Delegate=yes` 配下に実行ごとの子 cgroup（自前の委譲確保はしない）
- 通信：`--unshare-net` + Unix ソケット越しの許可リストプロキシ
- FS：ext4 + git checkout + ro-bind + 必要時のみ overlay（XFS 無し）
- AppArmor：`bwrap` 用の userns 許可プロファイルのみ
- OS：Ubuntu 26.04 LTS に寄せると `bwrap 0.11.1` が標準で揃う

---

## 5. 質問 5：UI へのストリーミング配信と Effect

### 5-1. 実配布コードで確認したこと（`effect@4.2.1`）
- モジュールは `effect/http`、`effect/http-api`、`effect/rpc`、`effect/encoding`（`Sse` / `Ndjson`）、`effect/process`、`effect/sql`、`effect/observability` として配布されている。いずれも `@stability unstable` 表記なので、完全一致固定の方針は妥当。
- `effect/http-api` に **`HttpApiSchema.StreamSse({ events | data, error?, keepAlive? })`** があり、SSE を型付きエンドポイントとして宣言できる（`StreamNdjson` は 4.0.6 以降）。`keepAlive` を指定すると `: keepalive` コメントを定期送出する。ストリーム途中の型付き失敗は予約イベント名 `effect/http-api/stream/failure` で運ばれる。
- `effect/rpc` は `Rpc.make(tag, { stream: true })` に対応し、`RpcServer.layerHttp({ protocol: "http" | "websocket" })` と `RpcSerialization.layerNdjson` 等を組み合わせる。

### 5-2. 実測（1 つの契約定義から全部動かした）
`GET /runs/:runId/events`（SSE、`id` = `seq`、`event` = イベント種別）と `POST /gates/:gateId/answer` を `HttpApi` で定義し、同じサーバーに `effect/rpc` の `TailEvents`（stream）を HTTP と WebSocket の両方で載せた。Node 26 と Bun の両方で同じ結果。

| 接続方法 | 結果 |
|---|---|
| `curl -N …/events?after=9` | `id: 10` / `event: gate.opened` / `data: {…}` の標準的な SSE フレーム |
| `curl -H "Last-Event-ID: 10"` | 11 以降の 2 件だけ届く（ヘッダを endpoint の `headers` スキーマで受けて再開） |
| Effect を import しない素の `EventSource`（Node は `--experimental-eventsource`） | `addEventListener(種別)` で受信、`lastEventId` が `seq` と一致、切断時は自動再接続 |
| `POST /gates/g1/answer` | `{"accepted":true,"seq":2}`、不正ボディは 400 |
| `/openapi.json` | OpenAPI 3.1.0、SSE は `text/event-stream` と `contentSchema` 付きで出力 |
| `HttpApiClient.make(Api)` | SSE が `Stream<{ id, event, data: Envelope }>` として型付きで届く |
| `RpcClient`（HTTP + NDJSON） | `Stream` で受信。生のワイヤは `{"_tag":"Chunk","requestId":"1","values":[…]}` → `{"_tag":"Exit",…}` |
| `RpcClient`（WebSocket） | 同じ結果 |
| クライアント切断 | サーバー側ストリームの finalizer が実行され資源が解放される |

補足：Node 26 にフラグ無しの `EventSource` は無く、Bun にも無い。ブラウザ外の TypeScript クライアントは `HttpApiClient`（fetch ベース）を使えばよい。

### 5-3. 方式比較

| 観点 | SSE + POST | WebSocket | `effect/rpc` ストリーム | Durable Streams 互換 HTTP |
|---|---|---|---|---|
| 再接続と続きからの再開 | `Last-Event-ID` をブラウザが自動送信 | 自前実装 | カーソルを引数に再要求（自前） | offset が規格に入っている |
| ブラウザ外からの繋ぎやすさ | `curl` で読める。ゲームエンジンでも HTTP の行読みで足りる | ライブラリが要る | 封筒形式の知識が要る | HTTP で読める |
| プロキシ・Cloudflare | 通る。無通信切断は keepAlive で回避 | 通るが無通信切断と認証が別途課題 | HTTP 版は SSE と同等 | キャッシュ可能な GET が利点 |
| 双方向 | 上りは POST（冪等キー・認証・再送が素直） | 1 本で双方向 | 双方向 | 上りは別 |
| バックプレッシャ | TCP 経由でサーバーの `Stream` の pull が止まる | ブラウザ側で見えにくい | WebSocket 版は ack 対応 | pull 型 |
| 同時接続数 | HTTP/1.1 ではオリジンあたり 6 本の上限 | 制限は緩い | 方式による | 同左 |
| スキーマ・文書 | OpenAPI に載る | 自前 | Effect の型のみ | 規格準拠が必要 |

### 5-4. 推奨
- **下りは SSE、上りは通常の HTTP POST。** fcktory の上り操作は Gate 回答・キャンセル・タスク投入で、頻度が低く冪等キーを持つ。WebSocket の双方向性が必要な場面が無い。
- **公開契約は `HttpApi` 1 本**にする。Blueprint の `/runs/:id/snapshot`（JSON）と `/runs/:id/events`（`StreamSse`）、Gate 回答の POST を同じ定義に入れると、サーバー実装・OpenAPI・TypeScript 用の型付きクライアントが同時に出る。
- **耐久イベントは `id: <seq>` 付き、一時イベント（トークン差分など）は `id` 無しで同じ接続に流す。** `id` の無いイベントは `Last-Event-ID` を更新しないので、再開位置は常に最後の耐久 `seq` になる。Blueprint の 2 層チャンネルは SSE の仕様だけで表現できる。
- **接続数の上限への備え**：1 クライアント 1 本の多重化フィード（`gseq` ベースの横断購読）を用意するか、前段のリバースプロキシで HTTP/2 にする。
- **遅い受信者**：耐久イベントは SQLite からカーソルで引く pull 型（SRW 規約）なのでメモリに溜まらない。一時イベントは購読者ごとに sliding な `PubSub` にして、追いつけない分は捨てる。
- **`effect/rpc` は内部リンク用に取っておく。** 将来の Control ↔ Worker 分散や CLI ↔ デーモンのような Effect 同士の接続に向く。封筒が Effect 固有で `Last-Event-ID` 相当も無いので、画面向けの公開 API には向かない。
- **Durable Streams 互換**は考え方（offset での追いつき読みと live tail の統一）を既に取り入れている。追いつき読みを素の `GET ?after=&limit=` の JSON ページとして持てば十分で、ワイヤ互換は必要になってからでよい。

### 5-5. Effect が効くところ
- サーバー：配信が `Stream.Stream<EventEnvelope>` で書け、切断時の後始末が Scope で保証される（実測）。`Schema` 1 つでエンコードと検証を兼ねる。keepAlive と途中失敗の型付き伝達が付属する。
- クライアント：TypeScript なら同じ `Api` 定義から `HttpApiClient` を作り、`Stream` と `Schema` をそのまま使える（CLI の `watch`、テスト、Threadbear 連携）。**UI 側に Effect は必須ではない**。素の `EventSource` と `fetch` で同じエンドポイントに繋がる。

---

## 6. 質問 6：追加すべき価値のある機能

Blueprint に既にあるもの（Scorer、固定 SHA ベンチ、`fork`、`proof_cache`、`shadow`、`protectedPaths`、`usage.reported`）と重ならない範囲で、費用対効果の順に 5 つ。

### 1. クォータ台帳つき配役スケジューラ（最優先）
- 根拠：公式 CLI が枠の情報を既に出している。Claude Code は stream-json / SDK に `rate_limit_event`（`status: allowed | allowed_warning | rejected`、`resetsAt`、`utilization`）を出し、リトライ待ちでは `usage_limit.resets_at` と `rate_limit_type`（例 `seven_day`）を出す（[Agent SDK リファレンス](https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent)、[headless](https://code.claude.com/docs/en/headless)、v2.1.348 以降）。`codex 0.171.0` のバイナリにも `rate_limits` / `used_percent` / `window_minutes` / `resets_at` の文字列がある（イベントとしての出力形は未確認）。
- 内容：これらを `quota.observed` イベントとして記録し、ベンダー別・窓別の使用率台帳を持つ。①長い実装ステップを枠の残りが少ない時に始めない（別ベンダーへ回すか `resetsAt` まで待つ）、②枠切れは失敗ではなく Gate と同じゼロスロット待機にして時刻で起こす、③「実装者と審査者は別ベンダー」を枠の制約込みで割り当てる、④**持ち主自身の対話利用のための取り置き枠**を設定できるようにする。
- 価値：工場は 持ち主の日常の対話利用と同じサブスク枠を食う。取り置きが無いと「工場が回った日は自分が使えない」になる。追加の API 呼び出しやポーリングをしないので規約面も問題なく、質問 1 の「枠を回避しない」とも方向が一致する。

### 2. 決定論リスク階層による Gate の省略と昇格
- 内容：差分マニフェストから決定論コードで階層を出す（パス種別、差分量、公開 API シグネチャの変化、lockfile 変更、テスト削除、触った行のミューテーション生存数）。T0（文書・整形・テストのみ）は無音で出荷、T1 は機械証跡 + 異種モデル審査のみ、T2 は人間 Gate。判定結果は `treeSha` と `policyDigest` に束縛した `Attestation` として残す。AI は階層を上げることだけでき、下げられない。
- 価値：人間の注意が最も希少な資源。既存の `protectedPaths` は「上げる」方向しか持たず、低リスク変更を黙って通す側が無い。Blueprint の `ask → shadow → auto` 昇格を階層単位で運用する土台にもなる。

### 3. 失敗 Run の回帰ケース化と再生
- 内容：`fcktory capture <runId>` で、基点コミット・タスク入力・GraphIR の digest・配役・「期待される性質」（決定論検査、または人間が覆した判定）を 1 ケースとして固定する。`fcktory replay --case <id> --cast <別配役>` で新しいパイプラインや配役に対して再生する。人間が Gate で覆したとき（`overrules`）に capture を提案する。
- 価値：必要なデータはすべてイベントログにあるので実装は薄い。M6 の「固定 SHA ベンチ」を M3 の副産物として前倒しでき、「新しい手法を組み込んだら本当に良くなったか」を実績のケースで判定できる。

### 4. flaky 検査の検疫
- 内容：検査が `fail` したら同じ `T_snap` でもう一度だけ走らせ、結果が割れたら `flaky` として `inconclusive` ポートへ送り、台帳に記録する。AI への差し戻しはしない。
- 価値：`proof_cache` と「`fail` は成果不良」という分岐は、検査が決定論であることを前提にしている。flaky なテスト 1 本でこの前提が崩れ、AI が存在しないバグを直そうとして枠を焼く。コストは失敗時の再実行 1 回だけ。

### 5. コミットへの証跡刻印と CI 側の照合
- 内容：`ship` がコミットトレーラー（`Fcktory-Run`、`Fcktory-Attestations: <digest>`）と `refs/notes/fcktory` の JSON（証跡一覧・配役・審査者・承認者）を刻む。GitHub の必須チェックで「PR 先頭の tree SHA に対応する証跡があること」を照合する。
- 価値：`ship` に数行足すだけ。SQLite が失われても（VM 解約を含む）来歴が Git 側に残り、`fcktory/<runId>` ブランチへの工場外からの push を弾ける。質問 2 の「ホストが消えても続けられる」と同じ方向の保険。

### 今は見送るもの
- **視覚差分の `ArtifactRef` 化**：`ArtifactRef.kind` に `image` / `preview_url` は既にあり、足りないのは生成ステップ。UI リポジトリでは Gate の判断材料として強いが、サンドボックス内でブラウザを動かす手間がある。M3 の Gate が動いてから。
- **OpenTelemetry 出力**：`effect/observability` に OTLP 一式が入っているので Layer 1 枚で出せる。ただしイベントログ自体が既にトレースで、受け側の基盤を増やすだけになりやすい。待ち時間・実行時間の内訳はイベントから集計できる。

---

## 7. 文書の修正候補（横断）

| 箇所 | 現状 | 修正候補 | 根拠 |
|---|---|---|---|
| ランタイム | Bun + `bun:sqlite` + `-bun` 系パッケージ、テスト二刀流 | Node 26 + `node:sqlite` + `-node` 系、`vp test` 一本 | §3 |
| SQLite 規約 | 「常時 `synchronous=FULL`」 | darwin では `fullfsync=ON` を追加 | §2-3 |
| Linux 隔離 | `bwrap` + cgroup v2 + AppArmor + XFS | `bwrap` + systemd 委譲 cgroup + ext4（+ overlay）、AppArmor は userns 許可のみ | §4 |
| 外向き制限 | 「ベンダー API のみ」（手段なし） | `--unshare-net` + Unix ソケット越しプロキシ | §4-2 |
| Mac | 言及のみ | `MacSeatbeltDriver` の仕様と適合テスト、能力表 | §2 |
| M0b ゲート | 東京 VM 前提 | いずれかのドライバで適合テスト通過 | §2-5 |
| 配信 | 「Snapshot + SSE」 | `HttpApi` + `StreamSse` で契約化 | §5 |
| `claude` プロファイル | 現行フラグ | `-p` の `--bare` 既定化に備えた canary 検査 | §1-2 |
| アカウント | 「1 ベンダー・1 アカウントの HOME」 | ベンダーごと 1 アカウントを型で固定 | §1-3 |
| Vitest | 「同梱版と一致させる」 | `vite` の override を明記 | §3-1 (3) |

---

## 8. 出典

規約・公式文書（2026-12-18 取得）
- Anthropic：[Claude Code Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) / [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) / [headless](https://code.claude.com/docs/en/headless) / [authentication](https://code.claude.com/docs/en/authentication) / [errors](https://code.claude.com/docs/en/errors#youve-hit-your-session-limit) / [Agent SDK TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent) / [sandbox environments](https://code.claude.com/docs/en/sandbox-environments)
- OpenAI：[Codex auth](https://developers.openai.com/codex/auth) / [non-interactive](https://developers.openai.com/codex/noninteractive) / [CI/CD auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth) / [Terms of Use](https://openai.com/policies/row-terms-of-use/)
- Google：[Antigravity Additional Terms](https://antigravity.google/terms)
- Cognition：[Terms of Service](https://cognition.ai/terms-of-service) / [AUP](https://cognition.ai/aup) / [CLI Commands & Flags](https://docs.devin.ai/cli/reference/commands)

隔離技術
- [bubblewrap NEWS](https://cdn.jsdelivr.net/gh/containers/bubblewrap@0.13.0/NEWS.md)、Ubuntu の `bubblewrap` 版は Launchpad API（`getPublishedSources`）で取得
- [Understanding AppArmor User Namespace Restriction](https://discourse.ubuntu.com/t/understanding-apparmor-user-namespace-restriction/58007) / [LP#2046477](https://bugs.launchpad.net/bugs/2046477) / [LP#2072811](https://bugs.launchpad.net/ubuntu/noble/+source/apparmor/+bug/2072811) / [vscode#316046](https://github.com/microsoft/vscode/issues/316046)
- [apple/container](https://github.com/apple/container)、npm `@anthropic-ai/sandbox-runtime@0.0.83`

実配布コード（`/tmp` に導入して読んだもの）
- `effect@4.2.1`、`@effect/platform-node@4.2.1`、`@effect/platform-bun@4.2.1`、`@effect/sql-sqlite-node@4.2.1`、`@effect/sql-sqlite-bun@4.2.1`、`@effect/vitest@4.2.1`、`vite-plus@1.11.0`、`vitest@5.1.2`、`@mizchi/mutator@0.5.9`
