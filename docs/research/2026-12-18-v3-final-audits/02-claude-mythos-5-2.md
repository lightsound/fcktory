# fcktory v3 最終設計監査レポート（Claude Mythos 5.2 / 2026-12-18）

- 監査対象: `docs/technical-decisions.md`（v3）、`docs/architecture-blueprint.md`、`README.md`
- 独立性: `docs/research/` 配下の他モデル個別レポート（`01`〜`05`）と、scratch 内の他モデル最終レビューは開いていない。
- 方法: 3 文書の精読、手元 Mac の 4 CLI の `--help`、`npm view`、npm tarball のソース読み、公開ドキュメント（Claude Code hooks）の照合。リポジトリ編集・git 操作・VM への SSH・CLI 認証操作・モデルを呼ぶ実行はしていない。

---

## 0. 総合判定：CONDITIONAL GO

**M0（実証）と M1 のうち「イベント正本・`reduceRun`」は着手してよい。M1 の `GraphIR` 型確定、M2 の提出・封印、M3 の Gate／Ship は、下の条件を設計書に反映してから着手すべき。**

理由は 3 つある。

1. **土台の選択は正しい。** 「TypeScript 原稿 → 静的 `GraphIR` → SQLite `events` 単一正本 → 純粋 `reduceRun`」と「AI から実行能力を奪わず、実行の中身だけ無認証の箱へ逃がす」の 2 本柱に、今回の照合で崩れる点は見つからなかった。パッケージの版・API 名・CLI の引数順の主張もほぼ実物と一致した（§1）。
2. **ただし Human Gate の意味論が v3 に存在しない。** `technical-decisions.md` は 3 周のレビューで隔離と証跡を厚くしたが、`pushback`・`amend`・N 択が `GraphIR`・`loop`・`step_cache`・承認束縛とどう噛み合うかは 1 行も決まっていない。ブループリント側の記述どおりに実装すると、少なくとも 4 つの具体的なバグになる（§3 の H2・H3）。
3. **「生シェル封鎖」は 4 CLI のうち 2 つで未達、残り 2 つも穴がある。** `agy` と `devin` の `--sandbox` は端末を「制限」するだけで「除去」しない。`claude` のコマンドラインには権限モードとファイルツールの閉じ込めが無い。`codex` は 224 個の機能フラグに対する拒否リスト方式である（§3 の H4）。

着手条件（どの段階の前に直すか）:

| 段階 | 着手前に設計書へ反映する条件 |
|---|---|
| M1（IR 型確定）の前 | H1（原稿層と IR 層の二層化）、H2（Gate を「ラベル付き continue ＋ carry」で表現、`step_cache` の分解、ループ予算の定義）、M7（イベント一覧・`Seg`・用語の不整合解消） |
| M2 の前 | H4（シェル封鎖の主境界を OS 側に移す、CLI 版固定）、H5（提出後の終了プロトコル）、H6（`McpServer` の入力検証の罠）、M1（証跡モデル） |
| M3 の前 | H3（承認と機械証跡の束縛を分ける、`amend` の束縛）、M2（検査設定の自己弱体化）、M5（`ship` の冪等性） |

---

## 1. 実機・一次情報で確認できたこと

### 1-1. 設計書の主張と一致したもの

| 主張 | 確認方法 | 結果 |
|---|---|---|
| `effect@4.2.1`、`@effect/sql-sqlite-bun@4.2.1`、`@effect/platform-bun@4.2.1` が最新 | `npm view` | 一致。`latest` は 3 つとも `4.2.1` |
| `effect` に `effect/unstable/*` サブパスは無く、`./ai` `./cluster` `./eventlog` `./process` `./rpc` `./sql` `./workflow` がある | tarball の `package.json` `exports` | 一致 |
| `Schema.Literals([...])`（配列引数）、`Schema.Codec`、`Schema.decodeUnknownResult`、`onExcessProperty: "error"` | `src/Schema.ts`、`src/SchemaAST.ts` | 一致 |
| `McpServer` は成功スキーマのルートが `type: "string"` なら `outputSchema` と `structuredContent` を出さない | `src/ai/McpServer.ts` 3418〜3420 行、3576 行 | 一致 |
| `@effect/sql-sqlite-bun` は `Semaphore.make(1)` と `BEGIN IMMEDIATE` | `src/SqliteClient.ts` 270 行、284 行 | 一致 |
| `@typeonce/effect-machine@0.48.0` の `peerDependencies` は `effect ^4.0.0`、`Machine.toStep(machine, { self })` が存在 | `npm view`、`src/Machine.ts` 8389 行・8447 行 | 一致 |
| `effect-machine` が `effect/cluster`・`effect/rpc` を import | tarball の grep | 一致。`src/unstable` の外（コア側）でも `effect/cluster` 17 箇所、`effect/rpc` 5 箇所、`effect/workflow/DurableClock`・`effect/sql/*` 各 1 箇所 |
| `effect-machine` CLI は Node `>=22.22` | devtools の `engines` | 一致（`>=22.22.0`） |
| `agy acp --no-server` は失敗、`agy --no-server acp` は成功 | `--help` 付きで解析のみ実行 | 一致（exit 1 ／ exit 0） |
| `devin acp --config` `devin acp --sandbox` は失敗 | 同上 | 一致（どちらも exit 2、`unexpected argument`） |
| `codex` の `--no-daemon`、`-a never`、`--disable <FEATURE>`、`--output-schema` | `codex --help`、`codex exec --help` | 存在する |
| `shell_tool` `hooks` `shell_snapshot` `apps` `plugins` `browser_use` `computer_use` が機能フラグとして存在 | `codex features list` | 7 つとも `stable` `true` |
| `claude` の `--tools` `--disallowedTools` `--mcp-config` `--strict-mcp-config` `--setting-sources` `--json-schema` | `claude --help`（2.1.352） | 存在する |
| `@agentclientprotocol/sdk@2.15.0`、`claude-agent-acp@0.118.1`、`codex-acp@2.16.1`、`@anthropic-ai/sandbox-runtime@0.0.83`、`@sublang/cligent@0.41.0` | `npm view` | 版はすべて一致 |
| `fallow --diff-file` | `fallow@3.59.0` tarball の CLI リファレンス | オプションの記載あり |

### 1-2. 設計書と食い違った、または設計書に無い事実

