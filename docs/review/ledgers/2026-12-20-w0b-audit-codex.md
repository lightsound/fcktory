> 監査の生の出力（Codex gpt-6.3-astra high、手引き付き）。監査スレッド `281bf22c`、対象 `08aeea9..f76a1f7`、2026-12-20 受領。親スレッド `1a6deea6` 経由で `/tmp/fck-parent/audit-17-codex.md` から転記した。処分は [2026-12-19-w0b.md](./2026-12-19-w0b.md) の「8. 第 2 回監査」。

**CHANGES_REQUESTED**

対象は `08aeea9..f76a1f7`。独立監査の結果、**Blocking 5件、Non-Blocking 6件**です。

`verify fast` は全6ゲート、3,420テストが通過しました。ただし、静的検査をすり抜ける不正な GraphIR と、正しい GraphIR を拒否する反例を実際に再現しました。#17 は修正後に再監査することを推奨します。

## [Blocking]

### B1. 戻り辺をループ外の ship に接続できる

**裏付けのある欠陥｜再現済み｜Composition**

- `src/ir/doctor.ts:535-541, 760-777`
- `docs/architecture-blueprint.md:95,241`
- 台帳 A-N7

次の正常な原稿をコンパイルします。

```ts
seq(
  loop(L, gate("g"), { repeatOn: ["pushback"] }),
  ship("s"),
)
```

その後、IR の2か所を書き換えます。

```ts
ir.loops.L.entryNodeIds = ["s"]
backEdge.toNodeId = "s"
```

`L.nodeIds` は `["g"]` のままです。

**実測は `doctor(...) → []`。**

```mermaid
flowchart LR
  subgraph L["loop L"]
    G["Gate g"]
  end
  G -->|approve| S["ship s"]
  G -->|"pushback・戻り辺として偽装"| S
```

戻り先が `entryNodeIds` に含まれることしか確認しておらず、その入口がループのメンバーかを確認していません。静的な差し戻し結線の保証が崩れます。

**修正方向**　`entryNodeIds ⊆ nodeIds` を必須にし、戻り辺の両端が同じループ内にあることを検証する。生成テストには入口と戻り先を同時に変更する履歴を追加する。

**反証条件**　ループ外のノードをループ入口にできるという明示的な契約がある場合。現在の仕様と DSL の出力にはありません。

### B2. `onExhausted` だけで Gate の前進禁止を回避できる

**裏付けのある欠陥｜再現済み｜Enforcement・Composition**

- `src/ir/doctor.ts:549-576, 823-835`
- `src/ir/dsl.ts:715-730`
- 台帳 A-N7、W0b-N3

`onExhausted` に ship を持つ Gate ループを作り、戻り辺だけを取り除きます。

```ts
ir.edges = ir.edges.filter(e => !e.isBackEdge)
ir.loops.L.backEdgeIds = []
```

`repeatOn: ["pushback"]` と、`g.pushback → s` の `onExhausted: true` 辺は残します。

**実測は `doctor(...) → []`。**

通常の戻り辺が存在しないのに、予算消尽時の前進辺だけが有効になります。さらに、同じ辺に `isBackEdge: true` と `onExhausted: true` を同時に付けても、入口の定義次第で受理されることを確認しました。

**修正方向**　消尽辺には同じ `(loopId, fromNodeId, fromPort)` の戻り辺を要求する。両フラグの同時成立を拒否し、消尽先が当該ループの外にあることも確認する。

**反証条件**　戻り辺なしで消尽辺だけを宣言できるという仕様が採用されている場合。現行 DSL はその形を生成しません。

### B3. 不正な `parent` と `loopId` が例外または誤受理を起こす

**裏付けのある欠陥｜再現済み｜Concepts・Enforcement**

- `src/ir/doctor.ts:570-576, 673-698`
- `src/ir/types.ts:134-151`
- `test/ir/graph-laws.oracle.test.ts:933-968`
- 台帳 B-B9a、W0b-N3

JSON として表現可能な入力で、以下を再現しました。

