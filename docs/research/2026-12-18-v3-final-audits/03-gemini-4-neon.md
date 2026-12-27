# fcktory v3 最終設計案 独立監査レポート ＆「より良い方法」探索（Gemini 4 Neon）

- **監査日**: 2026-12-18
- **監査対象**:
  - `/Users/me/ghq/github.com/lightsound/fcktory/docs/technical-decisions.md`（v3 確定技術設計書）
  - `/Users/me/ghq/github.com/lightsound/fcktory/docs/architecture-blueprint.md`（v3 整合済ブループリント）
  - `/Users/me/ghq/github.com/lightsound/fcktory/README.md`
- **検証方法**: 上記 3 文書の突合＋手元実機バイナリ（`claude 2.1.352`, `codex 0.171.0`, `agy 1.6.0`, `devin 3000.17.20`, `bun 1.4.6`, `node v26.15.1`）の `--help` / `features list` / 無害フラグ検証、`npm view` による依存メタデータ一次確認（他モデル過去レポート `docs/research/01..05` は未閲覧・完全独立監査・完全読み取り専用）。

---

## 0. 総合判定：**`CONDITIONAL GO`**

- **判定理由**:
  - **骨格は極めて強い**: 「TS コード原稿 → 静的 `GraphIR` → SQLite WAL 単一正本 → 純粋 `reduceRun` 3 画面投影」「特権分離 MCP 実行ブローカー」「`SubjectDigest` 束縛」「非ブロック起床ベル PubSub」という v3 の大方針は、過去 3 周の検証を経て非常に完成度が高く、**M0 カナリア・スパイクは即時着手してよい**。
  - **しかしこのまま M1 へ進むと確実に踏む致命的バグ・仕様穴・矛盾が残っている**:
    1. **実機 `--help` で発覚した 4 CLI の生シェル封鎖漏れ＆ヘッドレス起動不能バグ**（`devin`/`agy` は `--sandbox` だけでは生シェルを止められない、`codex` は `unified_exec`/`code_mode_host` 等の危険機能が `stable true` のまま残存、`claude` は `-p` と権限モード指定が欠落）。
    2. **`submit_<port>` 受理（`Sealing`）直後の CLI 終了制御が未定義**（特に `agy acp` / `devin acp` は常駐サーバーのため、プロセス自然終了待ちでは 100% タイムアウトでデッドロックする）。
    3. **Human Gate の `pushback` と `step_cache`・`loop` 上限・`GraphIR` 静的保証の正面衝突**（キャッシュ素通り・内側ループ即死・古い緑の UI 誤認）。
    4. **二文書間の明確な矛盾**（`StepDef` に生クロージャと `Schema` が残存、不変条件 8 に `secrets` 残存、Blueprint 全体が旧単一 `Tree SHA` のまま）。
    5. **レビュー 3 周の副作用としての過剰設計**（初期からの 3 層分散 Satellite Mirror、Linux 7 UID による `chown`/ACL 地獄、毎段 `git bundle`、`effect-machine` の unstable 依存＋Node `>=22.22` 二重ランタイム管理）。

これらを **M0 と並行して設計補完・引き算整理してから M1 へ入る** ことを条件に **`CONDITIONAL GO`** とする。

---

## 1. 二文書間（`architecture-blueprint.md` vs `technical-decisions.md` v3）の不整合・仕様の穴