| # | 事実 | 影響する箇所 |
|---|---|---|
| F1 | `claude --restricted`（2.1.352 の help）は「コマンド実行系ツールと WebFetch を外す／user・project・local の設定ファイルを無視／**ファイルツールを作業ディレクトリに閉じ込める**／`bypassPermissions` を拒否／設定・git・ツール設定ファイルへの書き込みは人か**設定済みの権限ハンドラ**だけが承認できる」。help に `CLAUDE.md` 無効化の記述は無い（それは `--bare` と `--safe-mode`）。 | 論点 2 の「`--restricted` 不採用」の根拠。H4 参照 |
| F2 | `claude` の権限モードは `acceptEdits` `auto` `bypassPermissions` `manual` `dontAsk` `plan`。`--permission-prompts none` で「聞く必要があるものは自動拒否」にできる。v3 のコマンドラインには権限モードの指定が無い。 | H4 |
| F3 | `devin --sandbox` の説明は「[Research Preview] Sandbox exec-tool processes」。exec ツールを消すのではなく包むだけ。`agy --sandbox` も「terminal restrictions enabled」。 | H4 |
| F4 | `codex features list` は 224 行。既定で `true` のものが約 75 個あり、v3 の `--disable` 一覧に無いものに `unified_exec` `unified_exec_tty` `multi_agent` `code_mode_host` `image_generation` `browser_use_external` `browser_use_full_cdp_access` `in_app_browser` `in_app_local_automation` `remote_plugin` `skill_mcp_dependency_install` `workspace_dependencies` `worktrees` などがある。 | H4 |
| F5 | v3 の `codex` コマンドラインに `-s`（サンドボックス方針）が無い。 | H4 |
| F6 | `McpServer` は、ツールの**パラメータスキーマ検証に落ちると JSON-RPC の `InvalidParams` エラーを返す**（`src/ai/McpServer.ts` 3543〜3545 行付近、`origin === "parameters"`）。ハンドラには到達しない。 | H6 |
| F7 | `McpServer.registerToolkit` には `content` マッパーという公式の逃げ道がある。「Mapped tools omit `outputSchema`」と明記されている。 | S8 |
| F8 | `@agentclientprotocol/sdk@2.15.0` の `peerDependencies` に `@modelcontextprotocol/server ^2.4.0` と `zod` がある。つまり公式 MCP サーバー SDK は ACP SDK を入れた時点で依存に入る。 | S8 |
| F9 | ACP SDK に `session/cancel` と停止理由 `"cancelled"` がある。 | H5 |
| F10 | Claude Code の hooks は `PostToolUse` で `{ "continue": false, "stopReason": "..." }` を返すとその場で止まる（公式ドキュメント 1157〜1168 行）。hook の種類に `http` と `mcp_tool` があり、`command` はシェルを介さない exec 形式も取れる。 | H5 |
| F11 | `effect-machine@0.48.0` と devtools の `devDependencies` は `effect 4.1.5`。作者側のビルドとテストは 4.1.5 に対して行われている。devtools の `dependencies` は `@effect/platform-node ^4.0.0`、`vite ^8.1.5` などキャレット指定。 | M11 |
| F12 | `@effect/sql-sqlite-bun` の `Semaphore(1)` は接続の取得全体にかかる。`src/SqliteClient.ts` の doc コメントに「Streaming queries are not implemented」「明示トランザクションは読むだけでも書き込みロックを取る」とある。 | M4 |
| F13 | Stryker の Bun 用ランナーは公式に無い。npm にあるのはコミュニティ製 `@hughescr/stryker-bun-runner@1.8.3` のみ。 | M13 |

### 1-3. 今回確認できなかったこと

- Linux 側の主張すべて（`bwrap`、AppArmor、XFS reflink、`cgroup`）。この Mac に `bwrap` は無く、VM には入っていない。
- 4 CLI が実際にモデルを呼んだときの挙動（MCP 経由の編集→提出、シェルが本当に呼べないこと）。クォータと認証状態に触れないため実行していない。
- `codex` の `--disable shell_tool` が `unified_exec` 系の登録も止めるという主張（Rust ソース `spec_plan.rs` は読んでいない）。
- `codex exec` の既定サンドボックス方針が何か（help に既定値の記載が無い）。
- `agy`・`devin` の ACP ハンドシェイクと `mcpCapabilities`。

---

## 2. 二文書間の不整合（重点 1）

実装者（AI を含む）がどちらを正とするか迷う箇所を、影響の大きい順に並べる。

