# fcktory 技術仕様ディープダイブ v5（最終確定版）：5モデル全5ラウンド監査・実機検証統合設計（2026-12-18）

[`architecture-blueprint.md`](./architecture-blueprint.md) と本設計書に対し、3 ベンダー・5 モデル（**Claude Opus 5.5 / Claude Mythos 5.2 / Gemini 4 Neon / Gemini 4 Carbon / OpenAI GPT 6.3 Astra**）による計 5 ラウンドの独立調査・レッドチーム批判・最終監査・ツールチェーン実機ベンチマーク・規約／隔離／配信／ランタイム再検証を実施した。

本書は全 5 ラウンドの実証結果を統合し、不要な複雑さを極限まで削ぎ落とした **v5 最終確定技術仕様** である。

- **調査・監査アーカイブ一覧**:
  - 第 1 ラウンド（競合 30+ 一次調査）: [`docs/research/2026-12-18-competitors/`](./research/2026-12-18-competitors/)
  - 第 2・第 3 ラウンド（技術設計 v1/v2 レッドチーム批判）: [`docs/research/2026-12-18-technical-reviews/`](./research/2026-12-18-technical-reviews/)
  - 第 4 ラウンド（v3 最終監査 ＆「引き算の強化」・5 モデル全員 `CONDITIONAL GO`）: [`docs/research/2026-12-18-v3-final-audits/`](./research/2026-12-18-v3-final-audits/)
  - 第 4b ラウンド（Vite Plus / ミューテーション / オラクル / AST 衛生 実機ベンチマーク）: [`docs/research/2026-12-18-toolchain-benchmarks/`](./research/2026-12-18-toolchain-benchmarks/)
  - 第 5 ラウンド（利用規約・Mac 単独稼働・Node 26 vs Bun・Linux 隔離・Effect SSE・追加機能 5 モデル実機検証）: [`docs/research/2026-12-18-runtime-tos-sandbox-streaming/`](./research/2026-12-18-runtime-tos-sandbox-streaming/)
    - [`00-six-questions-brief.md`](./research/2026-12-18-runtime-tos-sandbox-streaming/00-six-questions-brief.md) / [`01-claude-opus-5-5.md`](./research/2026-12-18-runtime-tos-sandbox-streaming/01-claude-opus-5-5.md) / [`02-claude-mythos-5-2.md`](./research/2026-12-18-runtime-tos-sandbox-streaming/02-claude-mythos-5-2.md) / [`03-gemini-4-neon.md`](./research/2026-12-18-runtime-tos-sandbox-streaming/03-gemini-4-neon.md) / [`04-gemini-4-carbon.md`](./research/2026-12-18-runtime-tos-sandbox-streaming/04-gemini-4-carbon.md) / [`05-gpt-6-3-astra.md`](./research/2026-12-18-runtime-tos-sandbox-streaming/05-gpt-6-3-astra.md)
  - **第 6 ラウンド（サンドボックス・隔離 OSS 15+ 種の最終探索 ＆ `@anthropic-ai/sandbox-runtime` / `openai/codex` 実配布ソース監査・5 モデル全員一致）**: [`docs/research/2026-12-18-sandbox-oss-audit/`](./research/2026-12-18-sandbox-oss-audit/)
    - [`00-sandbox-oss-brief.md`](./research/2026-12-18-sandbox-oss-audit/00-sandbox-oss-brief.md)
    - [`01-claude-opus-5-5.md`](./research/2026-12-18-sandbox-oss-audit/01-claude-opus-5-5.md)
    - [`02-claude-mythos-5-2.md`](./research/2026-12-18-sandbox-oss-audit/02-claude-mythos-5-2.md)
    - [`03-gemini-4-neon.md`](./research/2026-12-18-sandbox-oss-audit/03-gemini-4-neon.md)
    - [`04-gemini-4-carbon.md`](./research/2026-12-18-sandbox-oss-audit/04-gemini-4-carbon.md)
    - [`05-gpt-6-3-astra.md`](./research/2026-12-18-sandbox-oss-audit/05-gpt-6-3-astra.md)

---

## v4 → v5 でさらに進化・シンプル化した 5 つの最終決定（5/5 モデル完全一致）

1. **【ランタイム完全一本化】Bun ＋ Node 二刀流を廃止し、`Node.js 26 LTS`（`node:sqlite` 内蔵・`vp` 管理）へ 100% 統一**
   - `@effect/sql-sqlite-node@4.2.1` が C++ ネイティブアドオン（`better-sqlite3`）ゼロで Node 標準 `node:sqlite`（SQLite `3.54.1`、macOS/Linux 完全同一ビルド）を直接駆動し、`.ts` 直接実行と `WAL + synchronous=FULL` 性能も Bun と同等であることを 5 モデルが実機実証した。
   - これにより `packages/core` と `packages/bun-io` の分割も、`vp test` と `bun test` の二重テスト運用も完全に消滅し、**SQLite 層を含む全コード 100% を `effect-tsgo vp check` ＋ `vp test`（Vitest、oracle テストを含む）＋ `@mizchi/mutator` の単一パイプラインで検査できる**（`oracle-gaps` は 2026-12-19 に必須ゲートから外した。下記「`fcktory` 自身の品質ゲート」）。
2. **【Linux 隔離の洗練】別 XFS ボリュームと手書き `cgroupfs` を廃止 → `systemd` cgroup 委譲 ＋ `bwrap --unshare-all` ＋ Unix ソケットドメイン許可プロキシ ＋ 標準 `ext4`**
   - `node_modules` は `--ro-bind`（0ms）するため別 XFS ディスクの切り出しは不要（標準 `ext4` 1 枚で十分高速、書き込みが必要な特殊ケースは Linux カーネル標準の rootless `OverlayFS` で 0 コピー対応）。
   - リソース上限（`MemoryMax` / `CPUQuota` / `TasksMax`）と孫プロセス完全回収（`KillMode=control-group`）は手書き cgroupfs 操作ではなく **`systemd`（`Delegate=yes` / `systemd-run`）** に委譲し、ファイルシステムとネットワークの fail-closed 隔離は **`bwrap --unshare-all`**（AI Box には Effect 製の HTTP CONNECT ドメイン許可プロキシ Unix ソケット 1 本のみ bind）で担う。
3. **【東京 VM 無しの Mac 単独稼働】`SandboxDriver` 2 モード（VM ゼロ `MacSeatbeltDriver` ／ Lima `vz`・OrbStack ローカル Linux VM）を標準装備**
   - 東京 GCP VM が無くても、素の Mac 1 台だけで `fcktory up --local`（Seatbelt `sandbox-exec` + `fs.realpathSync` 正規化 + ローカルドメイン許可プロキシ + `PRAGMA fullfsync=ON`）により即座に開発・個人リポ運用が可能。さらに Mac 上で Lima (`vz`) または OrbStack の軽量 Ubuntu ARM64 VM（起動 2〜3 秒・追加費用 $0）を立ち上げれば、Linux 本番と 100% 同一の `2 UID + systemd + bwrap + cgroup v2` 隔離が Mac 単独でそのまま動く。
4. **【4 ベンダー利用規約（ToS）適合と機械的ガードレール】**
   - OAuth トークン抽出・プロキシ型ツールとは根本的に異なり、未改変の公式 CLI を本人専用タスクに呼び出す方式は 4 社すべてで適合可能であることを一次規約・公式文書で裏取りした上で、逸脱をコードで防ぐ **5 つの規約ガードレール** と **`claude -p` 将来 `--bare` 既定化へのカナリア検査** を組み込む。
5. **【ヘッドレス配信契約の確定】下りは標準 W3C SSE（`effect/http-api` `HttpApiSchema.StreamSse`）、上りは冪等 HTTP `POST`**
   - 同一 SSE ストリーム上で耐久イベントに `id: <seq>`、一時イベント（トークン delta 等）に `id:` 無しを与えることで、標準 `EventSource` の `Last-Event-ID` 自動再接続と非 Effect UI からの完全疎結合接続を実現する。

---

## v3 → v4 最終監査で確定済みの「6 つの重要修正」と「4 つの引き算」（継承・Node 26 対応済）

| # | 解決済みの実装トラップ | 確定仕様（シンプルで破綻ゼロの解） |
|---|---|---|
| **1** | **Human Gate の `pushback` / `amend` とキャッシュ衝突** | ① `pushback` は「Gate の静的出力ポート ＋ 外側 `loop` の戻り辺」だけで表現（N 択の選択 ID は出力データで運ぶ）。② 汎用 AI `step_cache` は持たず、クラッシュ再開の `events` と決定論ツール専用の **`proof_cache`** に分離。③ ループ予算を `maxAuto`（人間介入でリセット）と `maxHuman` / `maxTotal` に分離。 |
| **2** | **`effect@4.2.1` `McpServer` の `-32602` 即死と未認証 `initialize`** | **`McpServer.registerToolSource`** を採用し、ハンドラ内で `Schema.decodeUnknownResult` と失敗回数カウント（上限で `schema_unmet`）を実行。外側ルータの Capability URL または専用 Unix ソケットで `initialize` を含む全通信を認証保護。 |
| **3** | **`submit_<port>` 受理直後の CLI 終了制御レース** | **Graceful Seal & Drain 終了規約**：先着 1 件の `submit_<port>` で `sealing` 遷移後、以後の MCP 呼び出しを即拒否。ワンショット CLI（`claude -p`/`codex exec`）は 5〜8 秒自然終了を待ってから `SIGTERM→SIGKILL`、ACP CLI（`agy`）は `session/prompt` 応答（超過時は `session/cancel`）後に **`stdin` を明示 EOF クローズ**。強制 kill 時は失敗扱いせず `sessionResumable=false` のみ記録。 |
| **4** | **4 CLI 実機バイナリの生シェル残存と Codex 読取盲目** | ① OS 境界（`bwrap` / Seatbelt + ドメイン許可プロキシ + 封印直後シークレット検査 + `protectedPaths` 改ざん検知）を主防御線に置く。② `agy` は `AcpPermissionFirewall` で `execute`/`fetch`/範囲外編集を機械拒否。③ ブローカー MCP に作業木内限定 `fs_read`/`fs_list`/`fs_search` を用意してシェル無効時の Codex 読取を保証し、設定は `-c` でプロセス単位注入。 |
| **5** | **SQLite 単一接続の Read/Write 相互ロックと SSE 末尾欠落** | `@effect/sql-sqlite-node@4.2.1` を **Write 接続（1 本、起動時に `WAL` + `synchronous=FULL`（darwin は `+ fullfsync=ON`）固定）** と **Read 接続（`readOnly: true` 別インスタンス）** に分離。SSE は必ず **「① 起床ベル購読 → ② `SELECT WHERE seq > cursor` → ③ ベルまたは安全タイマー待機」**（SRW 規約）で末尾欠落をゼロにする。 |
| **6** | **単一 `SubjectDigest` の循環と原稿／IR 型の衝突** | ① 原稿層（`StepDef` DSL）と純 JSON データ層（`NodeIR` 4 種判別共用体）を二層分離。② 単一ハッシュをやめ、独立の **`Attestation`（人間承認・機械証跡）集合** とし、結合木の最終整合は GitHub Merge Queue / Strict Branch Protection と冪等 `ship` で保証。 |