| # | 重大度 | 箇所 | 食い違い・仕様の穴 | 修正方針 |
|---|---|---|---|---|
| 1-1 | **Critical** | Blueprint L160-176 (`StepDef`) vs v3 L78 (`GraphIR` 純データ直列化) | v3 は「Step 定義に任意の JS クロージャや `Schema` インスタンス自体を持たせず、`executorId`/`schemaId`/プレーン設定で表現」と規定しているのに、Blueprint の `StepDef` は `input: Schema.Schema<In>`, `ports: PortSchemas`, `run: (input, ctx) => Effect...` と **生クロージャ＆生 `Schema` を直持ちしたまま**。さらに Control/Worker 分離時に Authoring 側で書かれた任意クロージャを Worker へ運ぶ規約が存在しない。 | 後述 §6-5 の通り、Authoring 側の `StepSpec` を **4 種判別共用体＋純データ宣言** に統一し、`run` クロージャを廃止して登録済み `ExecutorRegistry` の `executorId` 参照へ一本化する。 |
| 1-2 | **High** | Blueprint L101 (不変条件 8) vs Blueprint L171 & v3 L137 | Blueprint L101 に「`secrets` 宣言は `tool` / `ship` のみ可」と旧 v1/v2 仕様が残存。一方 Blueprint L171 と v3 L137 は「任意コマンドへの生 `secrets` 注入は廃止、`ship` 等の登録済み固定 Capability のみ」と逆を宣言している。 | Blueprint L101・L28 の `secrets` 記述を「生 `secrets` 注入は全面廃止、固定 `capabilities` は `ship` のみ可」に統一。 |
| 1-3 | **High** | Blueprint L63, L100, L134, L153, L234, L265-266 vs v3 L20, L83, L259 | v3 で「単一 `Tree SHA` 束縛は `base` 更新後の結合木ズレを見逃すため複合 **`SubjectDigest`** 必須」と確定したのに、Blueprint の `ArtifactRef.subjectTreeSha`、`PortResult.machineProofs[].treeSha`、`gate.bindsTo`、`Ship` 説明のすべてが旧「単一 Tree SHA」のままで、`SubjectDigest` 型自体が存在しない。 | `SubjectDigest` 型（`repoId, baseRef, baseOid, sourceTreeSha, combinedTreeSha, policyDigest, evidenceDigest, action`）を Blueprint コア型定義に追加し、`machineProofs`・`gate.bindsTo`・`ship` をすべてそれに統一。 |
| 1-4 | **High** | Blueprint L28, L160-176, L265 | Blueprint は何度も `retryOn`（終了コードによる成果失敗 exit 1 と環境異常 exit 2+ の分離）を強調しているが、`StepDef.retry` には `FailureKind[]` しかなく、**終了コード→出力ポート写像の型契約がどこにも定義されていない**。また `PortResult.machineProofs` が AI ステップにも付与できる型になっている（v3 L128 の「AI は公式証跡を発行できない」に違反）。 | `ToolStepSpec` に `exitCodePortMap: { readonly [code: number]: keyof Ports; readonly default: keyof Ports }` を追加。`machineProofs` はエンジン生成メタデータとして AI 提出ペイロード型から完全除外。 |
| 1-5 | **Medium** | Blueprint L196, L238, L264 vs v3 L79, L186, L207 | ① Blueprint L264 (M1) に旧型名 `scope: PathSeg[]` が残存（正：`ReadonlyArray<Seg>`）。<br>② Blueprint L196 の耐久イベント一覧に `lease.*`, `checkpoint.created`, `step.cached`, `step.sealing`, `step.sealed`, `queue.changed`, `overrule.recorded` が欠落。<br>③ Blueprint L238 に `?channels=...` フィルタ表記が残存しているが、v3 L186 は「耐久イベントは `seq` に穴を開けず全件配信、一時イベントのみ分離」と規定。 | `PathSeg` → `Seg` に統一、耐久イベント一覧を完全化、SSE クエリは `includeEphemeral=0\|1` の 2 値フラグに明確化。 |
| 1-6 | **Medium** | Blueprint L259-269 vs v3 L201 | 見出しは「6 マイルストーン」だが実態は M0〜M6 の 7 段階。v3 L201 が「`map` 実行器は M4 に実装」と明記しているのに、Blueprint M4 (L267) には `par` のみ記載で `map` / `isolated_write` が抜けている。また M2/M3 の完了条件に v3 で追加された `Sealing`・公式後段検査・`SubjectDigest`・`fck-prov` が反映されていない。 | マイルストーン表を M0〜M6 の 7 段階として再整理し、v3 確定要素の投入フェーズを明記。 |

---

## 2. TypeScript 7 コンビネータ → 静的 `GraphIR` ＋ Human Gate（`amend` / `pushback`）＋ `step_cache` の衝突

### 2-1. 発見した 4 つの構造的バグ・エッジケース

1. **【Critical】`pushback` × `step_cache` の「キャッシュ貫通（素通り）無限空回り」バグ**
   - `design → implement → check → human_gate` で人間が `human_gate` から `pushback(target: "implement", note: "余白を詰め、エラーを日本語にして")` を選んだとする。
   - もし `step_cache` のキーが `(stepId, stepVersion, upstreamOutput, baseTreeSha)` だけで構成されていると、`design` の出力も `baseTreeSha` も変化していないため、**`implement` が前回の却下済みキャッシュにヒットして即スキップされ、何も修正されずに `human_gate` へ戻ってくる**。
2. **【Critical】「任意の上流ノードへの自由ワープ `pushback`」が `GraphIR` の静的安全性保証を破壊する**
   - Blueprint の背骨は「閉路は `loop` 必須・単調増加 `D18`」「開始 0ms で全ノード・戻り辺を Canvas 描画」「`par`/`map` 内部での `gate` 禁止」である。
   - 実行時に Gate から任意ノードへワープする設計だと、① `GraphIR` に存在しないエッジを通るため `edge.traversed.edgeId` が壊れ Canvas も事前描画できない、② `loop A` や `par`/`map` の**内側**へ直接ワープすると `Seg` スタックの整合性（`entry` / `iteration` / `join` 待ち合わせ）が破綻する、③ `loop A { implement → check }` の `max: 3` を使い切って脱出した後の Gate から `implement` へ差し戻すと、「Run 中カウンタ非リセット」規則により **戻った瞬間に `iteration == max` で即 `onExhausted` 死亡する**。
3. **【High】`pushback` 時の作業木（worktree）引き継ぎ仕様が未定義**
   - 「設計からやり直し（`pushback_design`）」なら作業木を `baseTree`（または当該ノード開始前のチェックポイント）にリセットすべきだが、「実装を少し手直し（`pushback_impl`）」なら直前の作業木を引き継ぐ（`incremental`）必要がある。この `worktreeMode` が未定義。