| # | ブループリント | technical-decisions v3 | 判定 |
|---|---|---|---|
| D1 | `StepDef` が `run: (input, ctx) => Effect`、`input: Schema.Schema<In>`、`ports: PortSchemas`（Schema 実体）を持つ。`map` は `keyBy: (item) => string`。 | 不変条件①「Step 定義に JS クロージャや `Schema` インスタンスを持たせず、`executorId` / `schemaId` / `keySelectorId` とプレーン設定だけ」 | **正面衝突**。H1 |
| D2 | 不変条件 #7「Tree SHA 束縛」、Ship「Tree SHA 証跡一致検証」、`machineProofs.treeSha`、`ArtifactRef.subjectTreeSha`、`gate.opened.bindsTo` | 不変条件⑥「単一 Tree SHA ではなく `SubjectDigest`」 | ブループリントが v3 に追随していない。H3 |
| D3 | 不変条件 #8「`secrets` 宣言は `tool` / `ship` のみ可」 | 「任意コマンドに `secrets` を渡す設計は廃止」、型は `capabilities?: ["github_ship"]` | 矛盾。v3 を正とし #8 を書き換える |
| D4 | 不変条件 #8「`.git` / `.claude` 等の Read-Only マスク」 | 「作業ディレクトリ内に `.git` を最初から配置しない」 | 強さが違う。RO マスクだと `.git/config` を読める。v3 を正とする |
| D5 | 不変条件 #3「コミットした直後に PubSub へ流す」 | 「PubSub は起床ベル、実データは常に SQLite から」 | #3 の文言が旧設計のまま |
| D6 | `GET /events?after=&channels=...`（チャネル選択） | 「ビュー別フィルタで `seq` に穴を開けず全件配信」 | `channels` が耐久イベントに効くのか一時イベントだけか未定義 |
| D7 | `PortResult.machineProofs` を Step の戻り値に含める | 「公式証跡はエンジン専属の検査器だけが発行」 | 型の上では Step が証跡を自己申告できてしまう。M1 |
| D8 | 耐久イベント一覧に `exec.sealing` / `exec.sealed`、`proof.issued`、`lease.*`、`checkpoint.created`、`ship.*`、`gate` の pushback/amend 区別が無い | `Sealing` 状態、`lease.released`、チェックポイント、Drain を規定 | v3 の状態がイベントとして表現されていない。`reduceRun` が描けない |
| D9 | `FailureKind` に `lease_lost`、`worker_lost`、`drained`、`policy_violation` が無い | Lease 失効、Drain、フォールバックによる独立性違反を規定 | 列挙が閉じていない |
| D10 | M1 の記述は `scope: PathSeg[]` | 型名は `Seg` | 名前の揺れ |
| D11 | 合成プリミティブは 7 個で `call` は無い（`council` 等は普通の TS 高階関数） | `Seg` に `kind: "call"` があり、論点 5 の題に「入れ子サブパイプライン」 | `call` を作る構文が存在しない。S10 |
| D12 | 「6 マイルストーン」と書いて M0〜M6 の 7 行 | 「M0 実証ゲート（6 段階）」 | 数え方の不一致 |
| D13 | M0 は「半日」で 3 項目 | M0 は 6 段階（Linux XFS、別 Worker 復元、4 CLI 隔離を含む） | 半日では終わらない。3〜5 日が現実的 |
| D14 | M4 の行に `map` が無い | 「`map` 実行器は M4」 | 行の書き漏れ |
| D15 | アンチパターン #3「1 回再要求 → `schema_unmet`」 | 「最大 3 回失敗で `schema_unmet`」 | 「提出なしで終了」と「提出したが不正」の 2 つの回数を別名で定義すべき |
| D16 | DB のテーブルは `events / step_cache / gates / blobs / snapshots / scores` | `executions`（`UPDATE executions SET state='sealing'`）、`outbox`、Lease を使う | `executions` は「同一トランザクションで更新する投影」であり、`exec.sealing` イベントを必ず同時追記する、と明記が必要。さもないと「正本は `events` のみ」と衝突する |
| D17 | — | 冒頭の表では `SubjectDigest` が 6 要素、論点 1 ⑥では 8 要素（`baseRef`・`action` が増える） | v3 内部の不一致 |
| D18 | — | 論点 4「4 つのアーキテクチャ規律」の番号が 1・3・4 で、2 が欠番。見出しに「v2 確定設計」「v2 で確定した」が残る | 文書の体裁崩れ。どこまでが v3 か読み取りにくい |
| D19 | 推奨アーキテクチャ図のコンビネータは `seq / par / on / loop / shadow` の 5 個 | 7 個 | 図の書き漏れ |

---

## 3. v3 に残っている問題（重大度順）

### H1【高・M1 を止める】原稿層と IR 層が分かれておらず、パイプライン定義の置き場所が決まっていない

D1 のとおり、ブループリントの `StepDef` はクロージャと `Schema` 実体を持ち、v3 はそれを禁じている。どちらも正しいことを言っているが、**二層に分けるという一文が無い**。

- 原稿層（Authoring）: `StepDef`。クロージャと `Schema` 実体を持ってよい。エンジンのビルドに含まれる信頼済みコード。
- IR 層: `GraphIR` のノードは `{ executorId, executorDigest, schemaIds, config }` だけ。

決めるべきことが 2 つある。

1. **パイプライン定義はどこに住むか。** v3 は「候補 PR 内の TS を Control Plane が import するのは厳禁」と言うが、では対象リポ固有のパイプラインをどう書くかが無い。候補は「fcktory 本体か専用 ops リポの、信頼済み base SHA からだけ読む」。この SHA を `policyDigest` に含める。
2. **`StepDef.version` を手書きにしない。** 手書きの版文字列は更新忘れでキャッシュが腐る。`executorDigest`（実装コードの内容ハッシュ）から機械的に導出する。

### H2【高・M1〜M3 を止める】Human Gate の `pushback`・`amend`・N 択が IR に落ちていない

ブループリントは「承認・微修正続行・上流差し戻し」を UI の機能として書き、v3 は Gate について「`par` / `map` 内部では静的エラー」としか書いていない。このまま実装すると次の 4 つが起きる。

**(a) `pushback` したのに `step_cache` がヒットして素通りする。**
上流の `design` ステップに差し戻しても、入力（タスク仕様）が前回と同じなら内容アドレスのキャッシュキーは同じで、前回の出力がそのまま返る。同じ成果物で同じ Gate がまた開く。

**(b) ループ予算を使い切った後の差し戻しが即 `onExhausted` になる。**
ブループリントの `loop` は「Run 中カウンタ非リセット」。AI の修正ループが 5/5 まで回ってから人間 Gate に来た場合、人間が差し戻した瞬間に上限超過になる。一方 `Seg` の `loop` は `entry` と `iteration` を持ち、再突入ごとに数え直す形をしている。2 つの記述が逆を向いている。

**(c) `amend`（微修正メモ付き承認）は承認束縛を必ず破る。**
承認時点の木は `T1`、メモに従って AI が直した後の木は `T2`。承認は `T1` に束縛されているので、`T2` を出荷するには承認が無い。「Tree SHA 束縛」と「微修正付き承認」は、定義を足さない限り両立しない。

**(d) N 択の「N」が実行時に決まる場合、ポートにできない。**
不変条件 #2 は「分岐は人間の選択肢 ID で決まる」と書くが、設計コンペの候補数は `map` の結果で決まる。ポートは静的でなければ `doctor` が検査できない。

**任意ノードへのジャンプについて。** 差し戻し先を実行時に自由に選べる形にすると、`GraphIR` の「閉路は必ず上限付き `loop` を通る」という保証が壊れる。これは許してはいけない。

**提案：新しいプリミティブは足さず、既存の `loop` と `on` だけで表現する。**