- **維持する 4 つの引き算**：
  1. **Linux 2 UID（`fck-control` / `fck-worker`）＋ `bwrap` 個別 HOME マウント**（7 UID の権限地獄を排除）
  2. **スナップショット先行 `run_check` による `proof_cache` 一本化**（`T_sealed === T_snap` なら封印後の再検査 0 秒、かつ `ToolRunner` が `TreeRef` 入力に純化）
  3. **初期（M1〜M4）は 1 Run ＝ 1 ホスト完結 ＋ ローカル Pin Ref（`git bundle` 遅延生成）＋ Satellite Mirror 先送り**
  4. **`@typeonce/effect-machine` の純粋 `Decider` 内部カーネル化（`encodeSnapshot`/`decodeSnapshot`）と `Seg` 3 種（`loop | map | par`）への凝縮**。Machine は `RunMachine` だけ。ノードと Gate の遷移は M2 W0c で `decide`（イベントの畳み込みから次の一手を求める純関数）に移した（W0c D12、下の W0c 追補）

### M2 W0b 追補：GraphIR の入れ子と `doctor` の整合検査（2026-12-19）

監査 A・B の指摘（台帳 [`docs/review/ledgers/2026-12-19-w0b.md`](./review/ledgers/2026-12-19-w0b.md)）を受けて確定した事項。

| # | 決定 | 理由 |
|---|---|---|
| **W0b-1** | `LoopIR` / `ParIR` / `MapIR` に `parent?: ContainerRef`（直接の外側。par なら枝名つき）を持たせ、`doctor` が親子関係とメンバー集合の整合を検査する | メンバー集合だけでは `loop(map(x))` と `map(loop(x))` が同じ GraphIR・同じ `graphDigest` になり、実行側が入れ子順を復元できない。子のリストではなく親リンクにしたのは、既存の IR に省略可能なフィールドを足すだけで済み、トップレベル（`parent` なし）の IR が変わらないため |
| **W0b-2** | v4 修正 #1 の「`pushback` は戻り辺だけで表現」を `doctor` で強制する（`amend` も同じ。違反は `FORWARD_PUSHBACK_EDGE`） | これまで `on(gate, { pushback: … })` の前進結線を検査しておらず、ループなしで差し戻しが完了していた |
| **W0b-3** | 出力ポートのスキーマ規則は `src/ir/port-schema.ts` の `compilePortSchema` 1 本。`doctor` は strict 規則に加えてこれで compile できるかを実行前に確かめる | `doctor` が通したスキーマを実行時の `openExecution` が拒否していた（`#/definitions/…`、`#` 参照、不正な `pattern` など） |
| **W0b-4** | GraphIR の ID 辞書（`nodes` / `loops` / `pars` / `maps` と、Schema 内のオブジェクト）は own property で書き出し、`doctor` は own property で引く | `{}` への代入では `__proto__` という ID のノードやコンテナが消えていた |
| **W0b-5** | ポート表（`portJsonSchemas` / `exitCodePortMap`）は順序なし。`graphDigest` はキー順を無視したまま。ノードのポートの列挙は `src/ir/ports.ts` の `portsOfNode`（コード単位順。`canonicalJson` と同じ順で、`localeCompare` は使わない）1 本にまとめ、`dsl.ts`・`doctor.ts` はこれを使う（simulate の 3 か所は #18）。並びが必要なものは配列で運ぶ。何を並べるか（ポートの動詞か、N 択の候補か）は M3 で決める | オブジェクトのキー順は書き順を運べない（整数風のキーは JS が昇順に並べ替え、JSON を経由する他言語でも保証がない）。配列なら `canonicalJson` が順序を保つので、並びが digest に入り「同じ digest で観測が変わる」が起きない。列挙を 1 本にしないと、`seq` で後続ノードにつないだときに辺の ID の振り方がポートの書き順で変わり、digest が変わっていた（台帳 B-N2） |
| **W0b-6** | 同じ `checkId` の tool は、証跡に効く項目（`checkSpecDigest`・`exitCodePortMap`・`covers` の集合）がすべて同じでなければならない。表は `src/ir/check-specs.ts` の `checkSpecTable` 1 本で作り、`doctor` は食い違いを `CONFLICTING_CHECK_SPEC` で拒否する（関係する全ノードを ID 順に報告。到達できないノードも対象）。証跡に効く項目がすべて同じ重複は許す | 許すと `on` の書き順だけで ship の合否が入れ替わる。`proof_cache` のキーに `exitCodePortMap` と `covers` が入っていないため、digest だけを比べると `{"0":"pass","1":"pass"}` のゆるいノードの証跡が厳しいノードの要求を満たしてしまう。「最初／最後を正とする」規則は W0b-5 と矛盾する。厳しい側から始めれば後で緩めても互換を壊さない（台帳 W0b-N1） |


### M2 W0c 追補：エンジンの分割と再開（2026-12-20）

設計書 [`docs/design/m2-w0c-engine.md`](./design/m2-w0c-engine.md)、台帳 [`docs/review/ledgers/2026-12-19-w0b.md`](./review/ledgers/2026-12-19-w0b.md) §11〜§16。

- **エンジンは 1 本**：`decide(plan, state)`（純関数。イベントの畳み込み `RunState`＋`Trail` から次の一手を構造順に返す）、駆動部 `drive`（畳み込み → `decide` → 先頭の一手 → 追記。永続すべき状態を持たない）、差し替え部品（`AiExecutor`・`ToolRunner`・`GateDesk`・`Shipper`・`MapSource`・`BrokerHost`・`Secrets`）。`simulate` は同じ駆動部に台本の部品をつないだもの。
- **再開**：再起動した駆動部は全イベントを畳み込んで `decide` を呼ぶだけ。取り込み済みで未完了の一手は `Resume`（5 種類）として残りを実行する。提出前の AI は `lease_lost`（`retry.on` にあれば新しい attempt で再試行）。Gate 待ちは `waiting_gate` のまま戻る。
- **静的規則（W0c は `preparePlan`、`doctor` への昇格は段階 7 と一緒）**：D3（tool のポートは `pass`・`fail`・`inconclusive`、`inconclusive` から出る辺は禁止）、D19（本番の入口は par・map・shadow を拒否していた。par・shadow は M4-1b-3、map は M4-1b-4 で解禁。map は項目が「変わったファイル」のものだけ、`m4-parallel.md` §12）。
- **Machine は `RunMachine` だけ**（D12）。
- **延期**：段階 7（shadow・系統・合流）は M3 の前、段階 6・9 は M2 本体の後（台帳 §16-2）。

### 信頼の範囲と監査の打ち切り（2026-12-20、持ち主決定・Mythos 5.2 相談）

- **信頼の範囲**：エンジン（`doctor`・`decide`・`drive`）が受け取る GraphIR は、`compileGraph` の出力と fcktory 自身の SQLite だけを前提にする。手で組み立てた IR に対しては「例外で止まらず診断を返す」ことと「出荷・承認・証跡の判定を誤らない」ことだけを求め、それ以上の頑健さは監査で要求しない。利用者が書く値（ポートのスキーマ、終了コード表、検査の仕様、CLI 引数、ローカル HTTP API への入力）は信頼の範囲の外として検査する。
- **監査の打ち切り**：1 単位につき 2 往復まで。指摘は「原稿で再現／手組みの IR のみ／安全」に仕分け、「手組みの IR のみ」は記録して延期する（[`review/README.md`](./review/README.md) の「指摘の仕分け」）。
- **理由**：W0b では監査を 4 往復し、第 2〜4 回の指摘の大半は `compileGraph` が出さない手組みの IR（`{toString:0}` の `parent`、12,000 段の配列、NUL を含むキー）によるもので、第 3・4 回はその修正が生んだ退行の修正だった。M1 完了から約 14 時間、M2 本体に着手できなかった主因の一つ。区分を「別モデルの意見」ではなく「再現できた経路」で決めるのは、判断を実行結果に結びつけるため。

### 開発手順の見直し（2026-12-20、持ち主決定・Mythos 5.2 相談）

- **決定**：ミューテーションを必須にするのは「安全の中核」（出荷・承認・証跡の判定、利用枠、イベントログ、隔離の方針の純関数）だけにし、ほかは夜間に回して生き残りを記録するだけにする。監査はミューテーションの前。単位は半日・src 600 行前後で、その日のうちに main へ入れる（ブランチを積まない）。外のものにつなぐ作業は磨く前に本物で 1 回通す。全体の検査（`verify fast`）は main に入れる直前に 1 回だけ（2026-12-27 に改訂。下）。手順の全文は [`AGENTS.md`](../AGENTS.md) の「進め方」。
- **理由**（2026-12-19〜20 の実績、commit の時刻からの推定）：
  - 子の作業時間 約 17 時間のうち約 8 時間が、ミューテーションの生き残りの穴埋めだった（W0c 約 4 割、隔離 約 7 割、契約コミット 約 5 割）。
  - W0c は mutator を 3 回通した後の監査で Blocking 12 件（うち安全 3 件）が出た。mutator はそのどれも止めていない。実験 #15 でも mutator は 7 件中 1 件、手引き付き監査は 7 件すべて。
  - 負荷 10〜80 の Mac では、Timeout を検出に数える設定のため、混雑で「殺せた」が水増しされる。
  - 一方で、今起こりうる事故（隔離の突破・利用枠の浪費）に近い部分は手薄で、本物の `claude -p` を箱の中で初めて動かしたのは M2 着手から約 1 日後だった。未統合のブランチが 3 本（約 1 万行）たまり、契約コミットが未監査のブランチの上に積まれていた。
- **残すもの**：RED 先行、監査 2 往復と仕分け、中核のミューテーション、マイルストーン締めの `cold`。隔離の方針の純関数を中核に入れるのは、生き残りの穴埋めの途中で Node の `BlockList` が IPv6 の規則を IPv4 にも当てる本物の欠陥（1.1.1.1 まで拒否）が見つかったため。
- **見込み**：M2 の残りは壁時計で 2.5〜3.5 日（今の手順のままなら 5〜7 日）。Mythos の見積もりで ±5 割。
- **見直す条件**：夜間のミューテーションの生き残りから、監査で見落とした本物の欠陥が見つかったら、その範囲を中核に足す。

### 全体の検査は main に入れる直前に 1 回だけ（2026-12-27、持ち主決定）