4. **【Medium】差し戻し後の 3 画面 `reduceRun` で下流ノードが「古い緑（`succeeded`）」のまま残る誤認バグ**
   - 上流へ差し戻して再実行中、前回すでに通った下流ノード（`check` や `council`）の表示状態が `succeeded`（緑）のままだと、人間は「最新変更でもう検査が通った」と誤認する。

### 2-2. 最も美しい解決策（7 コンビネータを増やさず全解決）

**原則：「任意ノードへの動的ワープ `pushback`」を廃止し、すべての差し戻しを「静的宣言された外側 `loop` の名前付き出力ポート（`pushback_<target>`）」として配線する。**

```ts
// 1. Human Gate の出力ポートとして「許容する差し戻し先」を静的に宣言
const reviewGate = gateStep({
  id: "human_review",
  bindsTo: "subject_digest",
  ports: {
    approve: Schema.Struct({ comment: Schema.NullOr(Schema.String) }),
    amend: Schema.Struct({
      amendNote: Schema.String, // 次段の入力へ明示的に流れ、キャッシュキーにも入る
    }),
    pushback_impl: Schema.Struct({
      note: Schema.String,
      worktreeMode: Schema.Literals(["keep_current", "reset_to_entry"]),
      revisionNonce: Schema.String, // ULID（必ずキャッシュを割り、人間意思を一意識別）
    }),
    pushback_design: Schema.Struct({
      note: Schema.String,
      worktreeMode: Schema.Literals(["reset_to_entry"]),
      revisionNonce: Schema.String,
    }),
  },
});

// 2. パイプライン側では外側の構造化 loop で受ける（7 コンビネータそのまま！）
const pipeline = loop(
  {
    id: "human_design_loop",
    max: 3, // per_run ハード上限
    budgetScope: "per_run",
    onExhausted: abortStep,
  },
  seq(
    designStep,
    loop(
      {
        id: "human_impl_loop",
        max: 5,
        budgetScope: "per_outer_scope", // 外側 human_design_loop が進むと枠更新
        hardMaxPerRun: 12,              // ただし Run 全体の上限は絶対超過しない
        onExhausted: abortStep,
      },
      seq(
        loop(
          {
            id: "auto_fix_loop",
            max: 3,
            budgetScope: "per_outer_scope", // 人間が pushback_impl したら自動修正枠を新規付与！
            hardMaxPerRun: 15,
            stallFingerprints: 2,
            onExhausted: escalateGate,
          },
          seq(implementStep, machineCheckStep),
          { repeatOn: "fail" },
        ),
        councilStep,
        reviewGate,
      ),
      { repeatOn: "pushback_impl" },
    ),
  ),
  { repeatOn: "pushback_design" },
);
```

- **この設計で一掃される問題**:
  1. すべての戻り辺が 0ms 時点で `GraphIR` に静的出現し、`factory doctor`・`effect-machine`・Canvas 事前描画が 100% 維持される。`par`/`map` 内側への不正ワープは構文的に表現不能になる。
  2. `step_cache` キーを **`sha256(stepId, stepVersion, canonicalInput, baseTreeSha, entryTreeSha, activeFeedbackDigest, policyDigest)`** とし、`pushback_*` の `revisionNonce` と `note`（および `amendNote`）をループ再突入時の `activeFeedbackDigest`（および上流入力）に必ず含めることで、**キャッシュ貫通を 100% 根絶**。
  3. `budgetScope: "per_outer_scope"` + `hardMaxPerRun` により、「自動修正 3 周使い切り → 人間がヒント付き `pushback_impl` → 新しい `Seg.loop` スコープで自動修正枠が復活しつつ、Run 全体の上限は厳守」が綺麗に動く。
  4. **`reduceRun` 投影規約**: `loop.iteration.started(loopId)` 受信時、そのループ本体に属する全ノードの現在表示ステータスを `pending_revalidation`（過去の通過回数 `×N` とログ履歴は保持しつつ、現周回未通過であることを淡色表示）へリセットする。

---

## 3. 特権分離 MCP 実行ブローカー ＋ TOCTOU 防止 ＋ `submit_<port>` ＋ 4 CLI 実機検証の盲点

### 3-1. 【Critical】`submit_<port>` 受理（`Sealing`）直後の CLI 終了制御と ACP 永久ハング問題

v3（L122, L160）は「`submit_<port>` 先着 1 件のみ `Sealing` 予約 → CLI プロセス終了回収後に不変スナップショット抽出」と規定しているが、**`{ accepted: true }` を返した直後にどうやって CLI を終了させるか** が抜けており、2 つの致命的罠がある：

1. **ACP サーバー（`agy acp`, `devin acp`）の永久ハング**: ACP stdio サーバーは `session/prompt` の 1 ターンが終わっても次の JSON-RPC リクエストを待って常駐し続けるため、**プロセス自然終了を待つと `timeoutMs` まで 100% ハングする**。
2. **ワンショット CLI（`claude -p`, `codex exec`）のジレンマ**:
   - `{ accepted: true }` 返却直後に即 `SIGTERM` すると、① レスポンス受信前に切れて非 0 終了、② セッション DB や OAuth 更新書き込みが破損、③ **最終 `usage`（トークン数・キャッシュ・コスト）JSON が出力される前に殺してしまう**。
   - 逆に自然終了を漫然と待つと、AI が「ついでに整形しよう」と追加の `Edit`/`apply_patch` やツール呼び出しを行う。