1. **`pushback` は「外側のループへのラベル付き `continue`」である。** Gate は普通の Step で、差し戻しは Gate の出力ポートの 1 つ。そのポートを、Gate を内側に含む `loop` の `repeatOn` に書く。差し戻せる先は「Gate を囲んでいるループの先頭」だけになり、すべて静的に列挙される。
2. **戻り辺はデータを運ぶ（carry）。** `repeatOn` に来たポートの出力（差し戻しメモ、指摘一覧）と、原因イベントの `seq` を、次の周回の入力に含める。これで入力ダイジェストが必ず変わり、キャッシュは自然に外れる。「キャッシュ無効化」という特別な仕組みは要らない。メモが空でも `causeSeq` が違うので再生成される。イベントログに記録された値なので再生時も決定的である。
3. **制御はポート（静的）、選択内容はデータ（動的）。** Gate のポートは `approve` `amend` `redo_impl` `redo_design` `reject` のように固定し、「どの候補を選んだか」は `approve` の出力 `{ selectedKey }` に入れる。
4. **`amend` は承認ではなく「条件付き続行」と定義する。** 既定は「修正後に差分 `T1→T2` だけを見せて Gate を開き直す」。Gate の方針で `amend: "auto_if_checks_pass"` を選んだ場合に限り、機械検査の合格で自動続行する。どちらの場合も最終承認は `T2` に束縛される。
5. **予算を 3 つに分ける。** `max` は 1 回の突入あたりの自動周回数。`humanMax` は人間起因の周回数（使い切ったら Gate の選択肢から差し戻しを消す）。Run 全体のトークン・時間予算が総量の歯止め。「Run 中カウンタ非リセット」は削除する。`stallFingerprints` は同一突入の中だけで数える。

```ts
// Gate：制御＝静的ポート、選択内容＝データ
const finalGate = step({
  id: "final_gate", kind: "gate", station: "control_tower",
  ports: {
    approve:     Schema.Struct({ selectedKey: Schema.NullOr(Schema.String) }),
    amend:       Schema.Struct({ note: Schema.String }),
    redo_impl:   Schema.Struct({ note: Schema.String }),
    redo_design: Schema.Struct({ note: Schema.String }),
    reject:      Schema.Struct({ reason: Schema.String }),
  },
});

// pushback ＝ 囲んでいる loop への continue。内側で拾わないポートは外へ抜ける
const pipeline =
  loop({ id: "design", max: 1, humanMax: 3 },
    seq(
      design,
      loop({ id: "impl", max: 5, humanMax: 3, stallFingerprints: 2 },
        seq(implement, check, review, finalGate),
        { repeatOn: ["check.fail", "review.fail", "final_gate.amend", "final_gate.redo_impl"] }),
    ),
    { repeatOn: ["final_gate.redo_design"] });

// ループ本体が受け取る入力（carry は戻り辺が運ぶデータ）
type LoopInput<In, Carry> = {
  readonly input: In;
  readonly carry: null | { readonly fromPort: string; readonly payload: Carry; readonly causeSeq: number };
};
```

`reduceRun` 側の決まりも足す。ノード状態は `execId` をキーに持ち、Canvas は「ノードごとの最新周回」を表示する。差し戻し時に同じスコープでまだ走っている `shadow` は取り消すか、古いスコープのタグを付けたまま終わらせるかを決める（どちらでも本編に影響しないが、未定義だと「実行中」のまま残る）。

### H3【高・M3 を止める】単一の `SubjectDigest` では人間の承認と機械の証跡を同時に束縛できない

`SubjectDigest = hash(repoId, baseRef, baseOid, sourceTree, combinedTree, policyDigest, evidenceDigest, action)` を「Gate 承認にも `ship` にも使う」と書いてあるが、次の 3 点で成り立たない。

1. **途中の Gate（設計案の選択など）には `combinedTree` も `evidenceDigest` も無い。**
2. **`evidenceDigest` が循環する。** 人間の承認は `ship` にとっての証跡の一部である。承認自体を `evidenceDigest` 込みのハッシュに束縛すると、承認が自分自身を含むことになる。
3. **ハッシュは部分一致を判定できない。** `main` が進んで `combinedTree` が変わったとき、v3 は「機械の結合木再検査を通す」と言う。つまり人間の承認は生かし、機械証跡だけやり直したい。1 個のハッシュにまとめるとこれが区別できず、全部無効になるか、黙って通すかの二択になる。

**提案：1 個のハッシュをやめ、主張ごとに対象を持つ「証明書（Attestation）」の集合にする。**

```ts
type Attestation =
  | { kind: "human_approval"; gateId: string; option: string;
      sourceTree: string; policyDigest: string; answeredBy: string; seq: number }
  | { kind: "machine_proof"; checkId: string; checkSpecDigest: string;
      toolchainDigest: string; tree: string; status: "pass"; seq: number };

// ship の可否は「証明書の集合に対する純粋関数」
// 人間は sourceTree（人間が読める差分）を承認し、機械は combinedTree（実際にマージされる木）を検査する
declare const shipPolicy: (
  atts: ReadonlyArray<Attestation>,
  subject: { sourceTree: string; combinedTree: string; baseOid: string; policyDigest: string },
) => "allow" | { recheck: "combinedTree" } | { reapprove: "sourceTree" };
```

さらに単純にするなら GitHub の仕組みに乗る（S7）。

### H4【高・M2 を止める】「生シェル封鎖」が 4 CLI で成立していない

v3 の「特権分離」は「AI Box ではモデルがコマンドを実行できない」ことが前提である。AI Box は自分のベンダーの OAuth トークンと外向き通信を持つので、そこでシェルが動けばトークンは読める。CLI ごとに見ると次のとおり。

| CLI | v3 の指定 | 問題 |
|---|---|---|
| `agy` | `--sandbox` と OS サンドボックス併用 | F3。端末ツールは残る。封鎖手段が書かれていない |
| `devin` | `--sandbox`、`--process-model in-process` | F3。exec ツールは残る。Research Preview |
| `codex` | `--disable` を 7 個 | F4。拒否リスト方式で、既定で有効な機能が約 75 個。CLI の更新で新機能が既定有効になれば黙って穴が開く。F5 のとおり `-s` も無い。`CODEX_HOME/config.toml` に実行ごとのポートとトークンを書く設計は、同じ永続ホームを共有する並列実行で競合する（`-c mcp_servers.fcktory.url=...` の実行ごと上書きにすべき） |
| `claude` | `--tools "Read,Edit,Write,Glob,Grep"` ほか | F2。権限モードが無いとヘッドレスでは編集が通らないか、`bypassPermissions` にすると **Read で自分の `.credentials.json` を読め、Write でベンダー永続ホームに書ける**。ファイルツールの閉じ込めが無い |