- **決定**：作業中と監査の直しの後は、変えたファイルに関係するテストと型チェックだけを動かす。`verify fast` は、監査が全部終わり、最新の main に載せ直した最後の版で 1 回だけ。Mac では同時に 1 本。中核の `verify diff` は今までどおり、借りた機械で 1 回。決まりは [`AGENTS.md`](../AGENTS.md) の「検査」、手順は [`verify.md`](./verify.md)。
- **持ち主の言葉**：「全体検査は最後に1回やればいいのではない？」
- **理由**：決まりを作ったときの `verify fast` は十数秒だったが、試験が約 9,300 件に増え、空いた Mac で約 5 分、混むと 20 分かかる。12/27 は 2 本の作業が実装・直し・載せ直しのたびに全体を回し、互いに時間切れで落ちて、3 時間 main に何も入らなかった。
- **代償**：関係ない所を壊したときに気づくのが最後になり、その分のやり直しが増えることがある。
- **見直す条件**：最後の 1 回で落ちて直すことが続いたら、関係するテストの選び方を直す。
- **回す場所は借りた機械**（同日、持ち主決定）：同じ版の全体が、混んだ Mac では約 20 分で 9 件落ち（8 件は時間切れ）、借りた機械（32 コア）では試験 187 秒で全部合格した。Mac では、Mac でしか確かめられない試験だけを動かす。

### 中核の外は、PR の CI を全体の検査と数える（2026-12-28、持ち主決定）

- **決定**：安全の中核に触れない単位は、main に入れる直前の全体の検査として機械を借りない。PR の CI（GitHub Actions の `fast`。`verify fast` を回す）が最後の版で通れば、全体の検査は済みとする。中核を変えた単位は今までどおり、借りた機械の `verify diff`（`fast` の全部と中核のミューテーション）。Mac でしか確かめられない試験と、隔離に触れたときの適合テストも今までどおり。
- **理由**：2026-12-28 にリポジトリを公開し、GitHub Actions が PR ごとに `verify fast` を回すようになった（約 6 分、費用なし）。ランナーは借りた機械と同じ作り（bubblewrap、`sandbox-exec` の身代わり、小さな環境変数）なので、中核の外の単位で機械を借りて回すものと中身が同じになった。借りる手間（`up`・`down`、同時に 1 本の順番待ち）だけが残っていた。
- **失うもの**：PR を通さずに main へ直接 push すると、検査は入った後になる。中核の外の単位も PR で入れる。
- **同じ日に決めたこと**：借りる機械を同時に 2 台にする案は見送る（上の決定で借りる回数が減るので、待ちが残るかを先に見る）。安全の中核の一覧（`mutation-core.json`）は、項目ごとの棚卸しの表を作ってから見直す。
- 手順は [`verify.md`](./verify.md)。

### 安全の中核の境目を見直す（2026-12-28、持ち主決定・Mythos 5.2 と Opus 5.6 の独立レビュー）

`mutation-core.json` の 85 項目（102 ファイル、22,577 行。`src` の 30%）を 1 つずつ見て、2 つのモデルが互いの結論を見ずに判定した。

- **一覧は削らない**：外せるのは多くて約 3%（`src/sandbox/claude/prompt.ts` の文面、`src/engine/quote.ts`、`src/sandbox/ai/last-words.ts`）で、手間は変わらない。重さの元は一覧の広さではなく、どんな変更にも同じ手順が要ること。
- **`prompt.ts` の分割は後回し**：分けるなら、中核に残すのは `fenced`・注意書き（`DATA_NOTE`）・見出しの扱い（`headed`）・長さの上限の約 60 行。「外から来た文字が囲みの外に出ない」性質試験を足すことが条件で、足せないなら今のまま中核に置く。
- **中核に足す**：`src/engine/moves.ts`（証跡を書く条件、証跡の再利用、出荷直前の照合）、`src/engine/run-machine.ts`（Run が受け付ける遷移）、`src/ir/ports.ts`（進んでよい port）、`src/engine/region.ts`。`drive.ts`・`moves.ts` を外に置いた理由は「夜間の変異テストで見る」だった（[`review/ledgers/2026-12-24-m4-acceptance.md`](./review/ledgers/2026-12-24-m4-acceptance.md)）が、夜間の実行は 2026-12-25 に止めたので前提が無くなった。借りた機械で生き残りを測ってから入れる（`drive.ts`＋`moves.ts` は 2026-12-25 の時点で 108 件）。それまでは `coreNext` に書く。`drive.ts` はその後。 同じ日に借りた機械で全体を測り、4 ファイルとも中核に入れた（`run-machine.ts` は `src/store/` へ移した。生き残りの扱いは [`review/ledgers/2026-12-28-core-next.md`](review/ledgers/2026-12-28-core-next.md)）。
- **監査だけ必須の欄を作る**：`src/sandbox/mac/group.ts` は全体が変異の対象外で、`own-dirs.ts` も事故のあった行は対象外。ドライバも同じ。変異の一覧に足しても変異は増えず、変異に向かない。間違えると利用者のファイルやプロセスに届くので、監査は必須にする（`auditOnly`）。
- **見つかった穴**：中核のファイルを名前で挙げているフォルダでは、中核のファイルから切り出した新しいファイルは一覧に無く、`verify diff` が何も言わずに変異を飛ばしていた。どのファイルも `core`・`coreNext`・`auditOnly`・`outside` のどれか 1 つに書くことにし、書いていないファイルがあれば `test/scripts/core-list.test.ts` が落ちる。

### 動きを変えない整理は軽い手順にする（2026-12-28、持ち主決定・Mythos 5.2 と Opus 5.6 の独立レビュー）

- **決定**：動きを変えない整理を 2 つに分け、それぞれ軽い手順にする。**A 移動だけ**（定義の中身が前後で同じ）は、型検査と PR の CI だけ。監査もミューテーションも要らない。**B 純関数の分割**は、試験を変えず、新旧を並べて動かして結果を比べ、中核なら `verify diff` を通す。2 モデルの監査は要らない。どちらにも当たらないものは今までの手順。
- **理由**：安全の中核が重いのは、一覧が広いからではなく、どんな変更にも同じ手順（監査 2 本と借りた機械のミューテーション）が要るから。そのため、層の向きの直しや `movesOf` の分割のような、動きを変えない整理が進まなかった。
- **なぜ監査を省けるか**：実験 #15（[`research/2026-12-19-quality-gates/experiment-15.md`](./research/2026-12-19-quality-gates/experiment-15.md)）では、試験ごと消して埋めたバグ 7 件を、試験は 0 件、`verify diff` は 1 件、監査は 6〜7 件見つけた。監査が効くのは「試験が見ていない動き」が変わるとき。A は定義の文字が同じなので、監査が読むものが無い。B は試験を固定したうえで、同じ入力に新旧が同じ結果を返すことを実際に動かして比べるので、監査が頭の中でする比較を機械が代わる。純関数に限るのは、入力と結果のほかに動きが無いものだけが、この比べ方で言い切れるから。
- **自己申告にしない**：どれに当たるかは `scripts/refactor.ts` が base と `HEAD` の中身から決める。試験を変えた、変異の対象外の印や受け入れ済みの変異を足した、保存する形（`src/schema/**`）や層の決まりを変えた、中核から定義が出た、のどれかがあれば「どちらでもない」になる。純関数かどうかだけは人が見る。
- **失うもの**：A は、定義の並び順や、モジュールを読んだときの実行の順が変わることを見ない。B は、試験が通らない入力での違いを見ない（`verify diff` の生き残りが増えていないことで補う）。B を初めて使う単位は監査を 1 回受け、手順に穴が無いかを確かめる。
- 手順は [`verify.md`](./verify.md) の「動きを変えない整理」。

### 層の向きを、下の層まで検査で守る（2026-12-28、持ち主の依頼）

それまで検査（fallow の `boundaries`）が見ていたのは「機能」と「入口」だけで、その下のフォルダは 1 つの層にまとめてあった。下の層同士の逆向きの import を 5 か所移して無くしたので（`lineOf`、`isRefRunId`、台本での模擬、AI のコマンドの机、Run の状態の機械）、下の層も分けて見張る。

- **実際の import を測って決めた順**：型（`schema`・`ir`）→ 状態（`reducer`・`store`）→ 利用枠（`quota`）→ エンジン（`engine`）→ 部品 → 模擬（`sim`）→ 機能 → 入口。上の層を import すると、ゲート 5 が落ちる。
- **`quota` は部品ではなく、エンジンの下**：`quota` は `store` を使い、`engine` は `quota` を使う。
- **`sim` はエンジンの層ではなく、部品の上**：台本での模擬は、エンジンに、AI からの提出（`mcp`）と配信（`stream`）を組んで動かす。
- **1 つの層の中は順を決めない**：`schema` と `ir`、`reducer` と `store`、部品のフォルダ同士は互いに使ってよい。型と状態はそれぞれ 2 つで 1 つの単位として動いていて、分けても守れるものが増えない。部品のフォルダ同士（`tools` と `sandbox` など）は、必要が出たら分ける。
- **例外は 1 つ**：見る画面のサーバ（`src/stream/viewer.ts`）は `replay` を使う。fork のページを `replay` が組むため。

### ミューテーションは借りた機械で回す（2026-12-25、持ち主決定）

- **決定**：ミューテーション（`diff`・`nightly`・`cold`・既定の `verify`・素の `mutator`）は Mac で直に回さず、借りた使い捨ての機械（`scripts/rented/mutate.sh`）で回す。Mac では `verify` も `mutator` も始まる前に断る（`scripts/mutation-place.ts`）。例外はない。Mac のドライバの配線を見る試験も、`sandbox-exec` の身代わりを置いた借りた機械で一緒に回す。
- **持ち主の言葉**：「今後 Mac 本体では一切動かさず」「全部 Linux で回す」
- **理由**：変異は、わざと壊した fcktory を隔離の外で動かす。2026-12-25、`src/sandbox/mac/own-dirs.ts` のフォルダ名を空にする変異が、ホーム直下の普通のファイルを全部消すと分かった（借りた機械で起き、Mac では手前で止めた。[`review/ledgers/2026-12-24-tidy-survey.md`](./review/ledgers/2026-12-24-tidy-survey.md)）。次に何が壊れるかは予測できない。
- **失うもの**：変異では、本物の Seatbelt の隔離と、Mac のファイル名の扱い（`homeLockFile` の試験 1 件は Mac でだけ動く）を確かめられない。隔離に触れる変更は、Mac で `FCK_SANDBOX_IT=mac` の適合テストを動かして確かめる。
- **定期実行**（同日、持ち主決定）：週 1 回、`mutate.sh weekly` で中核の全体を回す。毎晩の `nightly` と、中核の外のミューテーションの定期実行は行わない（下の「品質ゲート」の 2026-12-25 改訂）。
- **費用**：機械を借りるのは費用がかかるので、1 回 20 ドルを超えそうなら先に持ち主に聞く。
- 手順は [`verify.md`](./verify.md)。

### 開発の配役（2026-12-22〜26、持ち主合意）