#### 解決策：**二段階クローズプロトコル（Two-Phase Seal & Drain）**

1. **Phase 1（`submit_<port>` ハンドラ内）**:
   - SQLite 条件付き更新（`WHERE exec_id=:id AND state='running' AND epoch=:e`）で先着 1 件のみ `sealing` へ遷移。
   - **以降、その `execId` の MCP ブローカーは全ツール呼び出し（`run_check` / `exec_sandbox` / 2 回目の `submit_*`）を即拒否**（`{ accepted: false, code: "ALREADY_SEALED", message: "Submission accepted. Stop immediately without calling tools." }`）。ACP 接続なら `session/request_permission` も全拒否。
   - ハンドラ返却**直前**に作業木ハッシュ `T_pre` を軽量スナップショット取得し、`{ accepted: true, stopImmediately: true }` を返す。
2. **Phase 2（プロトコル別ターン回収 → 強制終了 → 静止検証）**:
   - **ワンショット CLI（`claude -p`, `codex exec`）**: ターン終了＆`usage` 出力を最大 `drainGraceMs = 8_000ms` 待つ。ただしストリーム上で「新たな `Edit`/`Write`/`apply_patch` 等のツール実行開始イベント」を検知したら猶予を即打ち切って `SIGTERM`。猶予満了後も生存していれば `SIGTERM` → `2_000ms` 後に `SIGKILL`（cgroup / `--no-orphans` で孫ごと回収）。
   - **ACP CLI（`agy acp`, `devin acp`）**: `session/prompt` の JSON-RPC レスポンス受信（`stopReason` ＋ `usage` 回収）を最大 `drainGraceMs` 待ち、受信した瞬間に **クライアント側から `stdin` を明示クローズ（EOF）** → `2_000ms` 後に `SIGTERM` → `SIGKILL`。
   - **静止検証**: プロセス完全回収後に `T_post` を確定する。もし `T_pre !== T_post`（並列ツール呼び出しや提出後の追加編集が発生）だった場合は `post_submit_mutation` としてイベント記録し、**公式検査は必ず最終静止木 `T_post`（＝`T_sealed`）に対してのみ実行**（あるいは厳格ポリシー時は `schema_unmet` 相当で差し戻し）。

### 3-2. 【Critical】実機 `--help` / `features list`（2026-12-18 手元版）で発覚した 4 CLI の実害バグ

本日手元の 4 CLI を直接 `--help` / `features list` で裏取りした結果、v3 L131-134 の起動引数には **そのまま M0 に持っていくと破綻または生シェル封鎖漏れを起こす 4 つの実害** が残っていた：

1. **`claude` (`2.1.352`) — 非対話権限フラグ欠落 ＋ `--system-prompt-snapshot` 罠**:
   - v3 記載: `--tools "Read,Edit,Write,Glob,Grep" --disallowedTools "Bash,WebFetch,WebSearch" --mcp-config <broker.json> --strict-mcp-config --setting-sources ""`
   - **問題①**: `-p`（`--print`）と **`--permission-mode dontAsk --allowedTools "Read,Edit,Write,Glob,Grep,mcp__fcktory__*"`**（および `--permission-prompts none`）が欠落している。ヘッドレス実行では `Edit`/`Write`/MCP ツールが権限確認でブロックされる。
   - **問題②**: `--tools` は組み込みツールのみを絞り、MCP ツールは `--allowedTools`/`--disallowedTools` で制御される仕様。
   - **問題③（新発見トラップ）**: 実機 `claude --help` L249-264 によると **`--system-prompt-snapshot` の既定値が `on`**（初回システムプロンプトを録画し、`--resume` 時に新しい `--system-prompt` を渡しても無視して初回プロンプトを再利用する）。同一セッション継続でステップ別プロンプトを切り替えるなら **`--system-prompt-snapshot off`** が必須！
   - **改善**: `claude 2.1.352` には `--safe-mode`（CLAUDE.md・skills・plugins・hooks を一括無効化しつつ Auth と権限は維持）と `--disable-slash-commands --no-chrome --output-format stream-json --verbose` がある。M0 で `--safe-mode` と `--mcp-config --strict-mcp-config` の併用可否を確認し、併用不可なら `--setting-sources "" --disable-slash-commands --no-chrome` を固定採用する。