| 入力 | 実測 |
|---|---|
| `parent.id = {toString: 0}` | `TypeError: Cannot convert object to primitive value` |
| 消尽辺の `loopId = {toString: 0}` | 同じ TypeError |
| ID が `"undefined"` の loop に対して `parent = {kind:"loop"}` | 診断なし |
| ID が `"0"` の loop に対して `parent.id = 0` | 診断なし |
| ID が `"undefined"` の loop の消尽辺から `loopId` を削除 | 診断なし |

最後の例は、さらに `fromPort` を `repeatOn` に含まれない `approve` に変えても受理されました。

原因は `String(ref.id)` と `validLoops[edge.loopId!]` による暗黙の文字列変換です。欠落値と文字列 `"undefined"` の区別が失われています。戻り辺側には既に型検査があります。

**修正方向**　参照を引く前に `kind`、`id`、必要な `branch` を検証する。消尽辺も戻り辺と同じく `typeof loopId === "string"` と own property の存在を要求する。生成履歴に欠落、異型、文字列化不能な JSON オブジェクトを加える。

**反証条件**　doctor の入力が別の完全な実行時デコーダーを必ず通り、不正な GraphIR を例外なく報告する既存 law が撤回されている場合。

### B4. 閉路があると必須検査の診断が辺の配列順で変わる

**裏付けのある欠陥｜再現済み｜Composition**

- `src/ir/doctor.ts:870-902`
- `test/ir/graph-laws.oracle.test.ts:1374-1459`
- 台帳 W0b-N4、B-B13 の隣接ケース

次のグラフを作ります。`a` は検査 `c` を実行し、`s` は `c` を必須とします。

```mermaid
flowchart LR
  A["tool a / check c"] -->|pass| B["tool b"]
  A -->|ok| S["ship s / requires c"]
  B -->|pass| S
  S -->|shipped| A
```

閉路を作る最後の辺を追加する前は、診断なしです。追加後の結果は以下のとおりです。

| 辺の順序 | 診断 |
|---|---|
| 元の順 | `ILLEGAL_CYCLE(a)` |
| 逆順 | `ILLEGAL_CYCLE(a)` ＋ `UNKNOWN_REQUIRED_CHECK(s)` |

閉路上の最小 ID の報告自体は直っています。しかし、トポロジカルソートで処理できなかったノードを DFS の到達順に追加し、そのまま一度だけ支配判定するため、未計算の検査集合を空集合として読んでしまいます。

閉路があるため、どちらも実行前に拒否されます。受理可否への影響は確認していません。

**修正方向**　閉路を含む部分の支配判定を保留するか、固定点計算で定義する。閉路と必須検査を組み合わせた履歴で、診断全体を比較する。

**反証条件**　不正閉路がある場合は `ILLEGAL_CYCLE` 以外の診断を順序依存にしてよい契約が存在する場合。現在の構造検査 law の「doctor の答えは辺順で変わらない」と整合しません。

### B5. 新規 oracle が契約違反の回答を受け入れる

**裏付けのある欠陥｜比較部分で再現済み｜Enforcement**

- `test/ir/graph-laws.oracle.test.ts:1020-1095, 1205-1264`
- ORC-002、005、006、011、013

今回の oracle の model と check を一時コピーから取り出し、意図的に誤った観測値を入力しました。プロダクションへの変異は行っていません。

| 誤った観測 | check の実測 |
|---|---|
| 不正な `pattern: "["` を doctor と compilePortSchema が両方受理 | **pass** |
| 同じ不正スキーマを doctor が受理し、compilePortSchema が拒否 | violation |
| 重複辺に `MALFORMED_GRAPH_IR` と `UNKNOWN_REQUIRED_CHECK` を両方出す | **pass** |
| 正常な骨組みに誤って `UNKNOWN_REQUIRED_CHECK` を出す | **pass** |

スキーマの共有化は正しい方向です。ただし、両者が同じ誤りを持つ場合を判別できません。

重複辺についても、診断が一定であることだけを見ており、支配判定を行わないという採用済みの約束を検査していません。

**修正方向**