`claude` について補足する。v1 が `--restricted` を捨てた主な理由は「Bash を奪うと内側ループが死ぬ」だった。しかし v3 は Bash を自分で外し、MCP の `run_check` で置き換えている。**v3 自身の設計が、`--restricted` を捨てた理由を消している。** F1 のとおり現行の `--restricted` は「ファイルツールを作業ディレクトリに閉じ込める」「設定・git・ツール設定ファイルへの書き込みは権限ハンドラが承認」を提供し、これは v3 が手作業で組もうとしている境界そのものである。`--restricted --tools "Read,Edit,Write,Glob,Grep" --strict-mcp-config --mcp-config <broker.json> --permission-mode dontAsk` ＋権限ハンドラをブローカーに向ける構成を、M0 で再評価すべきである（「ツール設定ファイル」が `package.json` を含むか、ハンドラ経由で通せるかは実機で確認が要る）。

もう 1 つ、設計書に無いのが **CLI 自体の版固定**である。npm パッケージは完全一致で固定しているのに、毎週更新される 4 つの CLI は固定していない。引数の意味が変わっても気づけない。

**提案（S4）：主境界を CLI フラグから OS 側へ移す。** CLI フラグは多層防御の 2 層目に下げる。

### H5【高・M2 を止める】`submit_<port>` 受理後に CLI をどう終わらせるかが未定義

v3 は「先着 1 件を `sealing` に予約 → CLI 終了回収後に封印」と書くが、「終了」をどう起こすかが無い。ブリーフが挙げた懸念はどちらも現実に起きる。

- 即 `SIGTERM` すると、セッション記録が「ツール結果を受け取った直後」で切れる。同じ Lane の次の周回が `--resume` で続きから始める設計なので、壊れた記録を引き継ぐ危険がある。
- 自然終了を待つと、モデルが提出後にさらにツールを呼ぶ、長い最終文を書く、のどちらもあり得る。

加えて見落とされている競合が 3 つある。

1. **並列ツール呼び出し。** モデルは 1 回の応答で `Edit` と `submit_pass` を同時に出せる。実行順は決まらない。「提出時点の木」を封印しようとすると競合する。v3 の「プロセス終了後の木を封印する」は正しい選択であり、これを明文化すべきである（＝封印される木は「提出時点」ではなく「プロセスが死んだ時点」の木）。
2. **提出と同時に走っている `run_check`。** 同じ応答で `run_check` と `submit_pass` が出ると、`run_check` が終わるまで（数分のこともある）ターンが終わらない。
3. **MCP サーバーの寿命。** `sealing` に入った瞬間に実行ごとの MCP サーバーを落とすと、CLI が再接続を繰り返して終了が遅れる。

**提案：終了プロトコルを 5 つの規則で固定する。**

1. **`sealing` に入ったら結果は確定。** 以後の CLI の終了コードとシグナルは合否に使わない。`cli.exit { code, signal, afterSubmitMs }` として記録するだけにする。「異常終了扱い」は、受理済み提出が無い場合にだけ適用する。
2. **`sealing` 以後、ブローカーは全ツール呼び出しを `{ accepted: false, error: "sealed" }` で即答する。** 進行中の `run_check` も同じ応答で即キャンセルする。MCP サーバーはプロセス回収まで生かす。
3. **ハーネスごとの「穏やかな停止」を 1 つずつ持つ。**
   - `claude`: `PostToolUse` hook（対象 `mcp__fcktory__submit_.*`）が `{ "continue": false }` を返す。hook は `--settings` のインライン JSON で渡し、種類は `http` か `mcp_tool` にしてエンジンに判定させる（F10）。受理された提出のときだけ止められ、セッション記録は正常な形で閉じる。
   - ACP 経由（`agy`・`devin`）: `session/cancel` を送り、`session/prompt` の応答 `stopReason: "cancelled"` を待ってから stdin を閉じる（F9）。
   - `codex exec`: 穏やかな停止手段が無いので、ターン完了イベントを待つ。
4. **猶予時間を過ぎたら殺す。** 受理から一定時間（例 60 秒）でプロセスグループへ `SIGTERM`、5 秒後に `cgroup.kill`。この経路を通ったセッションには `sessionTainted` を立て、次の周回は `--resume` を使わず新規セッション＋引き継ぎ要約で始める。
5. **`sealing` は Worker ローカルの非耐久状態である。** 提出内容は SQLite にあるが、封印すべき木は Worker のディスクにしかない。エンジンが落ちて同じ Worker で復帰した場合は「cgroup が空であることを確認 → 封印 → 続行」。Worker ごと失った場合は提出を捨てて `crash` として再試行する。この 2 つを書く。

```
running ──submit 受理（WHERE state='running' AND epoch=:e）──▶ sealing
sealing ──ターン終了 or 猶予切れ→kill──▶ reaping ──cgroup 空──▶ T_sealed 作成 ──▶ sealed ──▶ completed(port)
sealing ──Worker 喪失──▶ failed(crash)［提出は破棄・再試行可］
running ──提出なしで終了──▶ 1 回だけ再要求 ──▶ failed(schema_unmet)
```

### H6【中〜高・M2】`McpServer` は入力検証の失敗をハンドラに渡さない

v3 は「検証失敗時も `isError: false` の `{ "accepted": false, "errors": [...] }` を返し、3 回で `schema_unmet`」と決めている。しかし F6 のとおり、ポートのスキーマをそのままツールのパラメータスキーマに登録すると、検証失敗は**ハンドラの手前で JSON-RPC `InvalidParams` エラー**になる。回数も数えられず、`errors[]` も返せない。CLI によっては JSON-RPC エラーをモデルに見せずに打ち切る。

対処は「広告用の `inputSchema` は生の JSON Schema で渡し、登録するパラメータスキーマは緩くして、ハンドラ内で `Schema.decodeUnknownResult` する」。M0 の第 2 段階の assert に「不正な引数で `tools/call` したとき JSON-RPC エラーではなく `accepted: false` が返る」を足す。

### M1【中】証跡モデルが二重になっている

v3 の図では、`submit_pass` の後にエンジンが「公式 `before_report` 機械検査」を走らせて証跡を出す。一方パイプラインには `implement → check → fix` の `check`（`tool` ステップ）がすでにある。暗黙の検査と明示の検査が同じことを 2 回やる形で、暗黙のほうは `GraphIR` にも Canvas にも現れない。