2. **`codex` (`0.171.0`) — `stable true` 危険機能の取りこぼし ＋ `shell_tool` 無効化によるファイル読み取り盲目リスク**:
   - v3 記載: `codex --no-daemon -a never exec --skip-git-repo-check --json --disable shell_tool --disable hooks --disable shell_snapshot --disable apps --disable plugins --disable browser_use --disable computer_use`
   - **問題①（実機 `codex features list` 確認）**: 上記に加えて以下が **`stable true`（または `deprecated true`）で有効のまま残っている**：
     - **`unified_exec` (`stable true`)**, **`unified_exec_tty` (`stable true`)** — `shell_tool` の別経路実行機能！
     - **`code_mode_host` / `code_mode_host_grpc` (`stable true`)** — コード実行ホスト系！
     - **`browser_use_external` / `browser_use_full_cdp_access` (`stable true`)** — 外部ブラウザ CDP 接続！
     - **`daemon_auto_start` (`stable true`)**, **`remote_plugin` / `plugin_sharing` (`stable true`)**, **`skill_mcp_dependency_install` (`stable true`)**, **`multi_agent` (`deprecated true`)**。
     - さらに `codex exec --help` にある **`--ignore-rules`**（リポ内 `.rules` execpolicy 読込抑止）と多層防御としての **`-s workspace-write`**（または read-only ステップでの `-s read-only`）が抜けている。
   - **問題②（致命的運用リスク）**: `shell_tool` と `unified_exec` を両方無効化すると、Codex モデルが `apply_patch` は使えても **ファイル読み取り・検索手段（普段 `exec_command` で `rg`/`cat`/`ls` している）を失って盲目になる恐れ** がある。M0 で「`shell_tool` + `unified_exec` 無効時に Codex がファイルを読めるか」を必ず実測し、読めない場合は **fcktory MCP ブローカー側に読み取り専用の `fs_read` / `fs_glob` / `fs_grep` ツール**（シンボリックリンク脱出防止・作業木内限定）を Codex 向けに提供する設計を用意すること！

3. **`devin` (`3000.17.20`) — 生シェルが全く封鎖されていない！**:
   - v3 記載: `devin --config <isolated-config> --sandbox acp --process-model in-process`
   - **問題①（実機 `devin --help` / `devin sandbox --help` 確認）**: `--sandbox` の説明は `[Research Preview] Sandbox exec-tool processes` であり、**`exec` ツール自体を無効化しない**！つまり v3 の引数だけでは AI Box 内で普通にシェル実行ができてしまう。
   - **問題②**: `devin acp --help` には `--refusal-fallback`（環境変数 `DEVIN_REFUSAL_FALLBACK`）によるモデル自動切替機能がある。
   - **修正必須**:
     1. `<isolated-config>` JSON に **`"permissions": { "deny": ["Exec(*)"] }`** を必須出力する。
     2. 親フラグで **`--permission-mode normal`** を明示し、ACP クライアント側の `session/request_permission` で `Exec` / シェル系要求をすべて `reject` する二重封鎖を行う。
     3. **`DEVIN_REFUSAL_FALLBACK=""`** と `--model <明示モデル>` を強制する。

4. **`agy` (`1.6.0`) — `--sandbox` だけでは生シェル非禁止 ＋ 権限モード未指定**:
   - v3 記載: `agy --no-server acp --process-per-session --sandbox --include-default-customizations=false`
   - **問題（実機 `agy acp --help` 確認）**: `--sandbox` は `Run in a sandbox with terminal restrictions enabled` であり、ターミナル実行ツール自体を消さない。しかも `--dangerously-skip-permissions` の扱いが未記載（付けると生シェルまで自動許可され、付けないと全ツールで ACP `session/request_permission` が飛ぶ）。
   - **修正必須**: `--dangerously-skip-permissions` は**絶対に付けず**、ACP クライアント（Worker Host）の `session/request_permission` ハンドラで **「`read` / `edit` / `fcktory MCP` のみ `allow_once`、`execute`（シェル）/ `web` / `browser` は即 `reject` して MCP `run_check` へ誘導」** するホワイトリスト制御を `agy`・`devin` 共通の ACP セキュリティ層として実装する。

### 3-3. 【High】同一ターン内の Tool Box 逆汚染（RW マウント問題）と TOCTOU ゼロ証明昇格

- v3 L116-123 では AI ターン内の `run_check` / `exec_sandbox` が AI 作業木をどうマウントするかが未定義。RW マウントするとテスト副作用が AI 作業木や設定ファイルを汚染し、RO マウントだと `.cache`/`dist` を書くツールが落ちる。
- **解決策（CoW 使い捨てスナップショット）**:
  - `run_check` / `exec_sandbox` 呼び出しごとに、エンジンが AI 作業木の **CoW クローン（APFS `cp -c` / XFS `cp --reflink=always`：5〜20ms）** を別ディレクトリへ作って Tool Box に渡し、終了後即破棄する。
  - **ボーナス最適化（TOCTOU ゼロのまま重い検査の二重実行を回避）**: CoW コピー直前・直後の作業木ダイジェスト `T_before === T_after`（コピー中 tear 無し）を確認した不変スナップショット `T_snap` に対する公式定義 `run_check` の成功結果は `(T_snap, checkId, policyDigest)` として記録しておく。AI がその後 1 バイトも編集せず `submit_<port>` し、`T_snap === T_sealed` が完全一致した場合のみ、その不変スナップショット結果をそのまま公式 `machineProofs` に昇格できる（1 バイトでも変わっていれば `T_sealed` で再実行）。これで **TOCTOU 確率 0% を 1 ミリも緩めずに重い統合テストの再実行コストをゼロ化** できる。