- 不正と決まっているスキーマには独立に拒否を要求する。
- `openExecution` まで到達する生成履歴を加える。
- 重複辺の場合は `UNKNOWN_REQUIRED_CHECK` を禁止する。
- 正常な骨組みでは必須検査が充足されることも確認する。
- 上表の誤回答を calibration にする。

**反証条件**　これらの正誤を区別する別の独立 oracle が、同じ入力領域と本番経路を既に保証している場合。既存の固定テストには一部の個別例がありますが、今回の生成 law の保証を代替できていません。

## [Non-Blocking]

| ID | 区分・箇所 | 現象、修正方向、反証条件 |
|---|---|---|
| N1 | 裏付けのある欠陥。`src/ir/doctor.ts:503-518` | **再現済み。** `(nodeId,port)` が `("a","b\u0000c")` と `("a\u0000b","c")` の異なる出口を同一視する。前者を戻り辺、後者を前進辺にすると、正常にコンパイルされた原稿が `MALFORMED_GRAPH_IR`。二重 Map か衝突しないタプル表現に変更する。NUL を禁止する契約があれば反証されるが、blueprint:248 は任意の文字列を許している。 |
| N2 | 裏付けのある欠陥。`src/ir/doctor.ts:166,233,1154`、`src/ir/port-schema.ts:115` | **再現済み。** 不正な2ポートの宣言順を逆にすると同一 digest で診断順が逆転する。同じポート内で不正な `pattern` と `multipleOf` のプロパティ順を逆にすると、報告される理由まで変わる。ポート列挙と子スキーマ走査をコード単位順にする。診断理由と順序を契約から明示的に除外するなら反証される。 |
| N3 | 裏付けのある欠陥。`src/ir/doctor.ts:607-615,675-680` | **再現済み。** par の2枝を同名にし、片方の子 map に両方のノードを入れると診断なし。`filter(...).flatMap(...)` が同名枝を合併している。枝名の一意性を確認し、親参照は1枝に解決する。重複名を同一枝として扱う契約なら反証される。 |
| N4 | 裏付けのある欠陥。`src/ir/check-specs.ts:42-54`、台帳:43 | **再現済み。** checkId `a` の衝突ノードが `b,z`、checkId `z` が `a,x` のとき、報告順は `a,x,b,z`。台帳の checkId 順にも全ノード ID 順にもならない。グループ順を明文化してソートし、複数衝突の生成履歴を追加する。各グループ内だけの ID 順が決定事項なら、台帳の訂正で足りる。 |
| N5 | 裏付けのある欠陥。`test/ir/graph-laws.oracle.test.ts:1686-1698,1762-1817,1854-1870` | **再現済み。** 「受理済みグラフを複製」という law の原稿に `@dev` があるのに Cast は空で、正常コピーでも `UNBOUND_ROLE` が出る。また `exit-map-reordered` は4種類中3種類で実際のキー順が変わらない。表の照合も複製元の1項目だけ。正常 Cast、実際に順序が変わるキー、表全体の比較を加える。受理済みという前提を外し、対象を1項目に限定する正式な仕様変更があれば反証される。 |
| N6 | 裏付けのある欠陥。`docs/review/ledgers/2026-12-19-w0b.md:77` | **再現済み。** 参照パイプラインに追加された `parent` は4つと記載されているが、実測は `review_par`、`dev_loop`、`audit_map` の3つ。3つを除いて旧 digest を再計算すると、旧イベント digest も完全一致した。台帳を訂正する。異なる参照原稿を計測した記録があれば反証される。 |

### 設計上の異議

`test/ir/graph-laws.oracle.test.ts:1811-1815` は、衝突診断に必要な検査名とノード ID に加え、英語の定型文と区切り文字まで固定しています。

台帳:173 では変異を検出するために比較を強化したと説明しています。しかし、W0b-6 が保証するのは検査定義の一意性と関係ノードの報告です。意味を保った文言改善まで失敗するため、機械判定に必要な項目を構造化して比較する方が適切です。公開メッセージの完全一致が正式な契約なら、この異議は取り下げられます。

### 未検証の仮説

今回の判定を左右する未検証仮説はありません。実装上の指摘は実行結果または比較部の直接確認に基づきます。