また証跡のキーに検査コマンドの設定とツールチェーン（Bun の版、`node_modules` のダイジェスト）が入っていない。ツールチェーンが変わっても古い合格が再利用され得る。

提案は S3（内容アドレスの証跡に一本化）。

### M2【中】AI が検査の設定を弱めて合格できる

検査コマンドの定義は信頼済み base から読むとしても、そのコマンドが読む設定は候補の木にある。`tsconfig.json` の `strict` を外す、lint 規則を無効化する、テストを `skip` にする、Stryker の対象を絞る、`package.json` の `scripts` を書き換える、`.github/workflows` を変える。どれも機械検査は「合格」になる。v3 が RO 配布するのは `.claude` や `bunfig.toml` などエージェント設定だけで、検査設定は含まれない。

`policy` に `protectedPaths` を持ち、封印時の差分がそこに触れていたら `policy_touch` ポートで人間 Gate に必ず回す。`claude --restricted` の「ツール設定ファイルへの書き込みは権限ハンドラが承認」（F1）は同じ問題への CLI 側の答えであり、組み合わせられる。

### M3【中】助言用 `run_check` の作業領域が決まっていない

Tool Box（`fck-tool` UID）が、AI Box（`fck-claude` UID）の作業木をどう読むかが無い。関連して 3 つ。

- テストは書く（スナップショット、カバレッジ、ビルド成果物、`node_modules/.cache`）。RO バインドでは落ちる。
- フォーマッタ、コード生成、スナップショット更新のように「結果を木に残したい」コマンドの出力が AI の木に戻らない。
- 「10〜50ms で隔離 spawn」は起動だけの数字で、作業領域の準備が入っていない。`node_modules` をファイル単位で reflink すると 10 万ファイルで数秒かかる。

S3 の「スナップショットしてから検査」に寄せれば、UID をまたぐ読み取りの問題は消える。`node_modules` は RO バインド＋キャッシュ先だけ `tmpfs`。木に残したい変更は、Tool Box がパッチ成果物を返し、AI が `apply_sandbox_patch(runId)` で取り込む（取り込みはエンジンが symlink 安全な経路で行う）。

### M4【中】SQLite の読み書きが 1 本の接続で直列になる

F12 のとおり `Semaphore(1)` は接続全体にかかる。SSE の配信 Fiber が同じクライアントで `WHERE seq > ?` を読むと、ライターと直列になる。`bun:sqlite` は同期 API なので、大きなページの読み出しはエンジンのイベントループ（MCP ブローカーの応答を含む）も止める。「遅いクライアントがライターを詰まらせない」という v3 の目的が、PubSub を外しても読み出し側で再発する。

- 読み出しは `readonly: true` の別クライアントにする（WAL なら並行して読める）。
- 1 回の読み出しは件数上限付き（例 500 件）にする。
- `synchronous` を「出荷・承認時だけ `FULL`」に切り替える設計はやめ、常に `FULL` にする。`PRAGMA synchronous` はトランザクション内で変えられず、接続単位の状態を場面で切り替えるのは事故の元である。耐久イベントは少量なので fsync のコストは問題にならない。

### M5【中】再送と `ship` の冪等性

- outbox のコマンドを再送するとき、AI ステップは作業木を**入力チェックポイントから展開し直す**必要がある（前回の中途半端な編集が残っているため）。これが書かれていない。
- `ship`（push、PR 作成、マージ）は外部への非冪等操作だが、冪等キーが無い。ブランチ名を `fcktory/<runId>` に固定、PR は head ブランチで検索してから作成、マージは期待する head SHA を指定、の 3 点を決める。
- `ship` に `conflict` ポートが無い。base が進んで衝突した場合の行き先（AI による解消 → 差分の再承認）が未定義。

### M6【中】01:00 JST の Drain

「稼働中ステップの確定チェックポイントを CAS 保存」とあるが、走っている AI ターンに「確定」点は無い。中断して未封印の木を捨て、直前の封印済みチェックポイントから翌日やり直す、と決めるのが単純である。そのとき `cancelled(drain)` はリトライ回数にもループ予算にも数えない。

より単純な代替：**固定時刻の停止と競争するのをやめ、エンジンが Drain 完了後に自分で VM を止める**（上限時刻だけ保険で残す）。VM の停止設定は今回見ていないので、可否は 持ち主の判断になる。

### M7【中】イベント・型・用語の不整合

§2 の D8〜D19。特に D8（`sealing` 等がイベントに無い）と D16（`executions` テーブルの位置づけ）は M1 の「封筒を先に確定する」という方針に直接効くので、M1 の前に直す。

### M8【中】Satellite Mirror の「署名付き回答」は誰が署名するのか

Mirror は秘密鍵ゼロなので、Mirror 自身は署名できない。Mirror が侵害された場合に偽の「承認」を作れないようにするには、閲覧者の端末が持つ鍵（パスキー）で `hash(gateId, 対象, option, note)` に署名する必要がある。また「画面に A を見せて B に署名させる」攻撃は Mirror 単体では防げない。任意・後付けの機能なので今は設計ごと先送りでよい（S6）。

### M9【中】「トークン隔離 100%」は言い過ぎ

AI Box のプロセスは自分のベンダーのトークンを読める。これは構造上避けられない。シェルが無くても、モデルが (1) 作業木のファイルに書く → PR で公開される、(2) 提出の `summary` に書く → イベント → Chat／Mirror に出る、の 2 経路で外に出せる。出荷前のシークレット検査を、封印済みの木だけでなく提出ペイロードにもかけ、各ベンダーのトークン形式のパターンを必ず含める。設計書の表現は「他ベンダーの認証と GitHub 鍵には届かない。自ベンダーのトークンは残余リスク」に直す。

### M10【低〜中】差分回収の「通常ファイルのみ」

Git が追跡する symlink（mode 120000）と実行ビットを落とすと、木が元と一致しなくなる。symlink は「辿らずに symlink として記録し、リンク先が相対かつ木の内側であることを検査」とする。`.gitignore` は候補の木ではなく信頼済み base のものを使う（候補側で `.gitignore` を書き換えて成果物を隠す／混ぜるのを防ぐ）。

### M11【低〜中】`effect-machine` の実態

F11 のとおり、作者のテストは `effect 4.1.5` に対するもので `4.2.1` ではない。コアからも `effect/cluster` などを import している。devtools はキャレット依存を持つので、完全一致固定の方針を守るには `overrides` が要る。