---

## 4. Effect v4 (`effect@4.2.1`) ＋ `@typeonce/effect-machine@0.48.0` ＋ `bun:sqlite` ＋ 起床ベル PubSub の検証

1. **【High】SQLite `outbox` クラッシュ再送時の「`ship` 二重出荷」と「Zombie AI 競合」**
   - `outbox` は `at-least-once` 配信になるため、Control Plane が `ship` 成功直後・DB 記録前に落ちると再起動時に **`ship` を二重実行して重複 PR やマージ競合** を起こす。
   - **必須対策**:
     - `ship` は必ず決定論ブランチ名（`fcktory/<runId>/<nodeId>`）と `SubjectDigest` を冪等キーにし、「既存 PR 検索 → update-or-create」「マージ直前の `headOid === expectedCombinedOid` 照合」を必須化。
     - AI `exec` 再送時は必ず新 `epoch` と新 `execId` を発行し、Worker は `heartbeat` で `stale_epoch` を受け取ったら旧プロセスツリーを即 `SIGKILL`。さらに macOS/ローカル起動時は実機確認済みの **`bun --no-orphans`** を活用して親死亡時の子孫残留を物理防止する。
2. **【Medium】非ブロック起床ベル PubSub の実装 2 大トラップ**
   - **罠①（WAL チェックポイント飢餓）**: SSE 配信 Fiber が読み取りトランザクションや Prepared Statement を開いたまま起床ベルを待つと、SQLite `-wal` が無限肥大化する。必ず **「1 ページ（例 200 件）読み出し → 即 statement/tx 解放 → 起床ベル待機」** のサイクルを規約化すること。
   - **罠②（初回取りこぼしレース）**: `snapshot` 取得後に `bell` を購読すると隙間のコミットで永久待機する。必ず **「① `bell` 先行購読 → ② `snapshot` 取得 → ③ ベルを待たずに即 `SELECT WHERE seq > snapshot.asOfSeq` で追いつく → ④ 0 件になって初めて `bell` 待機」** の 4 手順を厳守すること。
3. **【Medium】`@typeonce/effect-machine-devtools@0.48.0` の Node `>=22.22` 二重ランタイム依存**
   - `npm view` 一次確認の通り、`devtools` は `engines: { node: ">=22.22.0" }` かつ `vite@^8.1.5`, `elkjs@0.12.0`, `chokidar@6.0.0`, `@effect/platform-node` に依存する。必ず `devDependencies` 専用に隔離し、本番 Worker/VM イメージへ持ち込まないこと（あるいは §6-3 の引き算案で依存自体を削除）。

---

## 5. 並列ワークスペース・`.git` 非公開・将来拡張口（Fly Sprites 2 / Vercel Board）の境界検証

1. **【Medium】対象リポジトリ自身のテストが `.git` を読む実務ケースの救済**
   - `ast-grep` / `fallow --diff-file` / `StrykerJS --mutate` を `.git` 非公開対応しても、対象プロジェクト自身の `bun run build` やテストが `git rev-parse HEAD` 等を呼ぶと落ちる。
   - **解決策**: `ToolStepSpec` に `gitMetadata?: "none" | "sanitized_ro_head"` を用意し、必要なリポには **「hooks 無し・remote 無し・config 無し・対象 `subjectTree` のみの単一コミット Read-Only 無菌 `.git`」** だけを生成マウントできるようにする（秘密・履歴・hook 汚染リスクゼロ）。
   - また `fallow` の削除検知で base/head 両解析を行う際は、base 解析 JSON を `baseTreeSha` キーで CAS キャッシュして毎回フル解析を避ける。
2. **【High】将来拡張口（Fly Sprites 2 / Vercel Board）に対する 2 つの抽象境界の癒着**
   - **癒着①（Fly Sprites 2 向け `ToolSandbox` 境界）**: 現在の v3 は Worker Host と Tool Box が「同一マシンのローカル CoW ディレクトリパス」を直接共有する前提。このまま作ると、将来「重い無認証 Tool Box だけを **Fly Sprites 2（瞬間 Fork microVM）** に逃がす」際に Broker と Engine を大改修することになる。
     - **修正**: Effect Service `SandboxBackend` の入出力をローカルパスではなく **`(baseCheckpointRef, patchOrTreeRef, envPolicy, commandSpec) => Effect<ToolExecResult, SandboxError>`** として定義する。ローカル `BwrapSandboxLayer` はローカル CoW 展開し、将来の `FlySpritesSandboxLayer` は base checkpoint の Sprite を瞬間 `fork` して patch 適用→実行する。
   - **癒着②（Vercel Board 向け双方向 `ChannelAdapter` 境界と二重起票防止）**: 現在の v3 はイベント購読（出力）と Satellite Mirror の Gate Pull に偏っており、**Vercel Board（独自の atomic task-leasing を持つヘッドレス掲示板）や Threadbear/Slack から Run を起票し、要約実況し、人間の返信を `gate.resolve` へ戻す双方向 `Ingress / ChannelAdapter` 境界**が未定義。
     - **修正**: M1 の SQLite `runs` テーブルに最初から **`external_idempotency_key TEXT UNIQUE`**（例：`vercel-board:<taskId>`）と `channel_binding_json` を 2 カラム確保し、`ChannelAdapter` Effect Service（`onRunEvent` + `emitGateResolved` + `submitRun`）を切っておく。

