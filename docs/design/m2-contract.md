# M2 本体の契約コミット（設計）

- 作成：2026-12-20（ブランチ `m2-contract`、`8d19f1e` から）
- 正本：[m2-w0c-engine.md](./m2-w0c-engine.md)（D3〜D19、§4-1 の規則 (i)〜(v)）、[m2-sandbox.md](https://github.com/lightsound/fcktory/blob/m2-iso/docs/design/m2-sandbox.md)（ブランチ `m2-iso`）、[technical-decisions.md](../technical-decisions.md) の QuotaLedger の節、台帳 [2026-12-19-w0b.md](../review/ledgers/2026-12-19-w0b.md)（W0b-N5・W0c-R1）
- 状態：実装済み（2026-12-20）。結果と変えた期待値は台帳 `2026-12-19-w0b.md` §19。設計から外れた点は §19-3（digest の照合は入口で、`PartDefect` の改名と観測の `spawned` は見送り）。

## 0. 何をするコミットか

M2 本体は並列で進める（エンジン列・隔離列・CLI 接続など）。並列作業中は共有ファイル（`src/schema/**`・`src/reducer/**`・`src/store/**`・`src/ir/types.ts`・`package.json`・Service Tag の置き場所）を誰も触らない決まりなので、**並列作業が必要とする形の変更を、始まる前に 1 回でまとめて入れる**。これが契約コミット。中身は「形」と、形を変えると同時に直さないと壊れる最小限の振る舞い（規則 (v)）だけにする。本物の部品（`ClaudeExecutor` など）の実装は各列の仕事。

| # | 項目 | 触る共有ファイル | なぜ今この形か | 後から足すと |
|---|---|---|---|---|
| 1 | D17：`run.created` に Plan の材料 | `schema/types.ts`・`schema/event.ts`・`engine/simulate.ts`・`stream/server.ts` | プロセスをまたぐ再開（M2 の受け入れ「クラッシュ再開込み」）に要る。今は decode で余分なキーが落ちるので先入れの抜け道がない | 既存イベントの欄なので 4〜5 箇所（型・Schema・書き手 2・試験）。ただし既に書かれたログとの互換が要るようになる |
| 2 | D4：`run.failed` の理由の欄と `check_inconclusive` | `schema/types.ts`・`schema/event.ts`・`engine/decide.ts`・`engine/simulate.ts` | 本番で失敗の理由を人に見せる最初の場所（CLI・SSE）。今は `simulate.ts` の `failureReason` がログを読み直して推測している | 欄は 4〜5 箇所、失敗の種類は 1 種で 4 箇所（型・Schema・`decide`・試験の一覧） |
| 3 | 規則 (v)：`node.failed`・`node.completed` で `executions` の行を閉じる | `store/events.ts` | 再試行を本番で有効にする前の必須条件（W0c-R1）。`ClaudeExecutor` は本物の遅延提出を起こす | 1 箇所だが、無いまま本物の実行器を入れると生き返りが起きる |
| 4 | W0b-N5：`checkSpecDigest` を検査の中身から計算 | `ir/types.ts`・`ir/dsl.ts`・`ir/check-specs.ts`・`ir/doctor.ts` | 本物の検査器（`SnapshotToolRunner`）が `proof_cache` を引き始めると、申告の値が誤ヒットの原因になる | IR の形の変更なので、原稿・試験の IR すべて（後になるほど増える） |
| 5 | `quota.observed` | `schema/types.ts`・`schema/event.ts`・`reducer/reduce-run.ts` | M2 の受け入れ（technical-decisions の 249 行目）に「枠イベント記録の確認」がある。`claude` の `rate_limit_event` を捨てずに残す場所が要る | イベント 1 種で 7 箇所（型 2・Schema 2・reducer 1・試験 2〜3） |
| 6 | 部品の要求の形と Tag の置き場所 | `engine/services.ts`・新規 `quota/ledger.ts` | 並列の列が同じ Tag に別々に欄を足すと衝突する | 要求の欄 1 つで、部品の数（本物＋台本）だけ触る |
| 7 | D3 の `doctor` への昇格 | `ir/types.ts`・`ir/doctor.ts`・`engine/plan.ts` | 本番の原稿で最初に当たる規則。`ir/types.ts` は並列中に触れない | 診断コード 1 つで 3 箇所＋試験 |
| 8 | `tla@0.0.22`（開発用） | `package.json`・`pnpm-lock.yaml` | #20。持ち主の決定「範囲を限って試す」 | — |
| 9 | 本番の入口を 1 本に（W0c 監査 B10） | 新規 `engine/start.ts`・`engine/plan.ts`・`stream/server.ts` | Run を作る処理を 1 つの関数にする：`doctor` → D3（と B4 の retry の検査）→ D19 → `run.created` に cast・policy・env を記録 → `drive` はそこから作った `Plan` と cast だけを使う。試運転もこの関数を通す | 入口が増えるたびに同じ検査を写すことになる |
| 10 | tool の再開でキャッシュを引く（W0c 監査 B12） | `engine/drive.ts` | W0b-N5 で `checkSpecDigest` が中身から決まるので、`toolRunning` の再開と通常の実行の前に `lookupProof` を引き、当たれば検査を走らせずに `check.finished`・`proof.issued`・`node.completed` を書く | W0b-N5 の前に入れると、定義の違う検査を同じ証跡として再利用してしまう |

**入れないもの**：D5・D6 の `doctor` への昇格（§8）、`run.created` 以外の再開の仕組み（起動時に未終端の Run を拾う役。エンジン列の仕事）、QuotaLedger の判断（取り置き枠・配役のシフト。M4）。

## 1. D17：`run.created` に Plan の材料を記録する

```ts
"run.created": {
  readonly graph: GraphIR;               // 今の optional の unknown をやめて必須に
  readonly parentRunId?: string;
  readonly mode: "simulate" | "live";    // preparePlan の mode（D19）
  readonly cast: Cast;                   // 配役そのもの（accountId を含む。秘密ではない）
  readonly policy: RepoPolicy;
  readonly policyDigest: string;         // policyDigestOf(policy)。再開時に計算し直して照合
  readonly env: {
    readonly baseTreeSha: string;
    readonly toolchainDigest: string;
    readonly depsDigest: string;
  };
}
```

- **なぜこの形か**：`drive` は `Plan` を引数で受け、ほかから読まない（D17）。再開する側は `run.created` だけから `preparePlan(graph, policyDigest, env, mode)` を呼び直せ、同じ `Plan` が得られる。`cast` は本物の実行器が配役（ベンダー・モデル）を選ぶのに要る。`policy` は値ごと残す（digest は戻せず、再開時に `doctor` の配役規則を当て直すには値が要る）。
- `graph` を必須にする：今 `graph` を書かないのは `POST /runs`（`server.ts:154`）だけ。M2 本体で Run を作るのは CLI（`fcktory run`）なので、サーバーの `create` は `graph`・`cast`・`policy`・`env` を受け取る形に変えるか、M2 では外す。**案：外す**（使っているのは試験だけ。Run を作る入口を 1 つにする）。迷った点 §10-1。
- 互換：本番のログはまだ無い（M2 は未出荷）ので、旧形式の読み替えは作らない。試験の手組みログ（`run.created` を書く 47 箇所）は `test/support` の 1 関数に寄せてから形を変える。
- `graph` の Schema は今の `Schema.Unknown` のまま。再開時の検査は `doctor`（`MALFORMED_GRAPH_IR`）に任せる。GraphIR 全体の Schema を書くと `ir/types.ts` と二重になる。
- 受け入れ：別プロセスで再開する試験（Run を作って `aiRunning` の途中で駆動部を止め、新しい `ManagedRuntime` で `run.created` から `Plan` を作って `drive` を呼ぶ）が、同じプロセス内の再開（E3a の law）と同じ終わり方になる。

## 2. D4：失敗の理由の欄と、検査の判定不能

```ts
"run.failed": {
  readonly failure: FailureKind;
  readonly cause?: {
    readonly nodeId: string;
    readonly scope: ReadonlyArray<Seg>;
    readonly why: "unwired_port" | "ship_blocked" | "node_failed" | "budget" | "defect";
    readonly port?: string;    // unwired_port・ship_blocked のときのポート
  };
}
```

- `FailureKind` に **`check_inconclusive`** を足す。tool が `inconclusive` で終わったときの停止の出口は今 `failure: "refusal"`（`decide.ts:143`）で、「AI が断った」と区別できない。D3 で `inconclusive` から出る辺は禁止なので、この種類は「検査の環境不良で止まった」だけを指す。合流の優先順位（停止 → 未配線 → 配線済み）は変えない。
- `cause` は `decide` が終端を決めるときに分かっている事実だけを書く。`simulate.ts` の `failureReason`（ログを逆にたどって理由を推測する 20 行）は `cause` を読むだけになる。
- `cause` を optional にする理由：Gate 待ち中の部品の不具合（`run.cancelled`）や、サーバーからの取り消しには対象のノードがない。
- `node.failed` には欄を足さない（`failure` で足りる。詳細は `actor.activity` と実行器のログ）。
  - **改訂（M4-4a-3 の後）**：本物の試しで、CLI が起動直後に落ちた原因が記録から分からなかったので、任意の `detail`（印字できる 1 行、500 字まで）を足した。入るのは終了コードかシグナルと、標準エラーに見つけた**決まった診断の名前だけ**（`ENOENT`・`EACCES` などの符号と失敗した呼び出しの名前、「知らないフラグ」など。一覧は `src/sandbox/ai/last-words.ts`、3 つまで）。標準エラーの文は一切引用しない：工場の知らない秘密（`Authorization` や `Cookie` の値など）は伏せようがないため（`68c68e9` の監査）。AI の入力には渡さない。重い指摘を挙げながら進む答えを出して断られた審査は、その後どの理由で失敗しても、最後に断った提出の重さ・件数・指摘の番号（5 件まで）を先頭に入れる。場所は AI の書いた文字で、工場の知らない秘密が入りうるので入れない（`a7d0f47` の監査）。

## 3. 規則 (v)：ノードの終わりと `executions` の行を同じトランザクションで閉じる

- `store/events.ts` の `append` で、`node.failed`・`node.completed` を書くとき、同じ Run・同じ `nodeId`・同じ正規化済み scope で `status IN ('running', 'sealing')` の行を閉じる（どちらも `closed`。`failed` と分けても読み手がいないため）。`execId` の有無に頼らない（ブローカーが書く `node.failed{schema_unmet}` にも、駆動部が書く `node.failed{lease_lost}` にも効く）。
- 規則 (ii) は**ストアでも守る**：`append` は、ノードが `sealing`（ブローカーが `exec.sealing` を書いた後）のとき、そのノードへの `node.failed` を拒否する。駆動部の側の確認（`drive.ts` の `startAi` は畳み込み直して「ノードがまだ `running` なら」書く）だけでは、確かめてから書くまでの間にブローカーの `seal` が入る隙間が残る（レビュー指摘、模型 §4 の `sealedWorkKept` で再現）。拒否された駆動部は (iii) のとおり畳み込み直し、`Resume aiSealing` で封印を仕上げる。ブローカー自身の `node.failed{schema_unmet}` は `running` の行からしか書かれないので、この拒否に当たらない。
  - 受け入れ（RED 先行）：実行器が `failed` を返す直前にブローカーが封印する固定例で、`node.failed` が書かれず、ノードが封印済みとして完了する。今はノードが `failed` になり、再試行で 2 回目の実行が起きる。
- **W0c-R1 の受け入れ条件**（台帳どおり、RED 先行）：
  1. `node.failed{timeout}` → attempt 2 の `node.started` → 旧 `execId`（x1）の `seal` が `{ accepted: false, reason: "not_running" }` を返し、ログに `exec.sealing` が増えず、ノードは `{ execId: x2, attempt: 2, status: "running" }` のまま。今は `sealing` になる（実測済み）。
  2. `rejectSubmission` が上限に達して `node.failed{schema_unmet}` を書いたら、同じ行の後の `seal` も拒否される（今は `failed` に更新済みで通らない。回帰として固定）。
  3. 模型 `models/run-writers.tla.ts` の `closeRowWithNode`・`logDecides` を外すと反例が出ること（§4）。
- `executions` の状態の語は今の `running`・`sealing`・`failed`・`closed`・`cancelled`・`superseded` のまま。スキーマの変更はない。

## 4. #20：tla-ts の模型（3 者の書き込みの順番）

### 4-1. 置き方

- `models/run-writers.tla.ts`：模型本体（約 240 行、fcktory のコードは import しない手書き）。`src/` の外で、`tsconfig.json` の `include` に入らないので型検査とミューテーションの対象外。先頭の `// fallow-ignore-file unused-file` で fallow の到達判定から外した（tla の検査器がパスで読むため。`.fallowrc.jsonc` は変えていない）。
- `scripts/check-models.ts`（`pnpm models`）：全規則つきで通ること、規則を 1 つずつ外した写し（`models/.out/`、git 管理外）で狙った性質の反例が出ることを確かめる。`verify` の品質ゲートには入れない。2026-12-28 からは、借りた機械の `diff` と `cold` の前に自動で流す（`docs/verify.md`「模型の検査」）。設計を変えるときは、今までどおり親が手でも回す。
- `tla` は `0.0.22` の Exact Pin（devDependency）。npm の `tla` には別物の `1.0.0` と dev 版が大量にあるので、`^` にしない。

### 4-2. 模型の中身

原稿は `par(main: impl → check c → gate → ship, shadow: check c)`。impl は AI で、起動は 2 回まで（実装の `retry: { max: 1, on: ["timeout"] }` への縮約。D16 の `max` は 2 回目以降の起動の数。契約の監査 N4）、check c は `pass`・`fail` のどちらでも Gate へ進み（人が報告を見て決める）、ship は c の機械証跡と、出荷するツリーへの承認を要る。

| 書き手 | アクション |
|---|---|
| 駆動部 | `startImpl`（取り込み＋行を開く）・`timeoutImpl`・`sealImpl`・`checkMain`・`startShadow`・`finishShadow`・`openGate`・`decideEnd`（最後の畳み込みから終わり方を決める）・`appendEnd`（書く。この 2 つの間に他の書き手が入れる） |
| ブローカー | `submit(execId)`（行が `running` なら `exec.sealing`） |
| 承認 API | `answerGate(source)`（カードの `sourceTreeSha` が古いこともある）・`cancel` |
| ストア | 終端の重複拒否、Gate 待ち中の `node.*` 拒否。アクションではなく各書き込みの中の検査 |

| 性質 | 内容 | 守る規則（外すスイッチ） |
|---|---|---|
| `noRevival` | 封印中・完了のノードの `execId` は今の attempt のもの（W0c-R1） | (v) `closeRowWithNode` |
| `sealedWorkKept` | ブローカーが封印した提出を、後の `node.failed` が捨てない。駆動部の timeout は「畳み込んで `running` を見る手」と「`node.failed` を書く手」の 2 手 | (ii) をストアで守る `logDecides` |
| `atMostOneTerminal` | 終端のイベントは 2 つにならない | RunMachine の終端の拒否 `terminalGuard` |
| `isRunning` ⇝ `_settled`（活性） | 走っている Run は、いつか Gate 待ちか終端に着く（終端がちょうど 1 つ、の「少なくとも 1 つ」の側） | D7 の代償：shadow は必ず終わる `shadowEnds` |
| `noCrashOnRefusal` | 拒否された書き込みを `run.failed{crash}` にしない。**確かめているのは「拒否が起こりうること」だけ**で、反例はスイッチをそのまま映す。畳み込み直して決め直す流れはどのアクションにもない | (iii) `refoldOnRefusal` |
| `noNodeEventRefusedAtGate` | Gate 待ち中に駆動部の `node.*` が拒否されない（E18） | D7 のバリア `gateBarrier` |
| `shipNeedsMainProof` | shadow の結果で本編が出荷されない | D6・B5 `shadowIssuesNoProof` |
| `shipNeedsLatestApproval` | 出荷は最新の承認が、出荷するツリーを承認したときだけ | §3-7 `verdictReadsSource` |
| `noOpenRowAtTerminal` | 終端の Run に `running` の行が残らない | （外す版なし。今の `append` の既存の処理） |

### 4-3. 結果（2026-12-20、Node 26.15.1、1 分平均の負荷 30〜45 の中で）

| 版 | 結果 | 反例の長さ | 時間 |
|---|---|---|---|
| 全規則つき | 通過（468 状態。最初の版の報告の数は途中経過の行を拾っていた） | — | 2.6〜5.7 秒 |
| (ii) をストアで守らない（駆動部の確認だけ） | `sealedWorkKept`：起動 → timeout を受けて畳み込み、`running` を見る → 提出（封印中）→ `node.failed` を書く | 5 状態 | 1.1〜3.2 秒 |
| (iii) なし | `noCrashOnRefusal`：… → 承認 → `decideEnd` → 取り消し → `appendEnd` が拒否されて crash を書こうとする | 10 状態 | 3.6〜3.8 秒 |
| (v) なし | `noRevival`：起動 x1 → timeout → 起動 x2 → x1 の遅延提出で `{execId:1, attempt:2, sealing}`（実測と同じ形） | 5 状態 | 3.0〜3.2 秒 |
| バリアなし | `noNodeEventRefusedAtGate`：shadow 実行中に Gate が開き、shadow の完了が拒否される | 8 状態 | 3.4〜4.8 秒 |
| shadow が証跡を出す（今の実装） | `shipNeedsMainProof`：本編の c が `fail`、shadow の c が `pass` → 承認 → 出荷（段階 7 の既知の欠陥 W0c-A-B5 と同じ形） | 11 状態 | 3.8〜5.6 秒 |
| 承認のツリーを見ない | `shipNeedsLatestApproval`：古いカードの `sourceTreeSha` で承認 → 出荷 | 9 状態 | 3.4〜4.1 秒 |
| shadow に時間の上限がない | 活性 `isRunning`：shadow が止まり、バリアが Gate を開かないまま | 8〜10 状態 | 3.3〜3.8 秒 |
| 終端の拒否なし | `atMostOneTerminal`：取り消し 2 回 | 3 状態 | 2.6〜3.8 秒 |

`pnpm models` 全体で約 30 秒（9 回の検査）。これは `run-writers` だけだった 2026-12-20 の値。4 つになった 2026-12-28 は、4 コアの機械で全体が約 7 分（31 回の検査。本物の `decide` を読む 2 つが大半）。

### 4-4. 模型で分かったこと・分からないこと

- **今の実装に当てはめると**：(ii) は**満たしていない**。`drive.ts` は畳み込んで `running` を確かめてから別の書き込みで `node.failed` を書き、ストアはノードの状態を見ないので、その間の封印を捨てる（最初の版の模型は確認と書き込みを 1 手にしていて、この隙間を見落とした。レビュー指摘）。§3 のとおり契約コミットでストアに拒否を入れる。(iii) も満たしていない：`drive` の `tapError` は、取り消しと競合して拒否された書き込みも部品の不具合として `run.failed{crash}` を書きにいく（ストアが拒否するので終端は 1 つのまま。害は「駆動部が失敗で終わる」こと）。W0c は同じプロセスで取り消しを送らないので起きない。→ `m2-resume` で直した（拒否は畳み込み直して `decide` し直す。台帳 §22）。
- **「最新の一致するものだけが効く」の「最新」**：この原稿では承認の後すぐ出荷なので、「最新」と「どれか一致するもの」の違いを作れなかった。違いが出るのは amend で Gate が 2 回開く原稿で、reducer が前の周回の承認を消している（§3-7）。模型を大きくしないため、ここは今の law（`ship-attestations`）に任せる。
- 模型は手書きなので、本物の `drive.ts` とずれうる。各アクションの注釈に設計書の節を書き、ずれは監査で見る。本物の `decide` を import する模型（前の試用の `real/`）は par 4 枝で終わらなかったので、ここでは使わない。
- 止める規則（前の試用の推奨どおり）：1 本が 60 秒か 1 万状態を超えたら、調整せずに模型を小さくする。

## 5. W0b-N5：`checkSpecDigest` を検査の中身から計算する

- `ToolNodeIR` に **`command: readonly [string, ...Array<string>]`**（Tool Box の argv）を足し、`checkSpecDigest` は作者が書く欄から**DSL が計算する欄**に変える：
  `checkSpecDigest = sha256(canonicalJson({ checkId, command, exitCodePortMap（キー順）, covers（重複なし・順序づけ）, gitMetadata }))`。
  - `timeoutMs`・`exclusiveResources`・`label`・`station` は入れない（結果の意味を変えない）。`gitMetadata` は入れる（検査が見るものが変わる）。
- `StepDef` の tool からは `checkSpecDigest` を外す（型で書けなくする）。`compileGraph` が `policyDigestOf` と同じ `effect/crypto` の経路で計算する。
- `doctor` は手組みの IR に対して計算し直して照合する（新しい診断コード `CHECK_SPEC_DIGEST_MISMATCH`）。`CONFLICTING_CHECK_SPEC` は「同じ `checkId` で中身が違う」に意味が変わる（digest が中身から決まるので、比べる欄が 1 つで済む）。
- `proof_cache` のキーには既に `check_spec_digest` が入っている（`sql.ts:69`）。変わるのは値の出どころだけで、表の形は変えない。
- `toolchainDigest`・`depsDigest` は `ToolRunner.fingerprint` が返す（形は今のまま）。本物の中身（Node・`vp`・`fallow` の版と lockfile の hash）は隔離列の `SnapshotToolRunner` の仕事。
- 受け入れ：コマンドだけが違う 2 つの原稿で `checkSpecDigest` が変わり、`proof_cache` を引き当てない（今は作者が同じ文字列を書けば当たる）。手組みの IR で digest を書き換えると `doctor` が `CHECK_SPEC_DIGEST_MISMATCH`。

## 6. `quota.observed`

```ts
"quota.observed": {
  readonly vendor: Vendor;
  readonly accountId: string;
  readonly status: "allowed" | "allowed_warning" | "rejected";
  readonly utilization?: number;    // 0〜1
  readonly resetsAt?: number;       // Unix ms
  readonly window: string;          // rate_limit_type（例 "seven_day"）。§12-2 で必須にした
}
```

- `claude` の stream-json の `rate_limit_event`（`status`・`utilization`・`resetsAt`）と、`system/api_retry` の `usage_limit.resets_at` を同じ形にする。M2 は `claude` だけ。`codex` は M4 で足した。`agy` は枠切れの形をまだ見ていないので読まない（`vendor` の欄があるので型は変わらない）。
- **Run のイベントにする**（観測した実行の scope・`nodeId`・`execId` つき）。`events.run_id` は `runs` への外部キーなので、Run の外の記録にするなら別の表が要る。M2 では「記録できれば十分」なので、ログの 1 種にして、横断の読み取りは `readFeed`（`gseq` 順）で行う。QuotaLedger の取り置き枠はこのイベントから作る（§17。3c で M2 に入れた）。記録の前の値の整え方（範囲外・負の `resetsAt` を落とす）は §12-2・§17。
- reducer は `RunState` を変えない（`usage.reported` と同じ扱い）。`REQUIRES_RUNNING` には入れない（Gate 待ちでも観測は来うる）。
- 書くのは駆動部：実行器は観測を値で返し（§7 の `observe`）、駆動部がイベントにする（Layer は `EventDraft` を書かない、W0c §4-2）。
- 名前は `quota.observed` 1 種だけにする。`quota.*` を増やすのは QuotaLedger が判断を記録するとき（M4）。

## 7. 部品の要求の形と Tag の置き場所

本物の部品は**新しい Tag ではなく、今の Tag の別の Layer**にする（W0c §4-3 の `Layer.mergeAll(ClaudeExecutor, SnapshotToolRunner, …)`）。契約コミットで変えるのは、本物が要るのに要求に無い欄だけ。

| Tag（置き場所） | 足す・変えるもの | 本物の Layer（担当） |
|---|---|---|
| `AiExecutor`（`engine/services.ts`） | 要求に `binding: RoleBinding`（`plan` の `cast` から）・`timeoutMs`・`observe: (o: AiObservation) => Effect<void>`。`AiObservation` は `spawned`・`activity`・`quota` の 3 種で、駆動部が `actor.*`・`quota.observed` にする。結果の `failed` の `failure` は今の `FailureKind` のまま（`timeout`・`idle_stalled`・`no_submit`・`rate_limited`・`quota_exhausted`・`sandbox_violation`・`secret_detected`・`cli_version_mismatch`・`auth_required`） | `ClaudeExecutor`（隔離列）：`SandboxDriver.open` の中で `claude -p`。`src/sandbox/claude/*` の純関数を使う |
| `ToolRunner`（同） | 要求に `baseTreeSha`（差分検査用、`proof_cache` のキーの一部）と `command`（§5） | `SnapshotToolRunner`（隔離列） |
| `GateDesk`・`Shipper`・`MapSource`（同） | 変えない | M3・M4 |
| `BrokerHost`（同） | `open` の戻りを `Broker`（in-process の関数）から、Box に渡せる口 `{ socketPath } \| { handler }` に広げる。`BoxSpec.broker` の `host` に入るのが `socketPath` | `BrokerHostLive`（隔離列。`serve-socket.ts`） |
| `Secrets`（同） | 変えない（本番は乱数） | `SecretsLive` |
| `SandboxDriver`（`sandbox/types.ts`、`m2-iso` のまま） | エンジンからは見えない。`ClaudeExecutor`・`SnapshotToolRunner` の Layer の内側で provide | 隔離列 |
| `QuotaLedger`（新規 `quota/ledger.ts`） | `observe(o) → Effect<void>` と `admit(binding) → Effect<"go" \| { waitMs: number }>`（現行の形は §17）。配役のシフトは M4 | `QuotaLedgerNoop`（常に `go`）と、取り置き枠つきの `quotaLedgerLayer`（§17。3c で足した） |

- `SimulationError` は「部品自身の不具合」の意味で本物でも使うので、名前を **`PartDefect`** に変える（今 9 ファイル 52 箇所。並列で各列が増やす前に）。
- 迷った点 §10-3：`observe` を要求の欄にするか、`AiOutcome` に観測の列を返すか。前者は Gate 待ちの通知や `actor.activity` の逐次の SSE に要るので、前者にする。

## 8. D3・D5・D6 の `doctor` への昇格

- **D3（`INVALID_TOOL_PORT`）は契約コミットで `doctor` に移す**。本番の原稿で最初に当たる規則で、par・map・shadow に関係しない。診断コードを足すには `ir/types.ts`（`DoctorDiagnosticCode`）を触るので、並列作業の前にしか入れられない。`preparePlan` からはこの検査を消し、`doctor` を通った原稿だけが `preparePlan` に来る前提にする（`simulate` の入口は既に `doctor` を通している）。
- **D5（`AMBIGUOUS_JOIN_EXIT` など）と D6（`SHADOW_SIDE_EFFECT_FORBIDDEN`）は段階 7 まで待つ**。理由：
  - （M2 の時点の理由）本番の入口は D19 で par・map・shadow を全部拒否していたので、入れても本番では効かなかった。par・shadow は M4-1b-3 で解禁し、今も拒否するのは map だけ（`m4-parallel.md` §1）。試運転で効かせるには、規則の意味（合流の 4 分類、shadow の深さ）を段階 7 の実装と同時に決める必要がある。
  - 段階 7 は M3 の前、M2 本体の並列作業が終わった後なので、`ir/types.ts` を触っても衝突しない。
  - 今コードだけ予約すると、生成元のない診断コードが残る。

## 9. 実装の順番（承認の後）

1. `test/support` に `run.created` を書く 1 関数を作り、手組みログ 47 箇所を寄せる（振る舞いは変えない）。
2. RED：W0c-R1 の受け入れ 1・2、D17 の別プロセス再開、W0b-N5 の受け入れ、D3 の `doctor` 診断、`check_inconclusive` と `cause` を期待する `decide` の固定例。落ちた出力を記録する。
3. 共有ファイルの変更（§1〜§3、§5〜§8）を 1 コミットで。
4. `verify fast`、`verify diff --base 8d19f1e` を 1 回。生き残りは `--only` で潰す。
5. `pnpm models` を回し、結果を報告に添える。

見積もり：共有ファイル約 15、試験の手直し約 20 ファイル。W0c の修正（監査の結果）が先に `m2-w0c` に入るので、その後で rebase してから 3 に進む。

## 10. 迷った点

**親の回答（2026-12-20）**：設計を承認。1 は「外してよい。ただし Run を作る処理は 1 つの関数（表の 9）にまとめる」。2〜5 は案のまま。模型の fallow 除外はファイル先頭のコメントのまま。B10・B12 を契約コミットに足す（表の 9・10）。B4 の retry の検査は `doctor` に移す（§8 の D3 と同じ扱い）。


1. **`POST /runs` を外すか**（§1）：外すと Run を作る入口が CLI だけになり、`run.created` の欄を必須にできる。残すなら API でも `graph`・`cast`・`policy`・`env` を受け取ることになり、サーバーが `preparePlan` と同じ検査を持つ。案は「外す」。M3 の Threadbear 連携で API から Run を作る必要が出たら、そのとき足す。
2. **`run.failed.cause` の `why` の語彙**：5 語にしたが、`budget` と `node_failed` は `failure`（`budget_exceeded`・その他）から分かるので冗長かもしれない。冗長でも、読む側が `failure` との組み合わせを解釈しなくて済むほうを選んだ。
3. **`observe` の置き場所**（§7）：要求の欄にした。
4. **`quota.observed` を Run のイベントにするか、別の表にするか**（§6）：Run のイベントにした。Run に属さない観測（起動前の `claude auth status` など）は M2 では記録しない。
5. **模型を本物の `decide` につなぐか**：つながなかった。3 者の順番の問題は `decide` の中身に依らず、本物をつなぐと par 1 つで状態が爆発する（前の試用）。

## 11. 契約の監査 1 回目の後に足した課題（2026-12-20）

- **本物の `ClaudeExecutor` の単位の課題（契約の監査 N2）**：提出を受け付けた後で、封印を安全に仕上げられない場合の戻り値がない。今の `AiExecutor.seal` はツリーと使用量か、部品の不具合しか返さず、封印中のノードへの `node.failed` は規則 (ii) が拒否する。封印直後の秘密の検査（`secret_detected`）や Box の消失（`lease_lost`）で止める経路を、`seal` の戻り値とストアの扱い（封印中のノードを失敗にしてよい場合）として決める。再試行してよいかも、その単位で決める。
- **QuotaLedger の単位の課題（契約の監査 N3）**：失敗した AI の利用量と `actor.finished` を誰が記録するか。今は、ブローカーが先に `schema_unmet` を書くと、駆動部は利用量を書かない。提出したときも `run` の値は捨て、`seal` の値を使う。使用量をいつ確定し、再開時にどう取るかを決める。
- **本物の `ClaudeExecutor` の単位の課題（追補 2 の監査 N3）**：ブローカーが `submit_<port>` を受けた瞬間（や `schema_unmet` で閉じた瞬間）を実行器に知らせる口が、`Broker`・`BrokerHost` の型にない。3a-1 では実行器が submit を受けたら Box を止めてツリーを取り込むので、その合図が要る。本物の実行器（3a-2）の形を見てから、ポートの型を足すか、実行器がストアを見るかを決める。
- **M3 と各部品の単位の課題（追補 2 の監査 N4）**：`ToolRunner.fingerprint` のエラー型が `never`（本物の SnapshotToolRunner では失敗しうる）。`AiNodeIR.executorDigest` と `instructions.digest` を照合していない。`QuotaLedger` で待っている間の取り消しと、終端の後に届く観測の扱い。
- **M3 の課題（追補 2 の監査 H1）**：出荷の claim と `Shipper.ship` の間に `run.cancelled` が入ると、ログは取り消しで終わるのに外の出荷（PR の作成・マージ）が起きうる。出荷と取り消しのどちらを優先するかは、出荷の照合（M3）と一緒に決める。
- **本物の `ClaudeExecutor` の単位の課題（追補 2 の監査 R2-N2）**：`AiExecutor.run` を始めた後に届いた `run.cancelled` で、走っている AI を止める経路が駆動部にない（B2 の検査は始める前だけ）。本物の `claude -p` は数分走るので、そのまま利用枠を使い切る。`Bells.durable` で Run の終わりを見て `run` の fiber を interrupt し、Scope で Box を止める作りを、隔離列の 3a（Box を止める仕組み）と一緒に決める。

## 12. 追補 2（縦の一本の結果から、2026-12-20）

縦の一本（`spike/REPORT.md`、本物の claude で AI → 検査 fail → 差し戻し → AI → 検査 pass → Gate → completed）はエンジンを変えずに通ったが、本物の部品が要る「形」が 25 行見つかった。並列の部品の作業（隔離列の 3a など）の前に、共有ファイルの変更を 1 回で入れる。2 つの commit に分ける：**12-1（指示・入力・検査の出力）**と **12-2（その他）**。Run ごとの駆動 lease（REPORT 4-1・4-4）は次の単位、Box を止める仕組み・世代つき sweep・TreeStore は隔離列の単位。

### 12-1. 指示と入力、検査の出力（REPORT #1・#2）

- **指示の登録簿**：`startRun` の要求に `instructions: { [executorId]: { template, digest } }` を足す。入口は `digest` が `template` の SHA-256 であることを確かめ、`run.created` に記録する（D17 と同じく、再開は記録だけを使う）。live では原稿の AI のすべての `executorId` に指示が要る（無ければ拒否）。試運転では任意（台本は指示を使わない）。雛形の埋め込み（入力をどう文章にするか）は実行器の仕事で、エンジンは雛形と入力を渡すだけ。
- **入力**：`AiRequest` に `instruction`（雛形、試運転では無いこともある）と `input` を足す。`input` はログから作る：
  - `ports`：この Run でノードごとに最後に提出された port と値（`exec.sealing` の `port`・`output`。前の周回のものも含む）。
  - `checks`：検査ノードごとに最後の結果（`check.finished` の `checkId`・`status` と、あれば検査の報告）。差し戻された AI は、ここから落ちた検査の出力を読む。
- **検査の出力**：`ToolRunner.check` の `exited` に任意の `report: ArtifactRef`（`kind: "check_report"`、中身の digest と置き場所の URI）を足す。駆動部は検査の結果と同じトランザクションで `artifact.created` を書き、`check.finished` に `reportId`（その `artifactId`）を載せる。報告の中身はエンジンの外（成果物置き場）にあり、ログは参照だけを持つ。

### 12-2. その他（REPORT 3a・3b・3c・他）

- **submit の時点でツリーを固める（3a-1・3a-8）**：イベントの欄は足さない。`exec.sealing` はブローカーが submit を受けた瞬間に書くもので、その時点ではまだツリーが固まっていないため。代わりに、実行器は submit を受けたらその exec の Box を止めてから（freeze か終了）、ストアのトランザクションの外で作業木を取り込み、`run` の結果 `submitted.treeSha` として返す。駆動部はそのツリーで、`seal()` を呼ばずに `exec.sealed`・`node.completed` を書く（今まで `run` の treeSha は捨て、後で `seal()` を呼んでいた）。`AiExecutor.seal` は再開の時だけ呼ばれ、「その exec の Box が止まっていること」を前提にする。Box を止める仕組みは隔離列の単位（ここでは要求と型だけ）。
- **封印を拒否する経路（3a-9、§11 N2）**：`AiExecutor.seal` の戻り値に `rejected{ failure: "secret_detected" | "sandbox_violation" }` を足す。ストアは封印中のノードへの `node.failed` を、この 2 つの失敗に限って受け付ける（それ以外は今までどおり `NodeSealed`）。
- **使用量（3a-2・3a-3、§11 N3）**：使用量は観測（`observe` の `usage`）で逐次 `usage.reported` にする。`run`・`seal` の戻り値の使用量は、観測で記録していないぶんだけを書く。`Resume aiRunning`（lease_lost）でも `actor.finished` を書く。
- **`BrokerHost`（3a-4）**：in-process 用（`handler`）と Box 用（`socketPath` が必須）で型を分ける。
- **キャッシュの再利用（3b-1）**：キャッシュから引いた証跡は `proof.issued` に `reusedFrom: { runId, seq }` を載せる。
- **`quota.observed`（3c-1）**：`rate_limit_event` の実物に合わせ、窓ごとに 1 件（`window` は必須）。`resetsAt` は ms。外の値は丸め・検査してから記録し、範囲外の値で Run を落とさない。
- **その他**：`Seg.iteration` が 1 始まりであることを型に書く（他-1）。`SimulationError` → `PartDefect` に改名し、span 名を `fcktory.engine.node.*` に（他-2、§19-3 で見送ったもの）。`GateDesk.present` に `policyDigest`（他-3）。
- **既定の再試行（4-3、親の決定）**：増やさない（隠れた再試行は利用枠を使う）。M2 の受け入れで使う参照の原稿に `retry: { max: 1, on: ["lease_lost"] }` を明示する。CLI も自動では再試行しない。

## 13. Run ごとの駆動 lease（REPORT 4-1・4-4、2026-12-20）

縦の一本の fake-double で、同じ Run を 2 つの制御プロセスが drive すると、片方が健全な Run を壊した（4-1）。sweep が無くても、重なった drive は互いの書き込みを拒否させ、`run.cancelled` を書きうる（4-4）。

- **持ち主**：制御プロセスは起動ごとに 1 つの **controller id** を持つ（`Controller` サービス、`services.ts`。与えなければプロセスごとにランダムな id を作る）。`drive` は Run を書く前に、ストアの `drive_leases`（`run_id`・`holder`・`generation`・`expires_at`）を 1 トランザクションで取る。生きている lease（`expires_at > now`）があれば、持ち主が誰でも（同じ controller の別の drive でも）`RunRefused`（何も書かない）。取るたびに `generation` が 1 増える。期限の長さは正の有限の ms に限る。
- **生きている lease**：取る・延ばす・`liveControllers`・fence の照合の 4 か所とも「`generation` が同じで `expires_at > now`」で揃える（監査 B2）。
- **更新と手放し**：drive の間は期限の 3 分の 1 ごとに `expires_at` を延ばす（同じ `generation` で生きている行だけ）。延ばせなければ（期限が切れた、またはほかの持ち主に取られた）drive を止める。期限が切れた持ち主は、誰も取っていなくても止まる。その間に隔離列の sweep がその controller の Box を回収したかもしれないからである。止まった Run は終わりのイベントなしで running のまま残り、次の drive が再開する。終わるときは期限を 0 にして手放す。行は消さない（`generation` を戻さないため）。既定の期限は 30 秒。持ち主が kill されたら、次のプロセスは期限の後に引き継ぐ。
- **fencing（する）**：lease だけでは、期限が切れた後に戻ってきた古い持ち主（GC の停止、スリープ、負荷）が書ける。追補 2 の B1 でストアは状態に合わない書き込みを拒否するが、古い持ち主が読んだ状態のままでも正しく見える書き込み（次のノードの `node.queued`・`node.started`、終わりの `run.failed{crash}`・`run.cancelled`）は通ってしまう。そこで drive の fiber の書き込みには、持っている `generation` を付ける（`DriveFence`）。ストアは append と `openExecution` のトランザクションの中で照合し、生きていなければ `LeaseLost` で拒否する。駆動部は `LeaseLost` を規則 (iii) の拒否として畳み込み直すのではなく、何も書かずに drive を止める（`RunRefused`）。fencing は駆動部の書き込みだけで、HTTP（Gate の答え・取り消し）とブローカーの書き込みには付けない（持ち主とは別の書き手で、状態の検査で守る）。ブローカーは drive の中で開くので、開くときに `DriveFence` を外す。`DriveFence` はそれ以外では drive の fiber 全体に伝わる（部品の中の書き込みも fence される）。狭めるのは、部品が書き込みを持つ本物の実装（3a）を見てからにする。
- **外への副作用（監査 B4 で書き直した）**：駆動部は外の部品（`AiExecutor.run`・`seal`、`ToolRunner.check`、`GateDesk.present`、`Shipper.ship`、`MapSource.keys`）を呼ぶ直前に、いつも lease が生きていることを確かめる（`ensureFence`）。再開（`Resume`）の手は claim を書かずに部品を呼ぶので、この照合が要る。ただし、照合から部品の呼び出しまでの間や、**部品が動いている最中に lease が切れた場合の二重実行は、手元の fencing では防げない**（外の世界の書き込みはストアのトランザクションに入らない）。そのため **M3 の本物の `Shipper` は、外の側の冪等性を前提にする**：ブランチ名を Run とノードから決める、作る前に既存の PR を探す、GitHub の操作に冪等キーを付ける。AI・検査の二重実行は利用枠と時間の浪費で済み、結果は封印と状態の検査で 1 つしか採られない。
- **隔離列の世代つき sweep との関係**：sweep の「世代」は controller id と同じものを使う。Box の名前に controller id を入れ、sweep は「期限の切れていない lease を 1 つも持たない controller」の Box だけを回収する。その一覧はストアの `liveControllers(now)` で引く。自分の controller の Box は、自分が drive していない Run のもの（取り残し）だけを回収する。lease の `generation` は Run ごとの番号で、Box の名前には入れない。
- **再開の試験**：`crash.test` の子プロセスは、本番の既定と同じくプロセスごとにランダムな controller id で、既定の長さ（30 秒）の lease で drive する。kill の後、試験は残った lease の期限を切らしてから次のプロセスを起こす（期限の後の引き継ぎの経路を試す）。期限を短くすると、計測と混雑で遅れた子が自分の lease を切らして止まる（B2 の規則）ので、短くしない。
- **残すこと**：持ち主の生死は期限でしか分からない（別のホストの制御プロセスは想定しない。SQLite のファイルは 1 台の上）。期限の前に引き継ぐ手段（強制の takeover）は作らない。

## 14. 本物の ToolRunner（REPORT 3b-1・3b-4、2026-12-20、監査 1 回目の後）

`src/tools/snapshot-runner.ts`（殻）と `src/tools/check-outcome.ts`（純関数、安全の中核）。

- **流れ**：封印したツリーを TreeStore で使い捨ての作業木に展開 → Tool Box（`network: none`、作業木と toolchain の `mounts` を読み取り専用で同じパスに見せる、`runtimeMaxSec` は検査の `timeoutMs` を秒に切り上げ）で command を実行 → 終了コードを port に写す → 出力を報告（`ArtifactRef`、`check_report`）として書く → 作業木を消す。Box が走った検査は、port で終わっても失敗しても（時間切れ・crash・`check_unmapped_exit`・`check_inconclusive`）出力を報告に残す。`CheckOutcome` の失敗にも任意の `report` を足し、駆動部は `artifact.created` を `node.failed` の前に書く（レビュー #6）。Lima の VM で、spike の足し算のリポジトリを実際に検査して確かめた（正しいツリーは pass、間違ったツリーは fail、テストの無いツリーと skip だけのツリーは `check_inconclusive`）。
- **port の決め方**：終了コードの port、無ければ `default`（どちらも自分の鍵だけ）。どちらも無ければ失敗の種類 `check_unmapped_exit`（足した）。Box が時間切れなら `timeout`、メモリ切れ・止められたなら `crash`。map が自分で名指ししていない 128 より大きい終了コードも `crash`（下の「シグナル」）。
- **判定の観測と表示の報告を分ける（監査 B1・B4）**：0 件の判定はログの文字列では行わない。`node --test` の検査には、駆動側が報告用の spec レポーター（stdout）と、判定用の TAP レポーターを足す。TAP の出力先は駆動側が作ったファイル（作業木とは別の所。別の UID の Box が書けるよう、駆動側が先に group 書き込み可で作っておく）。Box にはそのファイルだけを読み書きで見せる（ディレクトリは見せない。Box はファイルを消せず、FIFO や symlink に差し替えられず、隣に何も残せない。レビュー #17・#18・#23）。駆動側は作った時の記述子を持ち続け、そこから読む（2 往復目 R2-B2）。読む前に通常ファイルか確かめ、16 MiB を超えるもの・短い読み取りは拒否する。ファイル全体を読む（node は coverage の表を集計の後に書くので、末尾だけでは集計を落とす。レビュー #19・#26）。判定はそのファイルの最後の `# pass N` だけを読む。`pass` でも N が 0 か、集計が無ければ判定できない（テストが無い、全部 skip・todo、途中で落ちた）：表に関係なく失敗 `check_inconclusive`（監査 B3）。`node --test` 以外の道具は観測しないので、0 件を見分けない。
- **node のテストモードの形（2 往復目 R2-B1）**：受け付けるのは `node --test …`（`--test` が最初）だけ。その後ろの `--test-…` の node のオプション（`--test-name-pattern=…` など）とパターンは通す。`--` より後ろは読まない。それ以外の綴りや位置（`--test=true`、`--test_…`、別のオプションやスクリプトの後ろの `--test`）、検査自身のレポーター（`--test-reporter…`）は、駆動側が何を走らせるか確かでないので、Box を開く前に `PartDefect`。
- **起動の失敗（2 往復目 R2-B3、レビュー #25）**：command はドライバの node（`boxTools.node`）か、toolchain の `mounts` の中にある実行権のある通常ファイル（Box でも同じパスに見える）でなければ Box を開かない（toolchain の command は Box の中のパスなので、ホストの同じパスを見てよいのは同じパスで見せる `mounts` の中だけ）。`node --test` は TAP の見出し（`TAP version`）を最初に書くので、Box が終わって見出しが無ければ node は起動していない（起動器の失敗）：表を見る前に `PartDefect`。stderr の文言では判定しない。node 以外の command が Box の中で起動に失敗した場合は、起動器の終了コードと区別できない（ドライバの `BoxExit` の課題、§14-1）。
- **判定の版（2 往復目 R2-B4）**：判定の規則の版（`JUDGE_VERSION`、3b-2 の監査で `judge-3`）を、ランナーの toolchain の指紋（`toolchainDigest`）に入れる。規則が変わったら上げる。古い規則の証跡は指紋が違うので再利用されない。本物の版から指紋を求めるのは 3b-2。
- **観測を信じる範囲**：TAP のファイルは Box から書けるので、テストのコードが書き換えられる。ここで守るのは「誤って 0 件を pass にしない」「ログの文字列で誤判定しない」までで、テストのコードの不正は下の「検査として信じる範囲」の話。テストを 1 件も登録しないテストファイルは node が「1 件通った」と数えるので見分けられない。
- **報告**：stdout と stderr を届いた順に、バイトのまま残す（UTF-8 に直さない。分割された多バイト文字・不正なバイト列もそのまま。MIME は `application/octet-stream`）。既定 1 MiB を超えたら真ん中を切り、前半（上限の半分、切り捨て）と後半（残り）と、切ったことの注記を残す（報告は上限ちょうどと注記の分を超えない。R2-N1）。両方の流れを最後まで読めたことが成功の前提：読めない、または Box が終わってから 1 つの期限（既定 5 秒、両方の流れを合わせて。R2-B5）のうちに終わらない（切り離された子がパイプを握る）なら `PartDefect`（Box のエラー）。報告の書き込みの失敗も `PartDefect`。報告の URI は `pathToFileURL`。
- **command**：argv[0] は toolchain の `commands`（自分の鍵だけ）で Box の中の実体に解決する。名前の無いもの、実体がホストに無いもの（Box の中で起動できず exit 1 が fail に読まれるため）は `PartDefect`（Box を開かない）。Box の `PATH` と読み取り専用の `mounts` も toolchain が決める（3b-5。Mac の Tool Box は broker が無いと node の場所を見せないため）。toolchain の指紋を本物の版から求めるのは 3b-2。
- **まだできないこと**：`gitMetadata: "sanitized_ro_head"`（無菌の `.git` を見せる）の検査は実行前に `PartDefect` で断る（`.git` 無しで走らせてその digest の証跡にしない。M2 では未対応）。ツリーの大きさ・ファイル数・取り込みの時間の上限（3a-1 の監査 N3）は TreeStore の側の課題。Mac の Seatbelt では未確認。Linux で作業木を `/work` に見せる仕組みは隔離列の単位で、入ったら `cwd` と mount をそれに合わせる。

### 14-1. 記録した課題（3b-1 の監査 1 回目）

- **シグナル（N2、Lima で実測）**：LinuxBwrapDriver の Box で、`process.exit(143)` と本物の SIGTERM（`process.kill(process.pid, "SIGTERM")`）は、どちらも `{ code: 143, signal: null, reason: "exited" }` になった。区別できない。今は「map が名指ししていない 128 より大きい終了コードは crash」で両方を crash にしている（本当に 143 で終わる道具は map に 143 を書けば port になる）。区別するのは隔離列の `BoxExit` の改善の課題。
- **検査として信じる範囲（N3、M3 の必須検査の設計の課題）**：今の証跡が保証するのは「封印したツリーで、指定の command が、宣言どおりの終了コードを返した（node --test なら 1 件以上が通った）」までである。テストの内容と実行範囲は保証しない。封印したツリーの中のテスト・依存（`node_modules`）・設定は AI が書けるので、例えば `require("helper")` の先を常に真を返す実装に替えると、fail が pass になる（ツリーの SHA も変わるので、キャッシュの誤用ではない）。`{"0":"pass","default":"pass"}` のような表は、表どおりに証跡になる（空の `describe` は通ったテストが 0 件なので判定不能になる。テストを 1 件も登録しないファイルを node がファイル単位で「1 件通った」と数える例とは別。2 往復目 R2-N3）。出荷の必須検査で「所定のテストを走らせた」まで求めるなら、信頼側で決めたテスト・依存・設定、対応するレポーター、成功の終了コード、未実行の扱いを組にして検査仕様（`checkSpecDigest`）に入れる必要がある（費用：道具ごとの設定の管理、正当なテストの変更の扱い）。そうしないなら、「検査はツリーが申告した結果を証明するだけで、テストの中身は別の審査（人の Gate、レビューの AI）が保証する」という分担を設計書に明記する。M3 の必須検査の設計で決める。
- **時間（N4）**：Box の時間の上限は秒の整数なので、`timeoutMs` は秒に切り上げる（2,500 ms → 3 秒）。指定の ms を過ぎても秒の内なら pass になりうる。ms の厳密な上限が要るなら、別のタイマーと確実な回収が要る。
- **報告の秘密（N5）**：検査の出力はそのまま報告に残る（Box の env に認証の値は渡していない）。報告は AI の入力からも参照される。保存先の権限と保持期間を決め、既知の秘密を保存前に除くかは、隔離列の secret-scan と合わせて後で決める。
- **証拠（N6）**：1 回目の commit（`202810b`）には、実装前に落ちた試験の記録が無かった（純関数の試験はモジュールが無いことで落ちた）。監査の修正では、`202810b` の src に新しい試験を当てて 10 件が落ちることを確かめてから直した（台帳 §26-2）。

## 15. 取り消しで走っている AI を止める（追補 2 の R2-N2、2026-12-20）

隔離列の本物の ClaudeExecutor の設計から出たエンジン側の約束。

- **取り消し・終わり**：駆動部は `AiExecutor.run` を「その Run が終わる（`completed`・`failed`・`cancelled`）」と競争させる。終わりは Bells の durable のベルごとに snapshot を見て知る（待つ前にベルを購読するので取りこぼさない）。ベルは同じ Bells の書き手しか鳴らさない（別のサーバー・別のプロセスの取り消しは鳴らない）ので、ベルが無くても 1 秒ごとに snapshot を読み直す。lease の更新のたびにも Run の終わりを見て、終わっていれば drive を「終わった Run」として返す（検査や Gate の待ちでも止まる。監査 B1）。Run が先に終われば `run` の fiber を interrupt し、駆動部は何も書かない（使用量は観測で書き済み、`actor.finished` も書かない）。手は規則 (iii) の `Refused` で終わり、次の畳み込みで終わった Run には手が無い。`waiting_gate` は終わりではない（並列の枝の Gate で AI を止めない）。
- **実行器の約束**：interrupt されたら Box を止め、何も返さない（Effect の interrupt なので返す値は無い）。止め方は隔離列の 3a が作る。
- **lease を失ったとき**：drive の更新の競争（§13）が drive 全体を interrupt するので、走っている AI も同じ経路で止まる。
- **部品の戻り値（監査 B2・B3）**：駆動部は部品の戻り値を丸ごと渡さず、タグごとに自分の値（ツリー、失敗の種類、使用量）だけを写す。`sealRefused` は `seal` が `rejected` を返したときに駆動部だけが付ける（`run` が余分な欄を返しても、seal の拒否にはならない）。`run` の失敗が、先に届いた提出に負けた（ストアが封印中のノードへの失敗を拒否した）ときは、`run` が返した未観測の使用量だけを 1 回記録し、`actor.finished` は封印の結果と一緒に 1 回書く。
- **取り消しの直前に返った使用量（監査 N1、記録）**：`run` が返る直前に Run が取り消されて閉じると、`run` の戻り値の使用量は閉じたログに書けない。本物の ClaudeExecutor は「使用量は返す前にすべて `observe` で記録し、戻り値の残りは 0」という形にする（隔離列の 3a）。
- **閉じた Gate の提示（監査 N2、記録）**：提示の直前の読み直しで Gate がもう閉じていても（取り消し、回答済み）、提示はする。通知の側が閉じたカードを除く前提とする。
- **再開の seal で作業木が無い**：`seal` の拒否に `lease_lost` を足した（`SealRejection`）。駆動部は seal の拒否で書く `node.failed` に `sealRefused: true` を付ける。ストアは封印中のノードへの `node.failed` を、`secret_detected`・`sandbox_violation`、および `sealRefused` の付いた `lease_lost` に限って受け付ける。印が要るのは、再開で走っていた AI に書く `lease_lost` と区別するため：その間に提出が届いて封印中になったら、提出が勝つ（契約の監査 B3）。再試行するかは原稿の `retry`（`on: ["lease_lost"]`）に任せる。
- **Gate の手の順（lease の監査 R2-N1）**：Gate を開いた後の提示も、AI と同じく「ログを読み直してから lease を照合し、すぐ部品を呼ぶ」順にした。

## 16. 本物の指紋と証跡の再利用（REPORT 3b-2・3b-3・3b-5、2026-12-20）

`src/tools/fingerprint.ts`（純関数、安全の中核）と `src/tools/snapshot-runner.ts`（測る殻）。

- **何を測るか**：ToolRunner は組み立てのときに 1 回だけ測り、以後 `fingerprint` はその値を返す（`fingerprint` のエラー型は `never` のまま。測れなければ Layer の組み立てが `PartDefect` で失敗する）。
  - **ドライバの node**：Tool Box（`network: none`、toolchain の `mounts` と `PATH`、空の作業ディレクトリ。umask に関係なくグループが読めるよう `0o2750` にし、終わったら消す。消せなくても失敗にしない。監査 #1・補足 B4。scratch は呼ぶ側が先に作る（共有グループの setgid のディレクトリ）。無ければ作らずに組み立てが失敗する：ランナーが作ると Box のグループのものにならないため）で `node -p` を走らせ、`process.version`・`arch`・`platform`・`versions` の JSON を得る。0 で終わらない、何も出さない、64 KiB を超える出力は失敗。出力は JSON として読み、空でない文字列の `version`・`arch`・`platform` と、値がすべて文字列で `node` を含む `versions` が無ければ失敗（純関数 `probeProblem`。途中で切れた出力や `-p` を無視するシムを node の指紋にしない。監査 B5）。Box の中のパスはホストの同じパスとは限らない（Linux は `nodePrefix` を `/opt/fck/node` に見せる）ので、ファイルの hash ではなく Box の中で測る。Box を使うのは、`commands` のどれかがドライバの node を指すときだけ。
  - **`mounts` の中の command**：ホストの実体ファイルの SHA-256（`mounts` は同じパスで見せるので、ホストのファイルが Box で走るものと同じ）。mount から command までの途中に symlink が 1 つでもあれば使わない（mounts の外や、Box では別のファイルを指しうる。監査 B1）。最後の成分は `O_NOFOLLOW` で開き、同じ記述子で通常ファイル・実行権を確かめて読む。
  - **走らせない command**（ドライバの node でも、`mounts` の中の実行可能な通常ファイルでもない。`..`・`.`・空の区切りを含むパスも `mounts` の外とみなす。監査 #4）：`unusable` と記録する。検査ではこれまでどおり Box を開く前に `PartDefect`。検査で走らせてよいのは、組み立てのときに走らせてよいと測った command だけ（`unusable` と測ったものは、後でファイルが現れても走らせない。監査 B2）。`mounts` の中の command は、走らせる直前にもう一度同じ確かめ（symlink 無し、実行可能な通常ファイル）をして、組み立てのときと同じ SHA-256 でなければ走らせない（消えた、symlink や別の中身に替わった、実行権が外れた。補足 B2）。
  - **ドライバの node の別名**：`node` 以外の名前でドライバの node を指しても、検査は `node --test` の形の検査と TAP の観測を行う（監査 B3）。
  - **依存**：`lockfile`（ホストのパス）のバイトの SHA-256 → `lock-<hex>`。依存の無いリポジトリは `lockfile: null` → `no-deps`（明示が要る。省略はできない）。通常ファイルでない、64 MiB を超える、読めないときは組み立てが失敗する（監査 N1）。
  - **`PATH` と `mounts` の形**：`PATH` は 1 つ以上で、どれも `:` を含まない綺麗な絶対パス（空の要素・`.`・相対パスは作業木を探すため）。`mounts` は `/` 以外の綺麗な絶対パス。違えば組み立てが失敗する（純関数 `toolchainProblem`、監査 B6）。
- **組み立てた後の変更**：ランナーは toolchain を `snapshotToolRunnerLayer` を呼んだ時点で複製し（補足 N1）、検査はその複製で走らせる。呼ぶ側が後で `commands`・`path`・`mounts` を書き換えても、指紋と実際の Box は食い違わない（監査 #2）。
- **指紋の形**：`toolchainDigest` は `toolchain-<sha256>+judge-3`（ドライバの node を別名でも node として観測するよう判定が変わったので版を上げた。監査 B3）。hash するのは `{ driver: "<ドライバ名> <ホストの arch>", commands: [[名前, Box のパス, 実体]...（名前の順）], path, mounts }` の JSON。`driver` を入れるのは、ドライバの node を使わない toolchain では Box で測らないため、OS の違いが他から入らないから（監査 #3）（`PATH` と `mounts` は順も含める）。判定の規則の版（`JUDGE_VERSION`）は末尾にそのまま残す（§14、R2-B4）。名前・パス・node の版・ファイルの中身・`PATH`・`mounts`・判定の版・lockfile のどれが変わっても、`proof_cache` の鍵が変わり、証跡は再利用されない。
- **呼ぶ順（3b-3）**：Run を作る前に ToolRunner を組み立て、`runnerEnv(baseTreeSha)`（`src/engine/start.ts`）でその指紋を `startRun` の `env` にする。`drive` は冒頭で runner の指紋と記録された `env` を比べ、違えば `RunRefused`（これまでどおり）。CLI の `fcktory run` もこの順。
- **確かめたこと**：単体（偽の Box）で、同じ toolchain の 2 回目の Run は検査を呼ばず `reusedFrom` が付き、node の版・lockfile・`PATH` を変えた runner では再び検査すること、別の runner の指紋で始めた Run を drive が拒否すること。Lima の VM（LinuxBwrapDriver、本物の Tool Box）で、Box で測った値がホストの同じ node の出力と一致し、同じツリーの 2 回目は再利用され、lockfile・`PATH` を変えると Box で再び検査されること。
- **残すこと**：
  - 指紋は組み立ての時点の値。走っている間に node や `mounts` の中身が差し替えられても気づかない（toolchain は信頼側の置き場所で、AI は書けない前提）。
  - `mounts` の中の command がシェルの起動スクリプトなら、hash はスクリプトだけで、その先の実体は入らない。`mounts` の中の他のファイル（ライブラリ）も入らない。node 以外の道具を足すときに、版を測る口を足す。
  - lockfile は依存を入れたときの元を呼ぶ側が渡す。`node_modules` の実体は指紋に入らない（Box に見せる仕組みも、まだ無い）。
  - Mac の Seatbelt：Tool Box は broker が無いと node の場所を見せないので、node の置き場所を `mounts` に入れないと測れない（組み立てが失敗する）。未確認。

## 17. 最小の QuotaLedger とゼロスロット待機（単位 3c、2026-12-20）

持ち主が日中の対話に使うサブスク枠を工場が食い潰さないための、M2 の最小版。`src/quota/policy.ts`（純関数、安全の中核）と `src/quota/ledger.ts`（Layer）。配役を別ベンダーへ移すのは M4 のまま。

- **覚えるもの**：`(vendor, accountId)` ごとに、窓（`window`）ごとの最新の報告 1 件（`status`・`utilization`・`resetsAt`）と、それを見た時刻 `observedAt`。
  - 報告はログの順（`gseq`）に畳み、同じ窓では後のものが勝つ。時刻（`ts`）は比べない：時計が戻っても、新しい `rejected` を古いものとして捨てない（監査 3c #5・#9）。時刻が数でない報告は捨てる。見た時刻は、書かれた時刻と読んだ時の今のうち早いほう（時計が先に進んでいた間の報告を未来の時刻にしない。#10）。
  - `utilization` は数でなければ同じ窓の前の値を引き継ぎ、0〜1 に丸める（無限大は 1。#11）。`resetsAt` は、数でない・見た時刻より後でない（明示の 0、ベンダーより進んだ時計）なら無いものとし、クールダウンで待つ（#4・#8）。負・非有限の `resetsAt` は、駆動部の `quotaOf` が丸める前に落とし、ログに書かない（0 と混同しない。監査 3c B2）。窓は永続の HashMap に持ち、報告ごとに写さない（#2）。
- **待つかどうか（`admitOf`。同じアカウントで動いている AI が 0 本のとき）**：アカウントの窓のうち、まだ終わっていないものが 1 つでも「`rejected`」または「`utilization + reserveRemaining >= 1`（境界ちょうども待つ。100 万分の 1 単位の整数で比べ、二進小数の誤差で 18% と 82% が外れないようにする。監査 3c B3）」なら待つ。`allowed_warning` だけでは待たない。
  - 窓が終わる時刻は `resetsAt`。無ければ `observedAt + fallbackWaitMs`（クールダウン）。どちらも `observedAt + maxWaitMs` を超えない（5138 年の `resetsAt` でも永久には止まらない。3a-3 監査 N2）。`resetsAt <= now` の窓は何も止めない。別の窓に古い `rejected` が残っていても、その窓が終われば外れる。
  - 待ち時間は止める窓のうち最も長いもの。1 ms 未満にはせず、`maxWaitMs` を超えない。観測の無いアカウントは `go`。
  - 既定は `reserveRemaining` 0.20（残枠が 20% 以下になったら待つ。上の等号と同じ）、`maxWaitMs` 14 日、`fallbackWaitMs` 60 秒。`reserveRemaining` は数でなければ既定、0〜1 に丸める（大きいほど安全側）。長さは正の有限でなければ既定、そうであれば整数 ms に切り上げ、1 ms 未満にしない（1 ms 未満の長さは epoch 桁の時刻に足しても消えるため。監査 3c B4）。クールダウンは上限を超えない。`admitOf` は渡された設定も `policyOf` で読み直し、今が数でなければクールダウンを返す（#11）。
  - クールダウンが明けたら一度は起動する：枠が分からないまま止め続けると、新しい報告（AI が走って初めて届く）が永久に来ないため。起動した AI が再び `rejected` を報告すれば、また待つ。
- **同じアカウントで並ぶとき（M4-1b-3 監査 F1）**：動いている AI の使用量は、まだ報告に出ていない。そこで `admit(binding, beside)` に、同じ `(vendor, accountId)` で動いている AI の数を渡す。1 本以上なら、上の決まりに次を足す。
  - 残りが分からない → 待つ（クールダウン 1 回分ずつ）。先の 1 本の報告か終わりを待つ。分からないのは次のどちらか。
    - まだ終わっていない窓の報告が 1 つも無い（観測なし・全部期限切れ）。
    - `resetsAt` より前にクールダウンか `maxWaitMs` で終わった窓があり、その終わりの時刻以後に見た、まだ終わっていない窓の報告が無い（監査 F1-b）。報告はどの窓のものでもよい（CLI がその窓を報告しなくなっても、1 本ずつのままにならない）。`resetsAt` を過ぎた窓は本当に戻ったとみなし、数えない。
  - 使用率の分かる、終わっていない窓が 1 つでも `utilization + reserveRemaining + beside × perRunShare >= 1` → 待つ（100 万分の 1 の整数で比べる）。`perRunShare` は `QuotaPolicy` の設定で、既定 0.05、数でなければ既定、0〜1 に丸める。
  - それ以外（使用率の無い `allowed` を含む）→ `go`。
  - 数え方と聞き直しは駆動部（`m4-parallel.md` §6）。
- **Layer**：`QuotaLedgerNoop`（常に `go`）と `quotaLedgerLayer(options)`。後者は組み立てのときと、`admit`・`observe` のたびに、前回の続きから `readFeed` で全 Run の `quota.observed` を `gseq` 順に読んで畳む（新しい表は作らない）。別の drive・別のプロセスが書いた報告も次の `admit` で見える（#7 の後半）。`observe` は、駆動部が報告をログに書いた後に呼ぶので、読み足すだけでよい。状態はメモリだけで、再起動はログから作り直す。
- **駆動部（`startAi`）**：`QuotaLedger` が提供されていれば、claim（`node.queued`）の前に `admit` を聞く。`{ waitMs }` なら何も開かずに（claim も Box も `executions` の行も無し）待ち、待ち明けにもう一度聞き、`go` になってから claim する。
  - 待ちは Run の終わり（§15 の `untilRunEnds`：ベルと 1 秒ごとの読み直し）と競争する。待っている間に取り消されたら、手は `Refused` で終わり、次の畳み込みで Run は `cancelled` のまま終わる。AI は一度も起動しない（§11 の追補 2 監査 N4 のうち、待ちの間の取り消し）。
  - 待っている間も drive の lease は更新される（§13 の更新の競争は drive 全体にかかっている）。長い待ちも 1 分ごとに区切って `admit` を聞き直すので、別の Run の報告で窓が外れれば、その時点で起動する（#6）。
  - AI が `quota` を観測したら、駆動部は `quota.observed` を書いたうえで、書けた値（`quotaOf` で整えたもの）を `observe` で台帳にも知らせる（これまでどおり）。
- **確かめたこと**：単体（`test/quota/`）で、窓の独立、複数の窓の最長、期限切れの解除、取り置きの境界、`resetsAt` の欠落・遠すぎ・`NaN`、古い報告の無視、ページをまたぐ SQLite からの復元。結合（`test/engine/quota-wait.test.ts`、TestClock）で、`rejected` の窓の `resetsAt` まで AI を起動せず claim もせず lease を保ち、`resetsAt` で起動すること、待ち明けに聞き直すこと、待ちの間の取り消しで AI を起動せず `cancelled` で終わること。
- **残すこと**：
  - `RoleBinding.reservePercent`（役ごとの取り置き）はまだ読まない。取り置きは台帳全体で 1 つ。
  - 同時に動く AI の見積もり（M4-1b-3）は 1 つの `drive` の中だけ。別の Run・別のプロセスで同時に動く AI は数えない（その報告は次の `admit` で見える）。
  - `perRunShare` の 0.05 は見積もりで、測った値ではない。1 本がこれより多く使えば、取り置きに食い込む。
  - 使用率も窓もまったく報告しない CLI は、同じアカウントで 1 本ずつになる（codex は元から 1 本ずつ。`m4-parallel.md` §10）。`resetsAt` の無い窓は、`allowed` でもクールダウン（60 秒）で「分からない」になるので、ほかの窓が有効でも、その後の開始は次の報告か、先の AI の終わりを待つ。
  - 「分からない」の後は、どの窓の報告でも先へ進む。その報告が、終わった窓の残りを伝えるとは限らない。
  - 終端の後に届く観測（§11 の N4 の残り）は、これまでどおり書けずに捨てる（台帳にも知らせない）。
  - 燃料ゲージの投影（`Metric.gauge`）と、待ちを `quota.*` のイベントとして記録すること（M4）。
  - 1 件の `rejected` と遠い `resetsAt` で、そのアカウントは観測から最長 `maxWaitMs`（14 日）止まる（監査 3c #1）。Box の誤報でも同じで、手で外す口はまだ無い（外すには、同じ窓の `allowed` を書く口が要る。M4 の運用の口と一緒に作る）。
  - `resetsAt` の無い窓は、取り置きを超えていてもクールダウン（60 秒）ごとに 1 回起動する（監査 3c #3、上の「クールダウンが明けたら」の代償）。
  - 台帳は読み足しのたびに全種類のイベントを読む（`quota.observed` だけを読む問い合わせは `src/store` に足す）。本番では `fcktory run` が `quotaLedgerLayer` を provide する。

## 18. `fcktory run` の CLI と SSE 配信、M2 のクラッシュ再開の配線（2026-12-21）

M2 の部品を 1 本につなぐ入口。`src/cli/run.ts`（コマンドとフラグ）・`src/run/run-spec.ts`（入力の検証）・`src/run/live.ts`（本番の組み立て）。殻なので安全の中核には入れず、Mac と Lima の結合テスト（`test/cli/run.it.test.ts`、偽の claude）で確かめる。以下は先行レビューと M2 最終監査 1 往復目（台帳 §30）の後の形。

- **使い方**：`fcktory run --spec <file> [--run-id <id>]` で新しい Run を始め、`fcktory run --resume <runId> [--spec <file>]` で同じ状態から引き継ぐ。共通のフラグ：
  - `--state-dir`（既定 `.fcktory`）と、個別の上書き `--db`・`--work-dir`・`--home-dir`・`--broker-dir`
  - `--driver auto|mac|linux`
  - `--claude`（Box から見た claude。Linux の既定は `/opt/vendors/claude/bin/claude` と、その読み取り専用マウント。spec の `claude.mounts` はこれに足す）
  - `--token-file`、`--reserve`（既定 0.20）、`--lease-ms`（既定 30 秒）、`--listen 127.0.0.1:<port>`
  - `--json`（stdout は 1 行 1 つの JSON。HTTP サーバの要求ログ・起動ログは出さない）
- **状態フォルダ**：
  - `<state>/control/`（`factory.db`・`trees.git`・`scratch`・`reports`）は制御面だけのもので、0700。
  - Box の UID と共有するのは `work`・`broker`・`checks` だけ。Linux ではグループ `fck-tree` の 2770 にし、`<state>` 自身は 2750（通れるだけ）。Mac はすべて 0700。
  - 権限は CLI が新しく作ったディレクトリ（途中の親も 1 つずつ）にだけ付け、既にあるもの（`--db` の親など）は変えない。
  - 制御面のディレクトリ（`--db` の親など）は、`<state>` 自身やその上（作るときに 2750 になる）にも、共有ディレクトリや HOME の中・上にも置けない。Linux では、既にある制御面のディレクトリが自分だけのもの（0700）でなければ拒否する。共有ディレクトリと HOME には `fck-worker` が届くか（既にあれば書けるか、無ければ作る場所を通れるか）を、何かを作る前に確かめる。
  - Linux の HOME は既定で `/var/lib/fck/box-homes`（Box の UID が作る）。
  - spec の `repo` の中に置いた状態フォルダは拒否する（基底ツリーに入ってしまうため）。比べるのは、存在するいちばん深い親を realpath で解決したパスで、Mac では大文字小文字も区別しない。
  - `--resume` で DB が無ければ、何も作らずに拒否する。
- **spec ファイル**（JSON、通常ファイルで 16 MiB まで）：
  - `flow`（DSL の素のデータ。CLI が `compileGraph` する）、`cast`、`policy`
  - `repo`（スナップショットする作業ディレクトリ）か `baseTreeSha`（40 桁か 64 桁の小文字 hex）のどちらか一方
  - `instructions`（executorId → 指示文。digest は CLI が計算する）
  - 任意：`lockfile`、`toolchain`（既定は Box の node。Mac ではその install を読み取り専用でマウントする。Homebrew の node なら `Cellar`・`opt`・`lib` と `etc/openssl@*`（起動時に読む）だけで、`var` や残りの `etc` は読ませない。`/usr` などドライバが予約するパスの node ならマウントしない。AI Box にも同じものを足す（MCP ブリッジがこの node で動くため）。spec の `toolchain.commands` と `path` には、ドライバ自身の node（`/opt/fck/node/bin/node`）や `/usr` 配下も書ける）、`claude`（`mounts` の `box` はきれいな絶対パスで、`/` とドライバの予約パスを除き、重複なし。`tools` は claude の道具名で重複なし、`maxTurns` は 1〜100 の整数）、`quota`（枠切れのときの待ち方と切り替え方。`m4-quota-switch.md` §2 の「設定」。省いた項目は既定を埋めて Run に記録する）
  - 相対パスは spec ファイルの場所から解決する（`toolchain.mounts` も）。
  - `--resume` に添えた spec は `toolchain`・`lockfile`・`claude` だけを使う。グラフ・配役・方針は Run の記録が決め、drive は記録と違う toolchain を拒否する。
- **`cast` と `policy`**：
  - `RoleBinding`（`fallback` も）と `RepoPolicy` を項目ごとにデコードし、知らない項目は落とす。型の読み替えはしない。
  - `fcktory run` が動かせる AI は、claude をサブスクの setup-token で動かすものだけ。`anthropic`・`claude`・`subscription` 以外の役は拒否する。
  - `ClaudeExecutor` も `run` と `seal` で、`authProfile` が `subscription` でない束縛を `PartDefect` で拒否する（API キーの役がサブスクの枠を使わないように）。
  - 公開リポでのサブスク利用は、これまでどおり `doctor` が拒否する。
- **入力の検証**：Box・ストア・サーバ・状態フォルダを作る前に次を確かめ、だめなら `CliError.UserError` で終わる。
  - フラグ：`--spec` と `--resume` のどちらか、`--run-id` と `--resume` は同時に不可、Run id は D15、`--reserve` は 0〜1、`--lease-ms` は 1000 以上の整数、`--listen`
  - spec の上の項目、`flow` のコンパイル、`doctor`、live の Plan の規則（D19 の `map`。`par`・shadow は M4-1b-3 で解禁）、AI の指示の有無
  - Mac では、ソケットのパス（与えられたままのパスと realpath で解決したパスの両方を、UTF-8 のバイト数で数える）が 104 バイトに収まらない `--broker-dir`。`--claude` がきれいな絶対パスでないこと。Linux では、`fck-worker` ユーザか `fck-tree` グループが無いこと。
  - 部品やサーバが止めたときの理由は空にしない（使用中のポートなど）。
- **組み立て**（`liveLayer`、3a-5 の受け入れ試験と同じ原則）：
  - `storeLayer(db)` と `bellsLayer` を 1 つずつ作り、drive・ブローカー・HTTP/SSE サーバで共有する。
  - `Controller` はプロセスごとに `ctl-<uuid>`。`SandboxDriver` に同じ id を渡す。
  - `TreeStore`・`TreeDiff`（Box の作業木を開くのに、Linux は `openForReadingAs`、Mac は `openForReadingLocal`）
  - `SnapshotToolRunner`（新しい Run は `runnerEnv(baseTreeSha)` を `startRun` の前に取る）
  - `socketBrokerHostLayer`（`tokenFile` で秘密検査）、`Secrets`（`newCapability`）、`claudeExecutorLayer`、`sweeperLayer`（ドライバの掃除で、このストアに生きた lease の無い controller の Box と、その残り［Linux の options ファイル・failed のユニット、Mac の記録］を回収し、終わった作業木・HOME・ソケットを消す）、`quotaLedgerLayer({ reserveRemaining })`
  - `GateDesk` は開いた Gate を 1 行（`gateId`・`options`・`sourceTreeSha`・`policyDigest`）で知らせる。
  - `Shipper`・`MapSource` は M2 では無く、呼ばれたら `PartDefect`。
- **元のリポの取り込み**：`spec.repo` は、Box の作業木を開く `openForReading` を持たない別の `TreeStore`（同じ `trees.git`）でスナップショットする。利用者のリポの権限は変えない（Mac の `chmod`、Linux の `sudo -u fck-worker` をしない）。制御面のユーザだけが読めるリポ（0700）も取り込める。
- **`--listen`**：
  - ループバック（`127.0.0.1` か `localhost`）だけ。平文 HTTP と 1 つのトークンなので、外のネットワークには出さない。
  - 所有者トークンは環境変数 `FCK_OWNER_TOKEN` だけから読み、コマンド行には載せない。空白・制御文字の無い表示可能 ASCII で 16 文字以上。比較は SHA-256 にかけてから `timingSafeEqual`。
  - 同じ `WriteSql`・`ReadSql`・`Bells` の上で `factoryApiLayer` を開き、`listening` の行に実際の URL を出す（ポート 0 も可）。
  - Gate で drive が戻ったら、サーバがある間はログが進むのを待って drive し直す。HTTP の回答で先へ進む。HTTP の取り消しは、drive の lease 更新が Run の終わりとして拾い、AI の Box を止める（§15）。
  - `--listen` が無ければ、Gate で `waiting_gate` を出して終わる。
  - サーバを閉じるときは、200 ms の猶予の後に全部の接続を切る（SSE は自分では終わらないため）。
- **終わり方**：最後に `run.result`（`status` は `completed`・`waiting_gate`・`suspended`・`cancelled`・`failed`）を出す。Run の結果での終了コードは、`failed` が 1、利用枠切れで中断した `suspended` が 75、ほかは 0（M4-3a-4）。SIGINT・SIGTERM はスコープを閉じ、サーバ・掃除・Box・lease を片付ける。lease は `expires_at = 0` で手放すので、次の `--resume` は待たない。Run は終端にならずに残る。
- **再開**：
  - `--resume` は、殺されたコントローラの lease が残っている間（`RunRefused` の「driven by controller」）、1 秒ごとに drive をやり直す。
  - 待つ長さは、`drive_leases` の `expires_at` までと自分の lease の 2 倍のうち長いほうに、5 秒を足したもの（殺された側の lease が長くても待ち切る）。
  - 引き継いだ drive は、走っていた AI を `lease_lost` で閉じ、`retry` に従ってやり直す（§13）。
  - 提出（`exec.sealing`）の直後に殺されていれば、再開の `seal` で封印して先へ進む（3a-5）。
  - Box はどちらの場合も見張り（lifeline）が止める。
- **確かめたこと**（Mac の Seatbelt と Lima の bwrap の両方で、偽の claude と本物の SnapshotToolRunner・ブローカー・掃除を使う）：
  1. SSE で `run.created` から `gate.opened` まで（`actor.activity`・`usage.reported`・`exec.sealed`・`proof.issued` を含む）を受け、`seq` が 1 から欠けず、`GET /runs/:id/snapshot` と `reduceRun` の畳み込みが一致する。
     - `write_exclusive` の AI では、Gate の `sourceTreeSha` は AI の封印ツリーで、基底ツリーではない。
     - Gate への HTTP 回答で `completed` まで進み、SSE をつないだままでも時間内に終わる。
     - トークン無し・違うトークンは 401。使用中のポートは、理由付きの終了コード 1。
     - stdout は全部 JSON。状態フォルダの権限は上のとおり。元のリポ（0700、中に 0444 のファイル）の権限は変わらない。
  2. HTTP の取り消しで AI が止まり、`cancelled` で終わる。
  3. AI の実行中に `SIGKILL` → `--resume` が lease 切れを待ち、`lease_lost` の後にやり直し、検査 pass、Gate まで進む。
  4. 提出直後に `SIGKILL` → `--resume` が封印し、検査 pass、Gate まで進む（`node.failed` 無し）。
  5. SSE をつないだまま SIGTERM → 20 秒以内に終わり、lease を手放し、すぐの `--resume` が待たずに Gate まで進む。
  6. `--reserve 0.2` では使用率 90% の報告の後、次の AI がリセットまで待つ。`0.05` ではすぐ始まる。
  - 不正な入力の拒否は単体（`test/cli/run.test.ts`）で、`api_key` の束縛の拒否は `test/sandbox/claude-executor.it.test.ts` で確かめる。
- **残すこと**：
  - ドライバの掃除（sweeper と、再開の `seal` が作業木を読む前に呼ぶもの）はマシン全体の Box を見るが、生きている controller は自分のストアの lease でしか分からない。そこで M2 は 1 台にストア 1 つとし（§13）、`fcktory run` は起動時に `$TMPDIR/fck-stores/<pid>.json` で自分のストアを名乗り、別のストアの `fcktory run` が生きていれば拒否する（同時に起動したときの競合は防がない）。同じストアの別の Run が lease を取る前に開く検査の Box（ToolRunner の指紋の測定）は、別のプロセスの起動時の掃除に回収されうる。controller をマシン単位で知る仕組みは M3。
  - 殺されたコントローラの作業木と HOME は、引き継いだプロセスの掃除が `settleMs`（60 秒）の後に消す。それより早く終わるプロセスでは残り、同じストアの次のプロセスが消す。`checks` と `control/scratch` に残る検査の作業木と一時 index は、どの掃除も見ない（監査 N5。M3 で掃除に足す）。
  - lease 待ちの判定は `RunRefused.reason` の文言に頼っている（監査 N3）。`RunRefused` に理由の種類を持たせるのは `src/engine/start.ts`（中核）の変更なので、M3 に回す。待つ長さは、上のとおり `expires_at` を読むようにした。
  - `--resume` を spec 無しで呼ぶと、toolchain は既定、claude のマウントは Linux の既定だけ（Mac は無し）になる。始めたときと違えば、drive が拒否するか、AI が起動できない。設定を Run の外の設定ファイルに分けるのは M3。
  - `<state>` より上のディレクトリを Box の UID が通れるようにするのは、運用（provision）の側で用意する。