これは 持ち主の決定事項なので採否は蒸し返さない。ただし v3 は `effect-machine` の機能（invoke、タイマー、DI）をすべて禁じて `toStep` だけを使う。つまり得ているのは有界モデル検査と可視化である。**遷移関数のシグネチャ `decide(state, event) → { events, commands }` を fcktory 側の型として持ち、`effect-machine` はその実装の 1 つとして裏に置く**。こうしておけば、`effect` の更新で壊れたときに `Schema` のタグ付き共用体＋網羅 `Match` の素の実装へ差し替えられる。

### M12【低】フォールバック時の異種ベンダー規則

「実装と審査は別ベンダー」は `doctor` の静的検査だが、`Cast` のフォールバックや `devin` の複数プロバイダで実行時に崩れる。`actor.spawned` に実際のプロバイダとモデルを記録し、審査役の割り当て時に実装役の実プロバイダを除外する実行時検査を足す。

### M13【低】Bun プロジェクトでの Stryker

F13。公式の Bun ランナーが無いので、コマンドランナー（変異ごとに全テスト）かコミュニティ製になる。`lab_deep` の差分ミューテーションは「実験的」と位置づけ、M4 の完了条件から外すのが安全。

### その他（低）

- スナップショットは `reducerVersion` をキーに含める。過去 Run のタイムトラベル用にイベントの版上げ変換（upcaster）を用意する。
- `fork` した Run の `seq` をどう数えるか（親の `forkSeq` までを参照し、子は `forkSeq + 1` から、など）を決める。

---

## 4. より良い方法・引き算の提案（重点 6）

### S1. Gate は `loop` と `on` で表現し、新しい辺の種類を作らない

H2 の提案のとおり。`pushback` はラベル付き `continue`、`amend` は条件付き続行、N 択の中身はデータ。7 プリミティブのままで足りる。

### S2. 汎用 `step_cache` を消す

`step_cache` は 2 つの別の役目を兼ねていて、それが H2(a) の原因である。

- **再開のための記録** → これはイベントログそのもの。`node.completed` に出力の参照があれば、復帰時に畳み込むだけで「どこまで終わったか」が分かる。キャッシュではない。
- **実行をまたぐメモ化** → 決定論的な `tool` ステップ（機械検査）に限って意味がある。AI ステップは、作業木・セッション系譜・モデルの版という隠れた入力を持つので、内容アドレスのメモ化は健全にならない。

したがって「再開＝イベント」「メモ化＝証跡テーブルだけ」に分け、AI ステップと Gate は既定でメモ化しない。

### S3. 証跡を内容アドレスに一本化し、「助言」と「公式」の区別を消す

TOCTOU の原因は「動いている木の上で検査した」ことである。v3 の対策は「ターン中の検査は捨て、封印後に必ずやり直す」。もっと単純な形がある。

> `run_check` は、**まず今の木をスナップショットして `T_k` を得て、`T_k` を別ディレクトリに展開して検査し、結果を `proof(T_k)` として記録する。**

封印時は `T_sealed` の証跡を引く。あれば再利用、無ければ実行する。

- AI が検査中に編集しても、証跡は実際に検査した `T_k` にしか付かない。未検査の木が合格する経路は構造的に無い。
- スナップショットが書きかけのファイルを含んでいても、それは「そういう内容の木」として SHA が決まるだけで、健全性は崩れない。
- AI が最後に検査した木と提出した木が同じなら、封印後の再実行が省ける。
- Tool Box は常に不変の展開ディレクトリを読むので、M3 の UID またぎの問題が消える。

```ts
type ProofKey = { checkId: string; checkSpecDigest: string; toolchainDigest: string; tree: string };
type Proof = ProofKey & { status: "pass" | "fail" | "inconclusive" | "no_targets"; reportRef: string; seq: number };

// ToolBox は内容アドレスの入力だけを受け取り、内容アドレスの出力だけを返す
interface ToolBox {
  readonly run: (req: { tree: string; deps: string; check: CheckSpec; limits: Limits }) =>
    Effect.Effect<{ exitCode: number; reportRef: string; patchRef: string | null }, ToolBoxFailure>;
}
```

M2 の初期実装は「スナップショットしてから検査」だけ入れ、再利用（メモ化）は切っておけば v3 と同じ挙動になる。`exec_sandbox`（任意コマンド）は従来どおり証跡を出さない。`PortResult.machineProofs` は Step の戻り値から削除し、証跡は `tool` ノードとエンジンだけが `proof.issued` イベントで出す。

**この形にすると重点 5 の「Fly Sprites 等へ Tool Box を逃がす」がそのまま成り立つ。** 入力が木の SHA と依存イメージのダイジェストだけなので、ローカルの `bwrap` もリモートの microVM も同じ `ToolBox` の `Layer` 差し替えになる。現行設計は「動いているローカルディレクトリを RO バインドする」前提なので、この境界は切れていない。

### S4. シェル封鎖の主境界を OS に置く

CLI ごとのフラグ追跡（4 CLI × 毎週更新）をやめ、Linux Worker で次を主境界にする。

1. **シェルもインタプリタも無いルートファイルシステム。** AI Box の `bwrap` には CLI のバイナリと必要なライブラリ、`rg` 程度だけをバインドし、`/bin/sh`・`bash`・`python`・`node`・`bun` を置かない。
2. **作業木と `/tmp` を `noexec` でマウント。** モデルが書いたファイルを実行できない。
3. **UID ごとの外向き通信許可リスト。** AI Box の UID はそのベンダーの API エンドポイントにだけ出られる。
4. **CLI の版固定と自動更新の停止。** 許可する版を `policyDigest` に含め、版が変わったら `factory doctor --canary <harness>`（M0 第 3 段階を自動化したもの）を通るまで Lease を出さない。

こうすると、CLI の更新でコマンド実行系の新機能が既定有効になっても、実行するものが無い。CLI フラグは 2 層目として残す。手元の `file` で見ると `claude`・`agy`・`devin` は Mach-O 実行ファイル、`codex` は Node スクリプトのラッパーである（Linux 版の構成は未確認）。`codex` は中のネイティブバイナリを直接置く必要がある。「シェル無しの環境で各 CLI が正常に動くか」は M0 の検証項目にする。動かない CLI だけ、フラグ頼みの弱いモードとして明示する。

### S5. 隔離の実装対象を Linux だけにする