---

## 6. 「より良い方法・引き算の提案（Simplification & Upgrade）」

レビューを 3 周重ねた結果、**「安全性を盛ろうとして過剰に複雑化している 5 箇所」** を、同等以上の安全性を保ったまま劇的に単純化できる：

### 6-1. 【引き算①】Linux 7 UID 分離 → **「3 UID ＋ `bwrap` プライベートマウント隔離」**へ圧縮
- **現状の過剰さ**: `fck-engine`, `fck-claude`, `fck-codex`, `fck-agy`, `fck-devin`, `fck-prov`, `fck-tool` の **7 OS UID** を管理すると、作業木引き渡しのたびに `chown -R` や複雑な POSIX ACL (`setfacl`) が必須になり、CoW（5〜20ms）の恩恵を権限エラーとコピー遅延が食い潰す。
- **よりシンプルで強い案**:
  - OS UID は **3 つだけ**：① `fck-engine`（制御＆GitHub 鍵）、② `fck-ai`（AI CLI 実行）、③ `fck-tool`（無認証ツール＆依存取得）。
  - ベンダー間の OAuth 隔離は **Linux `bwrap` のマウント名前空間** で行う：`--tmpfs /home` 上に「今回起動する 1 ベンダーの永続ディレクトリだけ」を `--bind` し、他ベンダーのディレクトリは名前空間内に一切マウントしない。併せて `--unshare-pid`＋`PR_SET_DUMPABLE=0`（およびホスト `kernel.yama.ptrace_scope=2`）で同一 UID 並列 AI プロセス間の `ptrace` もカーネル遮断。
  - `fck-prov` は `fck-tool` UID と統合し、レジストリ通信許可時のみ `--ignore-scripts` で取得してキャッシュを `fck-engine` 所有・`fck-tool` から Read-Only バインドする。**7 UID の地獄を消しつつ、物理隔離レベルは完全同等**。

### 6-2. 【引き算②】初期からの 3 層分散「Zero-Secret Satellite Mirror」→ **M1〜M4 は単一プロセス＋境界のみ、24h 閲覧は静的 R2 + 極薄メールボックス**
- **現状の過剰さ**: M1〜M3 の前から Control / Worker / Satellite Mirror の 3 層分散＋双方向イベント/Blob 同期＋署名付き Pull＋VM Drain を一式設計すると、インフラだけで数千行膨らみ本命（カスタムパイプラインと品質ゲート）が遠のく。
- **よりシンプルで強い案**:
  - M1〜M4 は Effect `Layer` だけ分離し、実装は **`InProcessWorkerLayer` 1 本**で動かす（ネットワーク RPC・Mirror DB 同期は書かない）。
  - 東京 VM 夜間停止中の 24h スマホ閲覧・承認が必要になった時点でも、専用 Mirror DB 同期は作らず **「Gate 到達／停止時に最新 Snapshot JSON＋HTML モックを静的ストレージ（R2 等）へ PUT し、回答は極薄 Webhook/KV（または Vercel Board / Threadbear）に 1 件積む」** だけにすれば 1/10 の実装量で完結する。

### 6-3. 【引き算③】`@typeonce/effect-machine@0.48.0` の再評価（完全自前化 or 薄い防壁）
- **現状の過剰さ**: v3 で `effect-machine` の invoke・timer・Service DI・Cluster をすべて封印し `Machine.toStep` の純粋遷移だけを使うと決めた結果、**「得るもの（有界探索）」に対して「背負うコスト（`effect/cluster` 等の unstable 内部依存で `effect` 4.3+ 更新時に壊れるリスク＋`devtools` の Node `>=22.22` + Vite 強制）」が不均衡**になっている。
- **よりシンプルで強い案**:
  - **推奨（引き算）**: `Run`（6 状態）・`NodeExec`（7 状態）・`Gate`（4 状態）は **`effect@4.2.1` 標準の `Schema.TaggedStruct` ＋ `Match.exhaustive` の純粋関数（約 200 行）＋ 自前 60 行の BFS 全状態到達検査 ＋ `fast-check` プロパティテスト** に置き換える。これで Bun 単一ランタイム・unstable 依存ゼロ・完全決定論になる。
  - もし状態図自動可視化のため `effect-machine` を残す場合も、必ず `packages/kernel` 内の薄い Adapter に隔離し、外部へ `effect-machine` 型を一切漏らさないこと。

### 6-4. 【引き算④】毎ステップ `git bundle` 生成の廃止 → **ローカルは保護 ref のみ、越境時オンデマンド `git bundle`**
- 同一マシン内で動いている間、毎ステップ `git bundle create` して CAS に二重コピーする必要はない。正本はローカル bare オブジェクトストアの `commit-tree` + 保護 ref `refs/fcktory/checkpoints/<runId>/<seq>` とし、`git bundle` は「別マシン Worker への転送」「VM Drain 退避」「Gate 長期待機退避」時のみオンデマンド生成する。これでチェックポイント生成が 5ms 未満・ディスク増分最小になる。