## Oracles 手引きの Shortcuts 全16項目

| 項目 | 判定 |
|---|---|
| Law after code | 一部懸念。新規ファイル冒頭:6-10 に law と限界の説明がなく、ORC-003 を満たさない。承認の時系列は未確認。 |
| Law as examples | 新規9本は概ね一般則。既存の固定 oracle は台帳 B-N10 の対象。 |
| Skipped design grammar | 証拠不足。複数 law と分岐を持つモデルで発動条件に該当するが、設計カードの記録を確認できない。 |
| Production first | 台帳:159,169 に RED 記録あり。旧コードでの実行は独立再検証していない。 |
| Unproven refactor | 同一シードでの移行前後の比較記録が不足。gap check は未実行。 |
| Re-asking an adopted law | 該当する証拠なし。 |
| Model hacking | 固定 digest・閉路報告の変更には根拠あり。診断文の固定は上記の設計上の異議。 |
| Unreachable claim | **該当。** N5 の受理済みグラフの前提が成立していない。 |
| Quiet exclusion | `graph-laws.oracle.test.ts:1071` は doctor の観測がなくても pass。コンパイル失敗と観測漏れを区別すべき。 |
| Pinned only | 既存分は B-N10。新規分でも重要な状態の到達保証が不足。 |
| Lowered budget | 既存の runs・seed の削減は確認されず。 |
| Inserted, not refactored | 共有化を確認。ただし doctor:1154 にポート列挙の別経路が残る。 |
| Unit test in an oracle file | 既存分は B-N10。新規ファイルに独立した通常テストは確認されず。 |
| “Pre-existing” as a dismissal | 今回の範囲内に、既存であることだけを理由に退けた証拠なし。 |
| No mutant | 台帳に原欠陥と変異の記録あり。ただしモジュール未存在による失敗は setup failure で、law による検出の証拠にはならない。gap check は未実行。 |
| An exit | 明示的な equivalent 扱いは確認されず。独立 gap check は未実行。 |

追加で、ORC-015 の到達保証について、新規9本のうち5本は `states` がありません。特にコンテナの入れ子、プロトタイプ名、閉路、ポート順変更の各条件は、固定回帰例に加えて構築履歴で保証すべきです。

ORC-012 が要求する全適用項目の判定記録、到達件数、非適用理由も、今回の台帳だけでは不足しています。

## 確認したこと

- [品質ゲート全6件と3,420テストの通過](work:3420 tests passed)
- TypeScript 6.0.3 の `tsc --noEmit` 通過。oracle ファイルも対象。
- `__proto__`、`constructor`、`toString` をノード・コンテナ・枝・スキーマのプロパティ名・`$defs` 名に使用。JSON 往復後も保持。
- `loop(map(x))` と `map(loop(x))` の親子関係と digest の区別。SHA-256 の再計算にも一致。
- 正しく形成された重複辺 ID の拒否と、辺順を逆にした場合の支配診断抑止。
- 正常な Gate の戻り辺・消尽辺の受理と、通常の `pushback`・`amend` 前進辺の拒否。
- 同じ検査定義、`covers` の重複・並べ替え、終了コード表の並べ替えを許容すること。
- 実 SQLite の `openExecution` と提出時と同じ Effect codec での検証。台帳の不正スキーマ8種類をすべて拒否し、正常なプロトタイプ名のスキーマを受理。
- 参照パイプライン215イベントの新旧 digest の整合性。固定値の更新自体は妥当。
- `git diff --check` 通過。監査対象の作業ツリーに変更なし。

## 確認しなかったこと

- mutator、oracle-gaps、`verify diff`、`verify cold` は指示どおり未実行。
- `verify fast` に失敗がなかったため Rerun・Replay は発生せず。
- #18 の confirmed-open 項目の再監査は対象外。既存の分類を変更する必要がある決定的な根拠は見つかりませんでした。
- 過去の RED 実行と設計承認の時系列は、作業フォルダ内の記録以上には確認していません。

**#17 の主な修正は機能していますが、B1〜B5 を解消するまで承認は保留します。**