macOS ネイティブ実行のために、Keychain の分析、`exclusiveResources` セマフォ、APFS `clonefile` 経路、`portless` の検討、Seatbelt プロファイルを抱えている。Mac では Worker を軽量 Linux VM の中で動かすと決めれば（v3 自身が選択肢として挙げている）、隔離の実装は `bwrap`＋UID の 1 つになり、`StepDef.exclusiveResources` は型から消せる。代償は VM 内で各 CLI に 1 回ずつログインすること。Mac ネイティブは「エンジンと UI の開発用、ハーネスは偽物」に限定する。

### S6. 今は作らないもの

| 対象 | 理由 | 残すもの |
|---|---|---|
| Satellite Mirror と署名付き回答 | マイルストーン M0〜M6 のどこにも無い。M8 の未解決点がある | 「3 画面は `events` の純粋投影」という不変条件だけ |
| WebSocket の `WorkerTransport`、増分 `git bundle` 転送、別 Worker への復元 | 2 台目の Worker が無い | `epoch`（安価で、キャンセル後の古い Fiber も弾ける）とチェックポイントの ref 固定 |
| `par` の `any` / `quorum` | 非可換な合流と敗者の取り消しが要る。最初の用途（並列レビュー、設計コンペ）は `all` / `allSettled` で足りる | 型の上の予約だけ |
| ACP とネイティブ JSONL の「両対応アダプタ」 | 4 CLI × 2 経路は保守が倍。CLI ごとに経路を 1 つ決める（`claude`＝ネイティブ stream-json、`agy`・`devin`＝ACP、`codex`＝`exec --json`） | `Harness` インターフェース（`start`・`gracefulStop`・`kill`） |
| M0 での 4 CLI 全部の実機検証 | `agy`・`devin` を使うのは M4。数か月後には版が変わり、検証は古くなる | M0 は `claude`（＋`codex`）。残りは採用する段階の直前に canary で確認 |

M0 第 5 段階の「別 Worker 復元」も、同じ理由でローカルの強制終了→復元だけに縮める。

### S7. 結合木の検査は GitHub に任せる

`combinedTree` を自前で計算して束縛する代わりに、ブランチ保護の「マージ前にブランチを最新にすることを必須」（strict な必須ステータスチェック）を使う。base が進むと GitHub がマージを拒み、fcktory は base を取り込んで head を更新し、その head コミット（＝結合木）に対して検査をやり直してステータスを付ける。束縛の単位が GitHub の理解するコミット SHA になり、自前の `SubjectDigest` 比較が不要になる。Merge Queue はリポジトリの種別とプランに条件があるので、使えるかは別途確認が要る。

### S8. MCP ブローカーの実装を軽くする

- `Schema.String` に落として `outputSchema` を避ける方法は正しく動くが、`McpServer.registerToolkit` の `content` マッパー（F7）を使えば、成功型を `Schema.Struct` のまま `outputSchema` を出さずに済む。CI の `tools/list` assert は残す。
- さらに単純にするなら、ブローカーの配線だけ公式の `@modelcontextprotocol/server` を使う。ACP SDK の peer 依存としてすでに入る（F8）。ツールは 3〜5 個で、`@stability unstable` の `effect/ai` に配線を預ける利点は小さい。
- トランスポートは「stdio の極薄プロキシ → Unix ソケット（`SO_PEERCRED` で UID 確認）」を主にすると、ポート割り当て・Bearer トークン・HTTP セッション・`codex` の `bearer_token_env_var` がまとめて不要になる。v3 はこれを代替として挙げているが、主と副を入れ替えるほうが部品が少ない。

### S9. SQLite まわり

M4 のとおり。読み出し専用クライアントを分け、`synchronous=FULL` 固定にする。

### S10. `Seg` を 3 種類・2 フィールドに縮める

H2 の構造化ループを採ると、外側のループの `iteration` が内側の再突入を区別するので、`loop.entry`、`par.activation`、`map.expansionId` はスコープの接頭辞から導ける。`call` は作る構文が無い（D11）。

```ts
export type Seg =
  | { readonly kind: "loop"; readonly node: string; readonly iteration: number }
  | { readonly kind: "map";  readonly node: string; readonly key: string }
  | { readonly kind: "par";  readonly node: string; readonly branch: string };
// execId = H(runId, scope, nodeId, attempt)
```

`map.expanded` イベントは残す（展開した項目一覧の記録として必要）。

### S11. 外部アダプタの境界を「コマンド 3 つ＋カーソル読み出し」に固定する

Vercel Board のような外部の受付・実況窓口を挿すときの境界は、次だけにする。

- 入力: `submitTask`、`answerGate`、`cancelRun` の 3 コマンド（冪等キー付き）。
- 出力: `gseq` カーソルでのイベント読み出し。アダプタごとに耐久カーソル `consumers(name, gseq)` を持ち、少なくとも 1 回配信＋イベント `id` での重複排除。

現行設計は SSE クライアントしか想定しておらず、耐久カーソルを持つ購読者の定義が無い。これを足せば、Threadbear 連携も外部掲示板も同じ口に乗る。

---

## 5. 重点チェック項目への回答まとめ

| 重点 | 結論 |
|---|---|
| 1. 二文書間の不整合 | 19 件（§2）。うち D1・D2・D7・D8・D16 は実装に直接効く |
| 2. コンビネータ × Human Gate | v3 に意味論が無い。素通り・即上限・承認破れ・動的ポートの 4 つが起きる（H2）。「ラベル付き continue ＋ carry」で、プリミティブを増やさず静的検査を保ったまま解ける |
| 3. ブローカー × TOCTOU × `submit_<port>` | TOCTOU 対策そのものは健全。穴は終了プロトコル（H5）、入力検証の配線（H6）、シェル封鎖の実態（H4）、検査設定の自己弱体化（M2） |
| 4. Effect v4 × `effect-machine` × SQLite | API の主張は実物と一致。残るのは読み書き直列（M4）、再送時の木の復元（M5）、`effect-machine` の差し替え口（M11） |
| 5. 並列ワークスペース・将来拡張 | 現行の Tool Box は「ローカルの動いているディレクトリ」前提で、リモート microVM への境界は切れていない。S3 で切れる。外部窓口は S11 |
| 6. 引き算 | S2・S5・S6・S10 が純粋な削除。S3・S4・S7 は「より単純でより強い」置き換え |