今の配役は [`AGENTS.md`](../AGENTS.md) の「配役」。決めた順は次のとおり。

- **2026-12-22（持ち主合意）**：M4 以降、親（指揮）は仕様分解・検収・統合・push を担い、`src/**` の実装は子に任せる。審査は 3 本並列。
- **2026-12-22（持ち主指示）**：途中で枠が切れても、黙って別モデルに替えない。中断は台帳に書いて持ち主に伝える。中核の `verify diff` は軽量枠（`claude-sonnet-5-6` か `gemini-helium`）が回し、GPT は使わない。
- **2026-12-26（持ち主指示）**：指揮と実装は Claude Opus 5.6（low）。審査は `gpt-6.2-sol` と `gemini-4-neon`（どちらも medium）の 2 本並列にする。
- **2026-12-28**：`AGENTS.md` を今の決まりだけにし、日付と理由はこの文書へ、検査の手順とコマンドは [`verify.md`](./verify.md) へ移した。決まりは変えていない。

### 公開しているものの変化を `yuku` で読む・CommonJS の禁止（2026-12-25、持ち主決定）

- **決定**：`src/gate/exports.ts`（Gate の危険度で「公開 API の変更」を見つける所）を、自作の構文の読み取り（約 2,700 行）から `yuku` を使う約 220 行に替える。公開しているものは、関数の中身と非公開のメンバーを除いた宣言に、その宣言が名前で使っている同じファイルの宣言を何段でも足して比べる。
- **理由**：自作の版は `function getUser(): User` の `User` が公開されていない型だと、中身が変わっても「変化なし」と答えていた。TypeScript が作る `.d.ts` を答えにして履歴を比べると、公開しているものが本当に変わった 487 件のうち、自作の版は 109 件、新しい版は 10 件を見落とした。監査 5 往復と全体の変異テストは、これを見つけていない。
- **変わる判定**：公開している値の変更（`export const maxRetry = 3` → `5`）も数える。種類の変化（`kind_changed`）は `signature_changed` にまとめる。CommonJS と `.cjs`・`.cts` は読まずに `tier2`。履歴の 585 commit で `tier1` → `tier2` が 12 件、緩くなったものは 0 件。
- **残る見落とし**：型を書いていない関数の、推論された型の変化。閉じるには型を書くことを規則にする（`isolatedDeclarations`、今の `src` で 74 ファイル 649 か所）か、Gate で `.d.ts` を作って比べる。どちらも未決定。
- **CommonJS の禁止**：fcktory 自身のコードでは lint（`import/no-commonjs`・`typescript/no-require-imports`）で断る。

### 封印する木の秘密を gitleaks でも探す（2026-12-26、持ち主決定）

- **決定**：封印の検査（`takeTree`）で、自前の規則（`secret-scan.ts`、13 種類）が何も見つけなかった木を、gitleaks 8.30.1 でもう一度探す（`src/sandbox/ai/gitleaks.ts`）。見つかれば、自前の規則と同じ `secret_detected`。探すのは、変わったファイルの中身、変わった・消したパス、提出された値。
- **理由**：自前の規則は、GitLab・npm・Stripe など多くの種類の鍵を見つけない。gitleaks は、比べた標本の 112 種類をすべて見つけた（[`review/ledgers/2026-12-26-own-checks-vs-oracles.md`](./review/ledgers/2026-12-26-own-checks-vs-oracles.md) の 2 章・7 章）。
- **Betterleaks にしない理由**：gitleaks の作者の後継だが、npm の Mac 用の部品が「悪意のあるソフト」の一覧に載っていて、取り下げの求めにまだ答えが出ていない（同 8 章）。
- **入れ方**：`fcktory run`（`--resume` も）と `fcktory replay --yes` が、ほかの断る理由を見終えた後、AI を始める前に用意する。初回だけ GitHub の配布物を取り寄せ、`~/.fcktory/tools/gitleaks-8.30.1/gitleaks` に置く。配布物と中のプログラムの SHA-256 はコードに書いてあり、違えば入れない。2 回目からは、置いたものの SHA-256 を確かめて使い、通信しない。
- **失敗したら通さない**：取り寄せに失敗したら、AI を始めずに断る。探せなかったとき（異常終了、60 秒超え、入力を読み切らない）は、木を受け取らず、部品の不具合として止める。
- **AI の書いたものに従わない**：「許す」印（`gitleaks:allow`）は無視する。設定は環境変数で渡し、gitleaks のフォルダで動かすので、木の中の `.gitleaks.toml` と `.gitleaksignore` は読まれない。`generic-api-key` の規則は、普通の文を鍵と間違えるので外す。
- **先頭に空行を 64 KiB 入れる**：gitleaks は、入力の先頭が PDF や zip などの形だと、その後ろも含めて全部を読み飛ばす（実測）。木の最初のファイルがそうでも、残りを探させるため。
- **残した限界**：gitleaks は入力を約 30 KB ごとに区切って探す。空行のない大きなファイルで、鍵がちょうど区切りをまたぐと見逃す（作り物の 12,000 個を並べて 15〜16 個）。UTF-16、見えない文字や 2 つの文字列に分けた鍵も見つからない。broker の検査と記録の伏せ字は、自前の規則だけのまま。

### 実装と審査の分離を設定で緩められるようにする（2026-12-23、持ち主決定）

「実装と審査を別の会社の AI にする決まりを、設定で変えられるか」への回答（原文）：

> これは変えれていいです。なぜならコンテキストが違えば、同じAIでもちゃんと機能するからです。それ以外はOKです。

- **既定は今のまま**：spec の `policy.reviewIndependence` を省くか `"vendor"` にすると、実装と審査は別ベンダー（`doctor` が拒否する）。知らない値も同じ扱い。
- **緩めた設定**：`"context"` にすると、同じベンダー・同じモデルでもよい。同じ会社が実装と審査の両方をした Run は、Gate の表示にその会社の名前を出す。
- **設定でも外せない**：審査は実装と別の実行で行い、会話・途中の出力・HOME を引き継がない。

詳しくは `docs/design/m4-quota-switch.md` §4。

---

### 模型の検査を借りた機械の `diff` と `cold` で流す（2026-12-28、持ち主決定）

- **決めたこと**：`models/` の模型（tla-ts）を、借りた機械の `diff` の前（変更が届く模型だけ）と `cold` の前（全部）に自動で流す。`verify` のゲートには入れない。1 回の検査の打ち切りは 60 秒から 300 秒に延ばし、打ち切りは違反と分けて「undecided」と表示して不合格にする。手順は [`verify.md`](./verify.md)「模型の検査」。
- **理由**：
  - 模型は手で回す決まりで、実装の変更で壊れても気づく仕組みが無かった。`m4-parallel` と `m4-quota` は本物の `decide` と `foldEngine` を読むので、実装の変更で結果が変わる。
  - 60 秒では、正しい模型が落ちた。2026-12-28、4 コアの機械で `m4-parallel` の全規則つきが 105 秒かかった（1,164 状態、違反なし）。
  - 打ち切っても検査の本体が残っていた。`npx` だけが止まり、子の検査器は動き続けて、次の検査と CPU を取り合った。検査器を Node で直に起動するようにした。
  - 名前を間違えて渡すと、何も検査せずに成功で終わっていた。
  - メモリの少ない機械では、検査器が大きい模型を断った。Node の既定のヒープが 2240 MB の機械（メモリ 15 GB）で、`m4-parallel` と `m4-quota` が「ヒープに対して大きすぎる」と終了コード 255 で終わった。検査器のヒープを 4096 MB に固定し、機械によって結果が変わらないようにした。
- **届く範囲の決め方**：模型のファイルから相対 import をたどった先の全部（`scripts/models-plan.ts`）。フォルダの一覧を手で持たないので、実装のファイルを移しても漏れない。手書きの 2 つは実装を読まないので、実装の変更では流れない。
- **`lease` の模型は足さない**：取得・延長・fence の照合は SQLite の 1 トランザクションの中で、入れ替わりうる順番が少ない。危ない所（2 つの制御プロセスの重なり、照合から部品の呼び出しまでの隙間）は `design/m2-contract.md` §13 に実測から書いてある。lease・sweep・再開の決まりを変える設計のときに、実装より先に作る。

## 全論点の v5 確定アーキテクチャ詳細

### 1. 実行トポロジと OS 隔離（東京 Linux VM 主力 ＆ Mac 単独フル稼働対応）

```mermaid
flowchart TB
  subgraph External["外側アダプタ（HttpApi: StreamSse + 冪等 POST / SurfaceAdapter）"]
    Ext["任意のマルチビュー UI (EventSource + POST) / Threadbear / 将来 Vercel Board・Mirror"]
  end

  subgraph Host["単一ホスト完結コア（Node.js 26 LTS：東京 Linux VM または 手元 Mac 単独）"]
    subgraph Control["fck-control（秘密鍵と正本を専有）"]
      Engine["GraphIR スケジューラ & Decider (effect-machine)\n＋ QuotaLedger (4社枠・取り置き枠管理)"]
      WriteDB[("node:sqlite Write (1接続)\nWAL + synchronous=FULL (+ darwin fullfsync)\nevents(正本) / attestations / pins / quota")]
      ReadDB[("node:sqlite Read (readOnly:true)\nSnapshot & StreamSse カーソル配信")]
      BareGit[("専有 Bare Git Store\nrefs/fcktory/pins/<runId>/<seq>")]
      Shipper["冪等 Shipper（GitHub App 秘密鍵）\nCommit Trailer 刻印 / fcktory/<runId> PR / Merge Queue"]
      Engine --> WriteDB
      WriteDB -.-> ReadDB
      Engine <--> BareGit
      Engine --> Shipper
    end

    subgraph Worker["fck-worker（SandboxDriver 抽象：LinuxBwrapDriver / MacSeatbeltDriver）"]
      Broker["MCP Broker & HTTP CONNECT ドメイン許可プロキシ (Unix Socket)\nfs_read,fs_list,fs_search / run_check / submit_<port>"]
      AIBox["AI Box (1ベンダー永続HOMEのみ可視・生ネット遮断・プロキシソケット経由APIのみ)"]
      ToolBox["ToolRunner Service (TreeRef + DepsRef + baseTree Diff 入力)\n認証ゼロ・通信完全遮断・RO node_modules"]
      Broker <--> AIBox
      Broker -->|"スナップショット先行 T_snap"| ToolBox
      Engine -->|"公式 T_sealed 検査 (未キャッシュ時)"| ToolBox
    end
  end

  Ext <-->|"GET /runs/:id/events (SSE)\nPOST /gates/:id/answer"| Control
  Control <--> Worker
```

#### `SandboxDriver` の 2 実装と サンドボックス OSS 最終監査結論（追加 npm 依存ゼロ）