### 6-5. 【アップグレード⑤】`StepDef` の 4 種判別共用体化（`run` クロージャ廃止・純データ統一）
- Blueprint の単一 `StepDef` を以下の判別共用体に置き換えることで、**「不正状態の表現不能化」「`GraphIR` 純データ直列化」「`retryOn` 終了コード分類」「AI からの `machineProofs` / `capabilities` 排除」** をコンパイル時に一括保証できる：

```ts
export type StepSpec =
  | AiStepSpec
  | ToolStepSpec
  | GateStepSpec
  | ShipStepSpec;

export interface BaseStepSpec<Id extends string, Ports extends PortSchemaIds> {
  readonly id: Id;
  readonly version: string;
  readonly label: string;
  readonly station: StationKind;
  readonly inputSchemaId: string;
  readonly ports: Ports; // すべて登録済み SchemaId（JSON 直列化可能）
  readonly timeoutMs: number;
  readonly idleTimeoutMs?: number;
  readonly retry?: { readonly max: number; readonly on: ReadonlyArray<FailureKind> };
}

export interface AiStepSpec<Id extends string = string, Ports extends PortSchemaIds = PortSchemaIds>
  extends BaseStepSpec<Id, Ports> {
  readonly kind: "ai";
  readonly role: `@${string}`;
  readonly promptTemplateId: string;
  readonly workspace: "empty" | "readonly" | "isolated_write" | "write_exclusive";
  readonly advisoryChecks?: ReadonlyArray<string>; // AI ターン内 MCP 助言専用
  // capabilities や machineProofs は型レベルで存在しない！
}

export interface ToolStepSpec<Id extends string = string, Ports extends PortSchemaIds = PortSchemaIds>
  extends BaseStepSpec<Id, Ports> {
  readonly kind: "tool";
  readonly commandId: string; // 登録済み固定コマンド（任意シェル文字列禁止）
  readonly exitCodePortMap: { readonly [exitCode: number]: keyof Ports & string; readonly default: keyof Ports & string };
  readonly covers: ReadonlyArray<string>; // pass 時に発行する公式 machineProofs のカバー領域
  readonly gitMetadata?: "none" | "sanitized_ro_head";
  readonly exclusiveResources?: ReadonlyArray<string>;
}

export interface GateStepSpec<Id extends string = string, Ports extends PortSchemaIds = PortSchemaIds>
  extends BaseStepSpec<Id, Ports> {
  readonly kind: "gate";
  readonly bindsTo: "subject_digest";
  readonly options: ReadonlyArray<{ readonly port: keyof Ports & string; readonly label: string }>;
}

export interface ShipStepSpec<Id extends string = string, Ports extends PortSchemaIds = PortSchemaIds>
  extends BaseStepSpec<Id, Ports> {
  readonly kind: "ship";
  readonly capabilities: readonly ["github_ship"];
  readonly bindsTo: "subject_digest";
  readonly requiredCovers: ReadonlyArray<string>;
}
```

---

## 7. M0 カナリア・スパイクで最優先に追加検証すべき 4 項目（改訂版）

既存の M0 6 段階に、今回の監査で発覚した以下 4 件をそのまま差し込めば手戻りゼロで M1 へ進める：

1. **`claude` 権限＆プロンプト検証**: `claude -p --permission-mode dontAsk --allowedTools "Read,Edit,Write,Glob,Grep,mcp__fcktory__*" --disallowedTools "Bash,WebFetch,WebSearch" --system-prompt-snapshot off`（＋ `--safe-mode` との併用可否）で編集→MCP `run_check`→`submit_pass` が通ること。
2. **`codex` 全危険機能無効化時のファイル読み取り検証**: `--disable shell_tool --disable unified_exec --disable unified_exec_tty --disable code_mode_host --disable code_mode_host_grpc --disable browser_use_external --disable browser_use_full_cdp_access --disable daemon_auto_start --disable remote_plugin --disable skill_mcp_dependency_install --disable multi_agent --ignore-rules` で Codex がファイルを読めるか実測し、読めない場合は MCP RO ファイルツールを即採用判断。
3. **`agy` / `devin` の ACP 生シェル拒否＋明示終了シーケンス検証**: `session/request_permission` で `execute` を全拒否しつつ `read`/`edit`/`mcp` を許可できること、`devin` の `permissions.deny: ["Exec(*)"]` 効力、および `submit_<port>` → `session/prompt` 完了 → `stdin` EOF による確実な終了（ハング 0 件）。
4. **`submit_<port>` 二段階クローズ＆`pushback` キャッシュ非貫通インメモリ試験**: `T_pre`/`T_post` 差分検知、`pushback_impl` 時の `revisionNonce` によるキャッシュ確実ミス、`loop.iteration.started` による下流 `pending_revalidation` 遷移。