第 6 ラウンドにて 5 モデル全員が `@anthropic-ai/sandbox-runtime@0.0.83`（`npm pack` 実コード 9,200 行＋C ソース）、`openai/codex@0.171.0`（`codex-rs/linux-sandbox` & `sandboxing`）、および 15 種超の隔離 OSS（`hakoniwa`, `nsjail`, `landrun`, `nono-ts`, `Syd`, `multikernel/sandlock`, `crun`/`youki`, `gVisor`, `coop`, `BoxLite`, `microsandbox`, `OpenSandbox`, `Daytona`）を独立検証した結果、**5/5 完全一致で「本番 `dependencies` にはサンドボックス npm パッケージを 1 つも入れず（既存の 5 依存を厳守）、OS 標準の `systemd + bwrap`（Mac は `sandbox-exec` / `Lima`）を Effect `@effect/platform-node`（約 280 行）で薄く包み、`srt` と `codex` の優れた防御ロジックのみを設計借用する」** 仕様に確定した。

- **なぜ `@anthropic-ai/sandbox-runtime` (`srt`) を直接依存に入れず「設計借用」に留めるのか（実コード・実機で判明した 5 つの致命傷）**：
  1. **ホスト全公開からのブラックリスト型＋作業木ゴーストファイル汚染**：`--ro-bind / /` 始点であり、未作成 deny パス保護のため**ホスト側作業木に 0 バイトの空 dotfile を物理生成し全並列 Box 終了まで削除を遅延する**ため、`fcktory` の `git write-tree`（`T_snap` / `T_sealed`）スナップショットを汚染する。
  2. **グローバルシングルトン＋`process.cwd()` 縛り**：モジュール変数で単一プロキシ・設定を持ち `SIGINT/SIGTERM` を横取りするため、1 プロセス内で 4 ベンダー AI Box と複数作業木 Tool Box を並列稼働できない。
  3. **Mac 未作成 `/tmp` サブパスの Fail-Open バグ実証**：未作成パスで親 `/tmp` → `/private/tmp` の `realpath` 解決が抜け、`denyWithinAllow` 指定パスへの書込が通るバグを実機で再現確認。さらに読取も `(allow file-read*)` 既定で `~/.ssh` 等が見える。
  4. **Ubuntu 24.04 AppArmor 衝突と `AF_UNIX` 破壊**：同梱 `apply-seccomp` がネスト userns を作るため AppArmor に拒否され、また `AF_UNIX` 一律禁止は空ルート `bwrap` では不要なうえ `ToolRunner` 内のローカルソケットテストを壊す。
  5. **不要肥大（12〜19MB）**：Windows `.exe` 7.5MB・TLS MITM 用 `node-forge`・`zod@3` 等を抱え込む。
- **GCP 東京 VM を `e2-standard-4` から `/dev/kvm` 対応 `n2-standard-4` に変えて microVM 系 OSS（`BoxLite` / `microsandbox` / `coop`）を入れる価値も無し（5/5 一致）**：月額 +30% と L2 ネスト KVM + `virtiofs` の大量小ファイル I/O 劣化に加え、毎週更新される 4 CLI の OCI ゲストイメージ再ビルド負担と `codex` `auth.json` コピー禁止規約との衝突を招くため、現行 `e2` のまま `systemd + bwrap`（0ms `--ro-bind`・ホストページキャッシュ 100% 共有）で運用する方が圧倒的に速く堅牢である。

1. **`LinuxBwrapDriver`（東京 GCP `e2` VM ／ Mac 上の `Lima (vz)` ローカル Linux VM 共通）**：
   - **`systemd-run` 外殻（cgroup v2 制限＆完全回収）**：transient service で `MemoryMax`・`MemorySwapMax=0`・`CPUQuota`・`TasksMax`・`RuntimeMaxSec` と `KillMode=control-group` を適用し、Effect `Scope` 解放時に `setsid` 脱走孫プロセスまで 100% 回収する（※Ubuntu 24.04 AppArmor の `/usr/bin/bwrap` プロファイル遷移を妨げないよう、`systemd-run` 側には `NoNewPrivileges=yes` を付けず `bwrap` 側に委ねる）。
   - **`bwrap` 内殻（空 `--tmpfs /` 完全ホワイトリスト ＋ Pure TS 静的 cBPF `--seccomp <fd>`）**：
     - `bwrap --unshare-all --disable-userns --die-with-parent --new-session --cap-drop ALL --clearenv --seccomp 3` で空ルートから最小 `/usr`・`/etc`・作業木・0ms `--ro-bind` `node_modules` だけをマウントする（ホスト側へのゴースト一時ファイル生成ゼロ）。Tool Box は `--unshare-net` で自動 UP される独立 `127.0.0.1` のみ（並列 `:3124` E2E が衝突ゼロ）。
     - **Pure TS 製 ~160B 古典 BPF（`codex-rs/seccomp.rs` + `srt` から設計借用）**：外部 C バイナリ無しで FD 3 から `socket(AF_VSOCK)`・`io_uring_*`・`request_key`/`keyctl`・`ptrace`/`process_vm_*`・`x32` bit を遮断する（Box 内の通常 `AF_UNIX` は壊さない）。
   - **Box 専用 Unix ソケット Effect `CONNECT` プロキシ（`srt` の `ResolvedAddressGuard` 設計借用）**：
     - `Effect.acquireRelease` で **Box ごとに専用の Unix ソケット 1 本**を発行して AI Box に bind（Box 内では `socat` または 20 行内蔵 Node リレーで `127.0.0.1:3128` へ中継）。ソケット自体がポリシー識別子になるためクライアント自己申告の偽装が不可能。
     - `CONNECT` は **`port 443` かつ正規化済み対象 1 ベンダー FQDN のみ許可** し、`dns.lookup` を 1 回だけ解決して **`node:net.BlockList` でループバック・RFC1918・リンクローカル・クラウド IMDS（`169.254.169.254` & GCP IPv6 `fd20:ce::254`）・自ホスト NIC IP・埋め込み IPv4 をすべて拒否した検証済み IP へ直接 `net.connect` ピン留め**（DNS リバインディング TOCTOU 完全防止）する。
2. **Mac 単独運用（いつでも切り替え可能な 2 モード）**：
   - **Mode A：VM ゼロの Mac ネイティブ（`MacSeatbeltDriver`、`fcktory up --local`）**：OpenAI Codex 由来の **`(deny default)` 読取も含めた完全ホワイトリスト SBPL ＋ `sandbox-exec -D` パラメータ注入** を採用。未作成パスも最深既存親まで `fs.realpathSync.native()` 解決する **`canonicalizeWithMissingTail()`**（raw/canonical 両綴り＋親 unlink 移動禁止）で `/tmp` fail-open を根絶し、通信は `(remote ip "localhost:<proxyPort>")`（128bit `Proxy-Authorization` 必須の Effect プロキシ）のみ許可、SQLite Write には `PRAGMA fullfsync = ON` を適用する（信頼済み自己リポ開発用）。
   - **Mode B：Mac 上の軽量ローカル Linux VM（推奨：OSS 無料の `Lima` + Apple 標準 `Virtualization.framework` (`vz`)、または既存の `OrbStack` Machine）**：`fcktory` 側の追加コード 0 行で、東京 VM と 100% 同じ `LinuxBwrapDriver` をゲスト内 `ext4`（ホスト FS 共有オフ・VM 内個別 CLI ログイン）上で完全再現する本番同等モード。


#### M2 隔離列の追補（2026-12-20、持ち主承認・親スレッド経由）

実装（ブランチ `m2-iso`、設計メモ [design/m2-sandbox.md](./design/m2-sandbox.md)）で、上の設計から次の 4 点を変えた。

1. **Box の起動権限：polkit をやめ、`fck-worker` のユーザー systemd ＋「`fck-worker` として実行する sudo」だけにする。**
   - 決定：Box は `fck-worker`（`loginctl enable-linger`）のユーザー manager の transient unit（`systemd-run --user`）として起こす。`fck-control` に許すのは sudoers の `fck-control ALL=(fck-worker) NOPASSWD: ALL` だけ。
   - 理由：polkit ルールで unit 名を `fck-box-*` に絞る案は成り立たない。絞らずに `manage-units` を許すと、`fck-control` が root 権限の transient unit を起こせて root 相当になる。自分より弱い UID になる権限なら root には届かない。
   - 実測（Lima・Ubuntu 24.04・systemd 255）：`StartTransientUnit` は polkit に `unit` の detail を渡さなかった（`action.lookup("unit")` が `undefined` のときだけ YES にするルールで通った）。ユーザー manager には memory・pids・cpu のコントローラが委譲されており、`MemoryMax`・`TasksMax`・`RuntimeMaxSec`・`KillMode=control-group` が効いた（適合テスト D13〜D16）。`fck-worker` からの sudo・`fck-control` のホーム・システム側の unit 操作は拒否された。Box の中からユーザーバス・`systemd-run --user`・sudo・制御側に届かないことは適合テスト D17 で確かめる。
2. **bwrap の `--die-with-parent` を外す。**
   - 理由：bwrap は信号を中継しない。付けていると、穏当な終了のための SIGTERM で bwrap が死んだ瞬間にコマンドへ SIGKILL が飛ぶ。
   - 実測：外した状態で、ユニット全体へ SIGTERM を送ると、pid 名前空間の init は無視し、コマンドだけが trap して自分で終わった（A7）。取り残しは cgroup と pid 名前空間で回収された（D13）。
3. **Box のルート（空の tmpfs と、そこに bwrap が作るマウント点）を `--remount-ro /` で読み取り専用にする。**
   - 理由：ホストには漏れないが、Box の中で `/` や親ディレクトリに書けると、書込可の場所が spec の宣言より広がる。
   - 実測：外した状態では `touch /planted` などが成功していた（D4）。付けた後は失敗し、`/tmp` と `rw` マウントへの書込は通る（A2・A3）。
4. **Mac の SBPL で、ルート `/` の一覧読み（`file-read*` の `literal "/"`）だけを許す。**
   - 理由：これが無いと dyld が起動できない（`/bin/echo` も SIGABRT）。`file-read-metadata` を全体に許しても起動しなかった。見えるのはルート直下の名前だけで、その下は引き続き拒否される。
   - 実測（macOS 27.2）：許した状態で適合テストが通った。`/Users` の一覧やホームの読取は拒否される（D2・D17）。

あわせて、`/tmp` のような綴りでは Seatbelt の拒否が効かず `/private/tmp` では効くことを別調査（GPT 6.3 Astra）が確かめており、SBPL のパスは `canonicalizeWithMissingTail` で正規化した綴りも必ず載せる。seccomp の fd を bwrap が開けない場合は起動そのものが失敗する（警告だけで続行しない）。

---

### 2. 4 ベンダー利用規約（ToS）適合性と 5 つの機械的ガードレール

5 モデルが 2026-12-18 時点の 4 社一次規約・公式 CLI ドキュメントを照合した結果、OAuth トークンをぶっこ抜いて別クライアントに偽装するサードパーティハーネス（BAN 対象）とは異なり、**未改変の公式ファーストパーティ CLI を本人自身の開発タスクにサブプロセス起動する `fcktory` 方式は個人開発用途で規約適合**と結論づけられた。

#### ベンダー別の公式根拠と固有の注意点
- **Google（`agy`）**：[Antigravity Additional Terms §6](https://antigravity.google/terms) が「未改変 `agy` の ACP 経由ラップ・別ハーネスからの呼び出し・ヘッドレス CLI 利用・MCP/hooks 拡張」を**明文で許可**（万一の規約違反時も影響は Antigravity 利用権に限定され Google アカウント本体には波及しない規定）。※ 全ツールを剥奪して生 LLM 補完 API プロキシとして流用する行為のみ禁止。
- **Anthropic（`claude`）**：Consumer Terms §3 は「明示許可された場合を除く自動化」を禁じる一方、Claude Code 公式ドキュメントが `claude -p`（プログラム実行）と `claude setup-token`（`CLAUDE_CODE_OAUTH_TOKEN`：*"For CI pipelines, scripts..."* 向けのサブスク 1 年トークン）を公式提供し、Legal 文書も本人サブスクでの未改変 Claude Code 利用を妨げない旨を明記。
  - **【重要カナリア監視】**：公式 `headless.md` に「将来リリースで `-p` の既定が `--bare`（サブスク OAuth と hooks を無視し `ANTHROPIC_API_KEY` 必須になるモード）へ変更予定」との予告があるため、**CLI バージョンを厳密ピン留めし、`factory doctor --canary` で更新前にサブスク認証での `-p` 疎通を必ず検証**する。
- **OpenAI（`codex`）**：公式 `noninteractive` / `auth` 文書が信頼済みプライベートランナーでの ChatGPT 認証 `codex exec` を案内。ただし **① 外部第三者の PR が発火しうる公開 OSS リポ CI での個人サブスク利用は明確に NG** であり、**② `auth.json` の別マシンへのファイルコピーは禁止**（ホストごとに `codex login --device-auth` を使う）。重い商用バッチには `authProfile: "api_key"`（`CODEX_API_KEY`）を併用できるよう抽象化しておく。
- **Cognition（`devin`）**：Platform Terms / AUP により自己開発での `devin acp` / `-p` 利用が可能。ただし **① 本番影響アクション前の人間監督**（`fcktory` の Gate / Ship 分離で充足）、**② 認証情報・秘密鍵のアップロード禁止**（封印直後シークレットスキャンで強制）、**③ 競合製品開発への利用禁止条項**（念のため `fcktory` 自身のリポジトリ開発時は配役 `Cast` から `devin` を外せるポリシー設定を用意）を守る。

#### `fcktory` エンジンに組み込む 5 つの規約ガードレール
1. **本人単一オーナー認証の強制**：すべての `SurfaceAdapter` / HTTP API 起動口で OWNER 本人認証を必須とし、外部ユーザーの Issue / PR コメントから無承認で工場が発火する経路を作らない（公開リポで個人サブスク `authProfile` が指定された場合は `doctor` が警告・拒否）。
   - **本人が手元で始めた Run だけの例外**（2026-12-25、持ち主決定）：spec の `policy.startedBy` に `"owner"` と書くと、公開リポでも個人サブスクを使える。この決まりの目的は、他人の Issue / PR や公開リポの CI から本人のサブスクが動くのを防ぐことで、本人が自分のマシンで始めた Run はそれに当たらないため。既定は拒否のままで、`"owner"` ちょうど以外の値も拒否する。宣言は Run の方針として記録に残る。
   - 宣言があっても、環境変数 `CI` か `GITHUB_ACTIONS` が空・`false`・`0` 以外なら、`fcktory run` と `fcktory replay --yes` は何も始めずに拒否する（`run --resume` は記録済みの方針、`replay` は取り込んだケースの方針で判定する）。何も始めない `replay`（`--yes` なし）は見積もりを出す。
2. **「1 ベンダー ＝ 1 アカウント」のスキーマ固定（複数アカウント合算・ローテーションの機械禁止）**：レート制限回避のための複数個人アカウント切り替えは全社で明確な規約違反となるため、`Cast` 設定で同一ベンダーに複数サブスク HOME を登録できない型制約を課す。枠切れ（`429` / `usage_limit`）時は **`resets_at` 時刻までゼロスロット休眠するか、異なるベンダー（例：Claude → Codex / Gemini）または明示 `api_key` プロファイルへ切り替える**。
3. **トークン抽出・プロキシ化・ホスト間認証ファイルコピーの全面禁止**：工場コードは各 CLI の認証ファイルを一切読み取らず、公式バイナリ自身の認証機構（`setup-token` / `--device-auth` / `agy login`）のみを使う。
4. **タスク粒度での委譲**：CLI を「1 トークン補完 API」として悪用せず、設計・実装・監査といった本来のコーディングエージェント単位の役割で呼び出す。
5. **学習オプトアウト / ZDR 設定の保護**：機密リポ（`repoPolicy.requireZdr: true`）では ZDR / 学習オプトアウト確認済みのプロファイルのみ割り当てを許可する。

---

### 3. ヘッドレス UI 配信契約（`effect/http-api` `HttpApiSchema.StreamSse` ＋ 冪等 HTTP `POST`）

UI へのリアルタイム配信技術は、WebSocket でも `effect/rpc` 直公開でもなく、**標準 W3C SSE（下り）＋ 通常の HTTP `POST`（上り）** とし、サーバー側は `effect@4.2.1` 標準の **`effect/http-api`（`HttpApiSchema.StreamSse`）** で実装する（5モデル全員一致・実機検証済）：

1. **公開 HTTP 契約（`FactoryApi` 1 本でサーバー・OpenAPI 3.1・TS 型付きクライアントを同時導出）**：
   - `GET /runs/:id/snapshot` → `{ asOfSeq, state }`（`ReadSql` 読取 TX から最新畳み込み状態 JSON を即返却）
   - `GET /runs/:id/events?after=<seq>&ephemeral=0|1`（または `Last-Event-ID` ヘッダ） → `HttpApiSchema.StreamSse({ events: ..., keepAlive: "15 seconds" })`
   - `GET /events?afterGseq=<gseq>` → 全 Run 横断ダッシュボード用多重化 SSE フィード（ブラウザの HTTP/1.1 ドメインあたり 6 接続制限を回避）
   - `POST /runs`, `POST /gates/:gateId/answer`, `POST /runs/:id/cancel` → `Idempotency-Key` 付きの通常 JSON POST
2. **SSE 仕様だけで「耐久イベント」と「一時チャンク」を綺麗に同居させる仕組み**：
   - **耐久イベント（`events` テーブル保存）**：SSE フレームに **`id: <seq>`** を付けて送出する。
   - **一時イベント（`ephemeral=1` 時のトークン delta や stdout チャンク）**：同じ SSE 接続上で **`id:` フィールドを省略** して送出する（遅いクライアント向けに購読者別 sliding `PubSub` で古い delta をドロップしメモリ肥大を防止）。
   - W3C SSE 仕様により `id:` の無いイベントはブラウザの `Last-Event-ID` を上書きしないため、**瞬断時の自動再接続カーソルは常に「最後に受け取った耐久イベントの `seq`」に保たれ、欠損ゼロで追いつき再開（SRW 起床ベル規約）できる**。
3. **Effect の守備範囲と UI 側の完全な自由度**：
   - サーバー側では配信ロジックを `Stream.Stream` で簡潔に書け、クライアント切断時の DB カーソル・PubSub 購読解除が `Scope` で 100% 保証される。
   - 一方、ワイヤ上は標準 JSON + W3C SSE であるため、**将来作るチャット UI・Canvas UI・ゲーム風 UI には Effect を一切強制しない**（素の `new EventSource(...)` + `fetch` + ゼロ依存 `reduceRun` だけでどのフレームワーク・ゲームエンジンからでも繋がり、もし TypeScript UI や CLI `fcktory watch` で Effect を使いたい場合は同じ `FactoryApi` から `HttpApiClient.make` で型付き `Stream` がそのまま手に入る）。

---

### 4. `fcktory` に追加採用する高 ROI 機能 5 選（実装時期と Effect フル活用マッピング）

5 モデルの独立提案で強く収束した 5 機能について、**「手戻りや枠焼失を防ぐため最初から入れる土台（M1〜M3）」** と **「後半に足す拡張（M4〜M6）」** を明確に分ける。①〜④ は生の Node 標準 API 直呼びや外部ユーティリティを避けて **`effect@4.2.1` 内蔵モジュールを最大限フル採用** し、**⑤ だけは具体的な使用技術を今は固定せず M5〜M6 の実装時に選定する**：

| # | 追加機能 | 実装時期 | 確定した使用技術（Effect モジュール最優先フル活用） |
|---|---|---|---|
| **1** | **本人対話用の「取り置き枠」つきクォータ台帳（`QuotaLedger`）** | **最初から（M2：初回 CLI 接続時）** | **`effect/schema`**（枠イベントデコード）＋ **`effect/sql`**（`@effect/sql-sqlite-node`）＋ **`effect/persistence`**（`RateLimiter`, `CircuitBreaker`）＋ **`PartitionedSemaphore`** ＋ **`DateTime` / `Duration` / `Schedule`**（`TestClock` テスト対応のゼロスロット待機）＋ **`effect/observability`**（`Metric.gauge`） |
| **2** | **AST 影響範囲による決定論リスク階層 Gate ＆ 差分フォーカス ＆ Flaky 検疫** | **前半〜中盤（Flaky 検疫は M2、階層と差分 Gate は M3）** ※Tier 0 無音出荷解禁のみ M4 実績後 | **`Effect.Service` + `Match` + `Schema`** ＋ Flaky 検疫は **`Effect.retry` + `Schedule.recurs(1)`**（初回失敗時のみ同一 `T_snap` 1回再実行）＋ **`effect/process` (`ChildProcess`)** & **`FileSystem` / `Path`** 経由での `git diff T1 T2`・`oxc-parser`・`fallow (--format json)` 連携 |
| **3** | **Git コミットトレーラー / `refs/notes/fcktory` 証跡刻印 ＋ 内蔵 OTel スパン** | **最初から〜中盤（OTel スパンは M1、Git 刻印は M3 `ship` 実装時）** | 生の `node:crypto` は使わず **`effect/crypto`**（SHA-256 ダイジェスト Service）＋ **`effect/encoding`**（Hex/Base64Url）＋ **`effect/process` (`ChildProcess`)** 経由の `git commit-tree` / `git notes` ＋ **`effect/observability`**（`Effect.withSpan` & `Metric`） |
| **4** | **失敗・人間覆し Run の 1 コマンド回帰ケース化（`fcktory capture` / `replay`）** | **中盤（capture 保存は M3 後半、異種配役 A/B replay は M4）** | **`effect/cli`**（コマンド定義）＋ **`FileSystem` / `Path`** ＋ **`effect/schema`**（`case.json` 検証・直列化）＋ **`effect/crypto`**（整合性ハッシュ）＋ **`effect/process`**（専有 bare Git Pin Ref / `git bundle` 操作） |
| **5** | **UI リポジトリ向け視覚差分 `ArtifactRef` オプションレシピ** | **最後（M5〜M6：基盤完成後の任意レシピ）** | **技術未固定（M5〜M6 の実装時に選定）**。現時点では既存の `ArtifactRef`（`Schema`）が画像・URL を受け取れる契約のみ維持する |

1. **クォータ台帳 ＆ 本人対話用の「取り置き枠」つき配役スケジューラ（`QuotaLedger` — M2/M4）**
   - `claude` の `rate_limit_event`（`utilization`, `resetsAt`）や `codex` の枠応答・`429` を `quota.observed` イベントとして SQLite に記録する。`agy` は枠切れの形をまだ見ていないので記録せず、`crash` で終わる。`devin` は対象外。
   - **取り置き枠（Reserve Budget）**：持ち主が日中 Threadbear 等で普段の開発対話に使うサブスク枠を工場が食い潰さないよう、「残枠が N% を切ったら工場側は別ベンダーへ配役シフトまたは `resetsAt` までゼロスロット待機する」閾値を設定でき、各 UI 画面にも 4 社の燃料ゲージとして投影する。
2. **失敗・人間覆し Run の 1 コマンド回帰ケース化（`fcktory capture` / `fcktory replay` — M3/M4）**
   - 失敗した Run や人間が Gate で AI 判定を覆した（`overrules`）Run を、`fcktory capture <runId>` 1 つで「基点 `baseTree` Pin Ref ＋ 入力プロンプト ＋ 期待される決定論検査／判定不変条件」の回帰フィクスチャとして結晶化する。新しいモデルやパイプライン変更時に `fcktory replay --case <id>` で本当に改善したかを定量検証できる。
3. **AST 影響範囲による決定論リスク階層 Gate ＆「前回承認からの差分フォーカス」＆ Flaky 検査検疫（M2/M3）**
   - **決定論リスク階層**：AI の自己申告ではなく、`oxc-parser` と `fallow` と diff マニフェストから変更リスクを決定論分類する（`Tier 0`：文書・テスト・内部閉じた小変更＋全機械証明 pass＋異種モデル審査全一致 → 実績昇格後は無音出荷可＆`git revert` 検知で即自動降格、`Tier 2`：公開 API 変更・lockfile・認証/DB・`protectedPaths`・審査対立 → 必ず Human Gate）。
   - **Gate の差分フォーカス表示**：`amend` や差し戻しで 2 回目に Gate が開いた際、最初から全部読み直さなくて済むよう「前回承認した Tree `T1` から今回 `T2` で変わった差分だけ」を先頭に出す（また `baseTree` を参照する差分検査の `proof_cache` キーには `baseTreeSha` も含めて rebase 後の誤ヒットを防ぐ）。
   - **Flaky 検査の自動検疫**：決定論ツールが `fail` した際、同一 `T_snap` でもう 1 度だけ再実行し、結果が割れた場合は Flaky テストと判定して `inconclusive` へ隔離する（存在しないバグを直そうとして AI がサブスク枠を浪費する事故を防ぐ）。
4. **無菌 Git コミットトレーラー / `refs/notes/fcktory` への証跡刻印 ＋ 内蔵 OTel スパン出力（M3）**
   - `ship` が作成するコミットと PR に `Fcktory-Run` と `Fcktory-Attestations: <digest>` トレーラー（および `refs/notes/fcktory` JSON）を刻印する。万一ローカル SQLite を消しても Git 履歴だけで全証跡と配役の来歴が追跡でき、GitHub Ruleset 側でも工場外からの不正 push を照合できる。また `effect/observability` 標準の `Effect.withSpan` で各工程の待ち時間・実行時間スパンをそのまま計測可能にする。
5. **UI リポジトリ向け視覚差分 `ArtifactRef` オプションレシピ（M5 以降任意利用・技術は実装時に選定）**
   - フロントエンド変更を伴うリポ向けに、変更前後（`baseTree` と `T_sealed`）の画面スクリーンショットや視覚差分を撮影して `gate.opened` の `ArtifactRef`（`kind: "image"` 等）として承認カードに添付できるようにする。具体的なブラウザ撮影・画像比較ツールは現時点では固定せず、M5〜M6 の実装時点であらためて最適な技術を選定する。

---

## `fcktory` 自身の品質ゲート（2026-12-19 改訂：実験 #15 による）

**決定**：機械検査は速く差分だけに絞り、正しさの大部分は「手引き付きの別ベンダー監査」で担保する。

1. **`node scripts/verify.ts` のゲートは 7 つ**：1 依存の固定、2 コメント衛生、3 `effect-tsgo vp check`、4 `vp test`、5 `fallow`、6 mutator、7 `effect-machine check`。fail-fast で、ゲートごとに時間を表示する。起動時に `.node-version` と実行中の Node が一致しなければ即終了する。
2. **モードは 4 つ**：
   - `fast`：1〜5・7（ミューテーションなし）。作業中の常用。
   - `diff [--base <ref>]`：`fast` ＋ `mutator --since <ref>（既定 HEAD） --include-test-changes --scope scope --shared-cache`。`--reporter agent` の `counts` に Survived・NoCoverage・RuntimeError が 1 つでもあれば失敗（RuntimeError だけのときは 1 回だけ再実行し、2 回目で判定）。Timeout は全件モードと同じく検出済みに数え、PASS の行に `Timeout N (counted as detected)` と件数を出す（mutator が 3 倍の時間で再実行したうえでの Timeout は、テストが止まった＝振る舞いの変化に気づいたことを意味する。Stryker の慣例と同じ）。子スレッドが引き渡しの前に使う。
   - 既定（引数なし）：`fast` ＋ 差分ミューテーション。基準は `git merge-base HEAD origin/main`（未 push 分すべて）。親スレッドが push の前に使う。
   - `cold`：マイルストーン締めの基準実行。HEAD を一時的な `git worktree add --detach` に展開し、`pnpm install --frozen-lockfile --offline` のうえで 1〜5・7 ＋ mutator 全件（`--full-dry-run --fail-on-survived`、共有キャッシュなし）。終了後に worktree を消す。
   - **2026-12-24 改訂（#32、持ち主決定）**：マイルストーン締めで終わりを待つ `cold` は、安全の中核（`mutation-core.json`）だけにする。中核の外は `cold --rest` で空いた時間に回し、生き残りは記録する。人が読むだけの説明文（`withDescription`・`makeFilter` の `expected`）の変異は、どのモードでも作らない。理由：全体の `cold` は Mac で約 2 日かかり、時間のほとんどを中核の外（最初の組では 98%）が使っていた（[`review/ledgers/2026-12-24-tidy-survey.md`](./review/ledgers/2026-12-24-tidy-survey.md)）。
   - **2026-12-25 改訂（#32、持ち主決定）**：`cold --rest`（中核の外の全体検査）は廃止した。1 回で約 9,900 件を動かし、生き残り 2,542 件は記録するだけで、直していなかったため。**失うもの**：変えていない古いコード（中核の外）で、試験が気づけなくなっていても分からない。変えた分は `nightly` が見る（定期の `nightly` は同日、週 1 回の `cold` に替えた。下の項）。
   - **2026-12-25 改訂（#33、持ち主の依頼「恒久的にもっと高速化」）**：`cold` は変異を均等に 4 つに分け、借りた機械で同時に回す。前回の記録を使い回し、変更が届く分だけやり直す（1 時間 47 分 → 変更のない日 8 分半、変更のある日 20〜30 分の見込み）。最初からの回（`mutate.sh cold --fresh`、1 時間 5 分）はマイルストーンの締めだけ。定期の間隔は**週 1 回**（持ち主決定）で、`mutate.sh weekly` が借りてから消すまでを行う。毎晩の `nightly` は行わない。**失うもの**：中核の外で変えた分は、定期では見なくなる。
3. **`oracle-gaps` は必須ゲートから外す**。`@tanstack/oracles` のライブラリ（`oracleProperty`）と oracle テストは `vp test` の一部として残す。
4. **mutator は差分だけ**。`--shared-cache` で Git の共通ディレクトリにスナップショットを置き、worktree 間で使い回す。全件はマイルストーン締めの `cold` だけで回す。
5. **監査は手引き付きを標準にする**（[`docs/review/`](./review/README.md)）。作業のまとまりごとに実装とは別のベンダーで行い、指摘は `oracles-evaluate-review` の台帳と RED 先行で処理する。テストが落ちたら `Rerun:` / `Replay:` 行で再現を確かめる。
6. コメント衛生（`scripts/hygiene/comment-hygiene.ts`）は開発ツールとして `scripts/` に置き、ミューテーションの対象（`src/**` のランタイムソース）から外す。

**理由（実験 #15）**：M1 監査で見つかった本物のバグ 7 件を「バグ ＋ テストの削除・期待値の書き換え」として埋め込んだところ、`verify diff`（mutator ＋ `oracle-gaps`）が止めたのは 1 件（S3）だけで、`oracle-gaps` だけが見つけたものは 0 件、所要は約 40 分だった。手引きなしの Codex 監査は 6/7、手引き付き（`challenge-review` ＋ `oracles-review`）は 7/7 を約 12 分で見つけ、どちらも埋め込んでいない main の重大なバグ 6 系統を独立に指摘した。詳細は [`research/2026-12-19-quality-gates/experiment-15.md`](./research/2026-12-19-quality-gates/experiment-15.md)。

---

## 段階ごとの実証ゲート（M0 → M1〜M6：Mac 単独でも東京 VM でも即着手可能）

- **M0a（M1 と並行・手元 Mac ローカル半日・トークン消費ゼロ）**：
  1. **Node.js 26 (`vp` 管理)** + `effect@4.2.1` + `@effect/sql-sqlite-node@4.2.1`（`node:sqlite` Write `FULL` + darwin `fullfsync` / Read `readOnly:true` 分離）+ `@typeonce/effect-machine@0.48.0`（`encodeSnapshot/decodeSnapshot`、`effect-machine check --json`）+ `HttpApiSchema.StreamSse`（SRW 起床ベル・耐久 `id:<seq>` と一時 `id` 無し同居）の単体テスト＆ `@mizchi/mutator` 検証（当初は `oracle-gaps` も併用。2026-12-19 に必須ゲートから外した）。
  2. `McpServer.registerToolSource` で `tools/list` に `outputSchema` が出ず、不正引数時に `-32602` ではなく `isError: false` の `{ accepted: false, errors }` が返り回数上限で `schema_unmet` になることの検証。
  3. 合成イベントによる「Gate `pushback` でキャッシュ素通りしないこと」「二重 `submit`・期限切れ実行が 100% 弾かれること」「全 prefix で `reduceRun` が一致すること」のプロパティテスト。
- **M0b（M2 着手直前・単一 CLI 実機カナリア：手元 Mac `MacSeatbeltDriver` または Linux `LinuxBwrapDriver`）**：
  1. `claude -p`（サブスク非 `--bare` 疎通カナリア含む）での Graceful Seal & Drain、スナップショット先行 `run_check` の `proof_cache` ヒット、作業木外アクセス拒否＋Unix ソケットドメイン許可プロキシ＋封印直後シークレット検査の実測。
  2. `SandboxDriver` 適合テストスイート（範囲外読取・書込拒否、未許可ドメイン通信拒否、子プロセスグループ完全回収、`.git` 非公開差分検査 `vp check` / `oxc-parser` / `fallow --diff-file`）の通過（東京 VM または Mac 上の Lima/OrbStack Linux VM で `systemd + bwrap` も同スイート検証）。
- **M0c（M4 着手直前・残り 3 CLI カナリア）**：
  1. `codex exec`（シェル全無効＋ブローカー `fs_read/fs_list/fs_search` での実装性能確認）、`agy --no-server acp` / `devin --config ... --sandbox acp`（`AcpPermissionFirewall` での `execute` 拒否と `stdin` EOF 終了確認）、および `QuotaLedger` の枠イベント記録確認。（着手前の計画。本番の起動の引数は `design/m4-adapters.md`）
  2. **結果（2026-12-22）**：Box の外で 3 社とも疎通し、シェルの拒否と正常終了を確認した。枠の残量が取れたのは `codex` だけ。`codex` はコードモードを切ると MCP も動かない。詳細は [`research/2026-12-22-m0c-canary.md`](./research/2026-12-22-m0c-canary.md)。
  3. **`devin` は M4 から外す（2026-12-23、持ち主決定）**：持ち主自身があまり使わないことになったため、接続は後回しにする。時期は決めていない。M4 の対象は `claude`・`codex`・`agy` の 3 つ。M0c の実測と ACP の共通部（`agy` と共用）は残し、再開するときの出発点にする。

---

## 採用しないと決めた技術（混入防止リスト）

`docs/tech-stack.md` にあった一覧（2026-12-27 に同ファイルを消したときに移した）。依存の版の一覧は `package.json`、機械で断る分は `.fallowrc.jsonc` の `bannedDependencies` と `scripts/verify.ts` が正。

今後の実装で AI エージェントが誤って追加しないよう、検討のうえ明確に除外した依存を記録する：

| 不採用にした技術・パッケージ | 除外した理由 |
|---|---|
| **`fcktory` 自身のランタイムとしての Bun（`@effect/platform-bun` / `@effect/sql-sqlite-bun` / `bun test` 二刀流）** | `Vite Plus (vp)` 全面採用後、Node.js 26 内蔵 `node:sqlite` が C++ アドオンゼロで同等性能・OS 間同一 SQLite `3.54.1` を提供でき、Bun 併用によるパッケージ分割・テストランナー二刀流（`vp test` vs `bun test`）・`vitest/node` 非互換を 100% 撤廃できるため（※対象リポが Bun を使う場合に `ToolRunner` 内で `bun` を呼ぶのは可） |
| **別ボリュームの XFS (`reflink=1`) 切り出し ＆ 手書き `cgroupfs` 直接操作** | `node_modules` を `bwrap --ro-bind`（0ms）するため標準 `ext4` 単一ディスク（必要時のみカーネル標準 rootless `OverlayFS`）で十分高速であり、cgroup 管理と孫プロセス回収は `systemd`（`Delegate=yes` / `systemd-run`）に任せる方が堅牢で保守コストが低いため |
| **UI 配信用の常時 WebSocket や `effect/rpc` 直公開** | 工場の通信は 99.9% が下りイベント配信＋稀な冪等コマンドであり、標準 SSE + HTTP POST の方が `Last-Event-ID` 自動再接続・プロキシ透過・HTTP/2 多重化・非 Effect UI との疎結合性のすべてで優れるため |
| **OAuth トークン抽出・プロキシ化・同一ベンダー複数個人アカウントのローテーション** | 4 ベンダーの利用規約違反（アカウント停止リスク）に直結するため全面禁止。必ず未改変の公式 CLI を 1 ベンダー 1 アカウントで起動し、枠枯渇時は `QuotaLedger` でリセット時刻待機または異種ベンダー／API キー枠へ切り替える |
| **Temporal / Restate / Inngest / Mastra / LangGraph / `effect/workflow`** | ワークフロー関数先頭からの決定論リプレイモデルが作業木書き換え副作用と衝突し、SQLite `events` との二重・三重状態管理になるため |
| **npm `@effect/workflow` (`0.19.x`) / `@effect/schema` (`0.75.x`) / `better-sqlite3`** | 旧 Effect v3 時代の別パッケージ（Effect v4 非互換）、および Node 26 内蔵 `node:sqlite` により不要となった C++ ネイティブアドオンのため |
| **`effect/eventlog`** | 暗号化 CRDT クライアント同期用ジャーナルであり、単調連番 `seq` によるマルチビュー SSE 配信には不向きなため |
| **`jsonrepair`** | `max_tokens` で途中切断されたレビュー指摘 JSON の配列括弧を勝手に閉じて「指摘漏れのままスキーマ合格」を引き起こす危険があるため |
| **`cligent` / `@sublang/cligent` / `vercel-labs/portless`** | `agy`/`devin` 非対応、および固定 TCP ポート分離不能（Linux `bwrap --unshare-net`＋Mac `exclusiveResources` で解決）のため |
| **Turso（`@tursodatabase/database`）** | 単一ライター連番 `seq` 設計では MVCC 並列書込の恩恵がなく、本家 C 製 SQLite（`node:sqlite` 内蔵 `3.54.1`）の方が耐久性実績・ゼロネイティブ依存で圧倒的に優れるため |
| **Docker / Podman / `apple/container` コンテナの毎回起動** | 4 CLI＋検証ツール群入り OCI イメージの毎週ビルド保守が重く、`apple/container` は独自 PID 1（`vminitd`）のため `systemd` 非互換かつ `virtiofs` 越しの大量ファイル I/O 税がかかるため（Mac で VM 隔離が欲しい場合は `Lima (vz)` の通常 Ubuntu VM 1 台の方がシンプルで速い） |
| **`Nub` (`nubjs.com`)** | Node バージョン管理・パッケージ管理・スクリプト実行が既に `Vite Plus (vp)` と丸かぶりする一方、`vp` の決定打（型情報付き Oxlint + `@effect/tsgo` + Vitest 統合）は持たないため。また Node 26 標準の型消去 `.ts` 実行で Effect は 100% 動作し、Nub の `.env` 自動読込はセキュリティ境界上むしろ邪魔になるため |
| **`scriptc` (`vercel-labs/scriptc`) / `tsn`（TS → ネイティブ実行ファイルコンパイラ）** | `tsn` は静的 TS サブセット専用で `effect@4.2.1` をコンパイルできず、`scriptc` も複雑な npm 依存（`effect` 等）が組み込み QuickJS 等の Dynamic Tier にフォールバックして V8 JIT より遅くなり、さらに動的 `import("./pipeline.ts")` や `node:sqlite` と衝突するためエンジン本体には不採用（※将来依存ゼロ・数十行の極小 Landlock 起動ラッパー単体バイナリ等を書く用途に限り検討余地あり） |
| **`@anthropic-ai/sandbox-runtime` (`srt`、`0.0.83`) の npm 依存導入** | 5 モデル実ソース精読＆Mac 実測で判明した 5 つの構造的不適合のため本番依存からは除外（設計知見のみ借用）：① Linux/Mac とも全ホスト読取許可からのブラックリスト型（`--ro-bind / /` / `(allow file-read*)`）であり、未作成 deny 保護のために**実ホスト作業木へ 0B ゴーストファイルを物理作成して `git write-tree` (`T_snap`) を汚染**する、② グローバルシングルトン＋`process.cwd()` 固定で複数ベンダー・複数作業木の並列 Box 起動が不能、③ 同梱 `apply-seccomp` のネスト userns が Ubuntu 24.04 AppArmor と衝突し正当な `AF_UNIX` も壊す、④ Mac 未作成 `/tmp/...` サブパスの `denyWithinAllow` が素通りする fail-open バグを実証、⑤ Windows `.exe` 7.5MB・`node-forge`（MITM 用）・`zod@3` 等の過剰依存（12〜19MB）を引き込むため |
| **`hakoniwa` / `nsjail` / `crun` 直叩き / `nono-ts`** | `hakoniwa`（CLI GPL-3.0・単独メンテナ・`lo` DOWN）と `nsjail` は Ubuntu 公式 `apt` 未収録で自前ビルド保守が必要。`crun` 直叩きは一時 `rootfs` ディレクトリ＋数百行 `config.json`＋状態掃除＋`uid=0` 回避が `bwrap` より煩雑。`nono-ts@0.3.0` は本番 `dependencies` に `mintlify` が混入し未成熟なため |
| **`OpenSandbox` / `Trail of Bits coop` / `BoxLite` / `microsandbox` / `Daytona`・`Syd`・`sandlock`・`gVisor`** | microVM 系 OSS は Linux で `/dev/kvm` 必須（GCP `e2` 非対応、`n2` 変更も +30% コスト・`virtiofs` I/O 税・4 CLI イメージ毎週再ビルド・`codex` `auth.json` コピー禁止規約との衝突で不合理、`Daytona` はアーカイブ済）。`Syd`・`multikernel/sandlock`（`seccomp-unotify` が V8 `mmap`/`mprotect` と衝突）・`gVisor` は数万ファイル I/O 税が大きいため |

## 対象リポに付けられる検査：arbitre

- **`arbitre`（`3.1.0` 固定、MIT、Rust 製の単体バイナリ。旧 `jactionlint`）**（GitHub Actions の workflow の構文・式・スクリプト注入の検査。`.github/workflows` のある対象リポだけに付ける。fcktory 自身には workflow がないので `verify` には入れない）
  - 入れ方：`scripts/checks/install-arbitre.sh <dir>`（SHA-256 を照合し、`arbitre` と `arbitre-check` を並べて置く）。
  - spec の `toolchain`：`mounts` に `<dir>`、`commands` に `arbitre-check` と `arbitre` の両方（両方の中身が指紋に入る）。
  - step：`command: ["arbitre-check"]`、`exitCodePortMap: { "0": "pass", "1": "fail" }`。ほかの終了コード（workflow がない、設定が読めない等）は合格にしない。`default` で `pass` に写さない。
  - 規則は `correctness` に固定。対象リポの設定・ignore コメント・baseline は、検査される AI が書き換えられるので使わない。`arbitre run`・`update`・`--online`・`--fix` は使わない。
  - Box に `shellcheck` がないので、`run:` の中のシェルの検査は行わない。
