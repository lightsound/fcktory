> 監査の生の出力（Codex、手引き付きの再監査）。監査スレッド `0b1576bf`、対象 `378a8b9..9a62458`、2026-12-20 受領。親スレッド `1a6deea6` 経由で `/tmp/fck-parent/reaudit-17-codex.md` から転記した。処分は [2026-12-19-w0b.md](./2026-12-19-w0b.md) の「9. 第 3 回監査」。

# CHANGES_REQUESTED

対象は `378a8b9..9a62458`。独立再監査の結果、**Blocking 4件、Non-Blocking 3件**です。

前回の具体的な反例はすべて解消しました。ただし、隣接する入力で例外、診断の非決定性、仕様との不一致、oracle の見逃しを再現しました。

[verify fast は全6ゲート・3,477テスト通過](work:3477 tests passed)。閉路のないグラフの支配判定については、10,935通りで変更前後の差がありませんでした。

## 1. 前回の指摘の再確認

「一部」は、前回の再現例は解消したものの、同じ契約に違反する別の反例が残っている項目です。

| ID | 判定 | 9a62458 での実測 |
|---|---|---|
| B1 | 直った | 入口と戻り先をループ外の ship に変更すると `MALFORMED_GRAPH_IR`。入口の一部だけが外にある場合も拒否 |
| B2 | 直った | 戻り辺を全削除した消尽辺、両フラグの同時成立、ループ内への消尽辺を拒否 |
| B3 | **一部** | 前回の異型・欠落・数値・`{toString:0}` はすべて拒否。ただし別の JSON 入力で例外を再現。R1 |
| B4 | **一部** | 前回の閉路は元の順・逆順とも `ILLEGAL_CYCLE(a)` のみ。到達不能な閉路の先では新仕様と不一致。R3 |
| B5 | **一部** | 前回の誤回答をすべて拒否。複数ポートの一方だけを見逃す誤回答は合格。R4 |
| N1 | 直った | NUL を含む異なる出口を区別。旧コードでの `MALFORMED_GRAPH_IR` が消えた |
| N2 | **一部** | 前回の `pattern`・`multipleOf` の例は解消。Effect の変換段階で別の順序依存を再現。R2 |
| N3 | 直った | 同名の2枝と両枝をまたぐ map を拒否 |
| N4 | 直った | 前回の `a,x,b,z` が checkId 順の `b,z,a,x` に変化 |
| N5 | 直った | Cast、キー順変更、表全体の比較を確認。calibration の説明には問題あり。R5 |
| N6 | 直った | `parent` は3つ。215イベントから除去すると旧 digest と完全一致 |
| 設計上の異議 | 直った | 意味を保った英語メッセージの変更は law を通過。書式の固定例は通常テストに分離 |

## 2. [Blocking]

### R1. 不正な `parent`・戻り辺の `loopId` で新たに例外が発生する

**裏付けのある欠陥｜再現済み｜Enforcement・Concepts**

- `src/ir/doctor.ts:584-587,701-717`
- `docs/architecture-blueprint.md:260`
- `test/ir/graph-laws.oracle.test.ts:1139`

`JSON.stringify` を型検査の代わりに使ったことで、参照として使用できない値の中身まで走査しています。

正常な骨組みを JSON に変換し、`parent.id` を次の値に置き換えてから `JSON.parse` し、doctor に渡しました。

```ts
const invalid = JSON.parse(
  '{"0":0,"x":' + "[".repeat(12000) + "0" + "]".repeat(12000) + "}"
)
```

| 置換箇所 | 変更前 | 9a62458 |
|---|---|---|
| `parent.id` | 不正診断 | `RangeError` |
| `parent.kind` | 不正診断 | `RangeError` |
| 戻り辺の `loopId` | 不正診断 | `RangeError` |
| 消尽辺の `loopId` | 不正診断 | 不正診断 |

[例外とスタック位置の実測](work:RangeError: Maximum call stack size exceeded)

約30KBの JSON で起きます。循環参照、BigInt、ユーザー定義関数は不要です。

`isContainerRef` は現状、plain object であることしか確認していません。戻り辺も `backEdgeKeys` 構築時に型検査より先に直列化されます。

**修正方向**　`kind`・`id`・必要な `branch` を直列化前に検証する。戻り辺のキー集合にも文字列の `loopId` を持つ辺だけを入れる。異型の参照値を生成する履歴を、浅いオブジェクト以外にも広げる。

**反証条件**　doctor に渡る前に JSON の深さを制限する必須デコーダーが存在し、今回の入力が契約上到達不能である場合。今回確認した経路にはありません。

### R2. N2 の診断理由が変わる問題は残っている

**裏付けのある欠陥｜再現済み｜Composition**

- `src/ir/port-schema.ts:147-163`
- `src/ir/doctor.ts:1184-1202`
- `test/ir/graph-laws.oracle.test.ts:1317-1351,1436-1447`
- `docs/architecture-blueprint.md:261`

以下を AI ノードの出力スキーマに指定します。

```ts
const properties = {
  a: {
    type: "array",
    items: { type: "string" },
    contains: { type: "string" },
  },
  b: {
    type: "array",
    items: { type: "string" },
    unevaluatedItems: false,
  },
}
```

ルートは `type: "object"`、`required: ["a", "b"]`、`additionalProperties: false` とします。`properties` の宣言順だけを反転して再コンパイルしました。

| 宣言順 | doctor が報告した理由 |
|---|---|
| `a,b` | `Cannot import JSON Schema keyword "contains"` |
| `b,a` | `Cannot import JSON Schema keyword "unevaluatedItems"` |

両方の graphDigest は `443ad08faaa876df…` で完全一致。拒否自体は正しいものの、[診断理由と対象パスが変化](work:443ad08faaa876df)します。

自前の検査ではキーをソートしていますが、その後の `JsonSchema.fromSchemaDraft2020_12` に元のオブジェクトをそのまま渡しています。`#/definitions/…` の個別対応では、この種類の問題を塞ぎ切れません。

**修正方向**　Effect に渡す前に、配列順を保持しながらスキーマのオブジェクトキーを再帰的に正規化する。変換ライブラリが拒否するキーワードを生成軸に加え、自前の検査を通過した後の診断も比較する。

**反証条件**　診断理由の順序独立性を撤回する正式な仕様変更があった場合。現在の blueprint と schema law は明示的にこれを要求しています。

### R3. 到達不能な閉路の先にある ship で支配判定を保留しない

**裏付けのある欠陥｜再現済み｜Formulation・Composition**

- `src/ir/doctor.ts:812-825,883-912,950-964`
- `docs/architecture-blueprint.md:261`
- `test/ir/graph-laws.oracle.test.ts:1595-1714`

最小例は2ノードです。入口は `s` だけで、`a` が検査 `c` を提供します。

```mermaid
flowchart LR
  A["tool a<br/>check c"] -->|pass| A
  A -->|pass| S["ship s<br/>requires c"]
  E["入口"] --> S
```

| 診断 | 新しい blueprint の規則 | 実測 |
|---|---|---|
| `ILLEGAL_CYCLE(a)` | あり | あり |
| `UNREACHABLE_NODE(a)` | あり | あり |
| `UNKNOWN_REQUIRED_CHECK(s)` | なし | **あり** |

[最小例の実測](work:minimal B4)

閉路検出は前進グラフ全体に対して行い、トポロジカルソートは到達可能な部分だけで行っています。そのため `s` は全体では閉路の先にあるのに、支配判定の対象になります。

また、閉路の law に各辺順で同じ誤った `UNKNOWN_REQUIRED_CHECK` を追加しても、比較は **pass** でした。現在のモデルは「同じ答え」を判定できますが、保留時に許される答えを判定していません。

この反例も閉路があるため実行前に拒否されます。受理可否の弱体化は確認していません。

**修正方向**　現行仕様を守るなら、閉路を構成するノードから前進到達できる集合を全体グラフ上で求める。law には到達不能な閉路、閉路の下流、無関係な ship、検査の存在・不在を加える。

**反証条件**　保留対象を「入口から到達可能な閉路とその下流」に限定することが正式な決定である場合。その場合も blueprint の記述と law の更新が必要です。

### R4. スキーマの law が片方のポートの拒否漏れを合格にする

**裏付けのある欠陥｜比較経路で再現済み｜Enforcement**

- `test/ir/graph-laws.oracle.test.ts:1335-1349,1375-1384,1426,1436-1478`
- ORC-002、004、005、006、013

生成される `done` と `alt` は、常に同じスキーマです。欠陥も `properties` と `$defs` の両方に複製されます。

実際の doctor の出力から、`done` の不正診断だけを取り除いて driver の観測と check に通しました。

| 観測 | 結果 |
|---|---|
| 両ポートとも正常に拒否 | pass |
| `alt` だけ拒否し、`done` を見逃す | **pass** |
| 両ポートを誤受理 | violation |

[診断を1件除去した比較結果](work:doctor-schema-matches-executions [ [ 3, 2 ])

`accepted` が「どれか1件でも `STRICT_SCHEMA_INCOMPATIBLE` があるか」で決まるためです。片方だけを検査する実装を区別できません。

構築履歴でも、固定シードの `defect-definitions-ref` は2基とも別の欠陥を同時に持っていました。到達した欠陥名だけでは、その欠陥が拒否理由になったことを証明できません。

なお、今回別途、正常な `alt` と欠陥を持つ `done` を組み合わせ、実 SQLite の `openExecution` を実行しました。正常例は受理、9種類の欠陥はすべて `done` で拒否されました。**現時点の本体では正しく動作しています。**

**修正方向**　ポートごとに欠陥を独立に指定する。各欠陥を単独で置く構築履歴を用意し、正常・不正混在時の診断対象を比較する。`properties` だけ、`$defs` だけの欠陥も生成する。

**反証条件**　law の保証がグラフ全体の受理可否だけに限定され、各出力ポートの検査が別の独立 oracle で十分に保証されている場合。現在の `For every AI port schema` という記述とは一致しません。

## 3. [Non-Blocking]

### R5. 「別の checkId を壊す」calibration が実際には複製元を壊している

**裏付けのある欠陥｜再現済み｜Enforcement**

`test/ir/graph-laws.oracle.test.ts:2189-2198`、台帳 `:194,200`。

Oracles 0.0.7 の calibration seed と履歴構築方法を再現すると、`table-entry-wrong-for-another-check` の実際の履歴は以下でした。

- 複製元は `tc`
- 改変する項目は `chk-tc`
- `second` は `false`

つまり旧比較でも観測していた項目を壊しています。

ただし、別途 `chk-tz` を改変したところ、新しい比較は正しく violation を返しました。表全体を比較する実装そのものは修正済みです。

**修正方向**　複製元と違う checkId の選択を構築履歴で保証する。台帳の RED と calibration の証拠を区別する。

**反証条件**　実際の calibration が異なる履歴で実行され、複製元以外の項目を更新した記録がある場合。

### R6. 新しい出口の law に、誤って混在を許す側の観測がない

**設計上の異議｜比較経路で再現済み｜Formulation**

`test/ir/graph-laws.oracle.test.ts:2242-2296`。

NUL 衝突の固定回帰では、本物の doctor を呼び、誤った `MALFORMED_GRAPH_IR` を加えると violation になります。観測そのものを消しても violation です。

一方、doctor の返却値を空配列として比較すると pass になります。生成するのは異なる出口だけなので、出口混在検査を丸ごと行わない回答と正しい回答を、この law 単独では区別できません。

同じ出口に戻り辺と通常の前進辺を置く負例と、異なる出口に置く正例を対にすれば、より強い保証になります。

**反証条件**　この law が誤拒否だけを担当し、誤受理側の一般則を別の生成 law が十分に担当している場合。既存の固定例はありますが、この新規 law の到達保証にはなりません。

### R7. 診断の順序独立性について、仕様と観測の範囲が異なる

**設計上の異議｜再現済み｜Formulation**

`docs/architecture-blueprint.md:261`、`src/ir/doctor.ts:870-881`、`test/ir/graph-laws.oracle.test.ts:527-528,1693-1705`。

同じ tool から未宣言ポート `xx`・`yy` を使う2辺を作り、順を逆転すると、`UNKNOWN_PORT` の報告順も `1,2` から `2,1` に変わります。

現在の `diagKeys` は診断をソートし、メッセージを除外しています。そのため「診断全体が同じ」という law の説明より弱い比較です。

**修正方向**　診断を多重集合として比較するのか、公開配列順まで保証するのかを blueprint に明記する。N2 の理由文、N4 の衝突順序のような個別の保証も分けて記載する。

**反証条件**　既に診断の同一性をコード・ノード ID・辺 ID の多重集合と定義する正式な契約が存在する場合。

## 4. B4・B3 の追加検証

### 閉路のないグラフの判定

tool 3個と ship 1個を固定し、前進可能な6組の辺について「なし・pass・fail」の3通り、入口集合について空集合を除く15通りを列挙しました。

| 検証 | 結果 |
|---|---:|
| 比較した DAG | 10,935 |
| `UNKNOWN_REQUIRED_CHECK` が出たもの | 9,940 |
| 変更前後の診断差 | **0** |

[列挙結果](work:DAG: 10935)

実装上も、到達可能部分が DAG ならその全ノードがトポロジカル順に入るため、旧実装の最後の追加処理は結果を変えません。B4 の変更で正常な DAG の支配判定が弱くなった証拠はありません。

### 正しい参照の誤拒否

`"0"`、`"undefined"`、`"__proto__"`、`"constructor"`、`"toString"`、NUL、コロン、空文字列、引用符・バックスラッシュを含む文字列をループ ID に使用しました。

map を内包し消尽辺を持つ原稿をコンパイルし、JSON 往復後に検査した結果、すべて診断なしでした。

## 5. Oracles の Shortcuts 全16項目

| 項目 | 判定 |
|---|---|
| Law after code | 一部懸念。冒頭の説明は改善したが、構造検査の `law.statement:1139` に新しい入口・消尽辺・枝名の条件が十分反映されていない |
| Law as examples | 新規の出口 law は一般則。壊し方の列挙も独立の契約に関連付けられており、固定例だけにはなっていない |
| Skipped design grammar | **未解決。** 既存モデルの変更、複数分岐、同一境界の多数の law という発動条件に該当。設計カードの証拠なし |
| Production first | 台帳に修正前の RED 記録あり。時系列の独立検証はしていない |
| Unproven refactor | 純粋なリファクタリング以外の変更が中心。独立 gap check は**未実行** |
| Re-asking an adopted law | 該当する証拠なし |
| Model hacking | B4 の方針に親判断と blueprint の根拠あり。英語定型文の比較も解消 |
| Unreachable claim | R5 が該当。schema の欠陥名も、その欠陥単独での拒否を保証していない |
| Quiet exclusion | 前回の doctor 観測漏れは解消。`compile-error` 時の除外は明示されたが、構造 law 自体はコンパイル失敗の正当性を検査しない |
| Pinned only | **一部該当。** NUL 衝突は固定履歴で保証。構築履歴による到達保証なし |
| Lowered budget | runs・固定シードの削減なし |
| Inserted, not refactored | ポート列挙の統一を確認。`#/definitions/…` の個別対処だけでは R2 が残る |
| Unit test in an oracle file | 追加の書式固定例は通常テストに配置。新規違反なし |
| “Pre-existing” as a dismissal | #18 への明示的な処分あり。ただし今回変更した law の不足まで一括で送る根拠は弱い |
| No mutant | 元の欠陥による RED 記録あり。表の calibration の証拠は R5。独立 gap check は**未実行** |
| An exit | 生き残りを受けて実装・生成器を修正した記録あり。独立 gap check は**未実行** |

### Checklist v1 の補足

- **ORC-001〜003**　根拠と冒頭説明は改善。構造 law の説明と実行内容に差が残ります。
- **ORC-004〜006**　R2・R4・R5 の生成領域、観測、calibration に不足があります。
- **ORC-007**　固定・ランダムキャンペーンを維持しています。
- **ORC-008**　今回の対象は単発のグラフ検査が中心で、状態遷移モデルの統合・分割には該当しません。
- **ORC-009〜010**　用語対応や失敗の保存・後処理について、新規の問題は確認していません。
- **ORC-011〜013**　B4 の保留対象、スキーマの個別拒否など、独立した識別例と全適用項目の証拠が不足しています。
- **ORC-014**　実行経路の代用は limits に記載されています。今回の実 SQLite での追加確認は正常でした。
- **ORC-015**　現在は10本中6本に `states` がありません。前回の9本中5本に、新規の出口 law が加わっています。
- **ORC-016**　新規ファイルに通常のユニットテスト混入はありません。

## 6. 台帳 §8 の処分

| 処分 | 評価 |
|---|---|
| fixed-now 16件 | **再分類が必要。** B3・B4・B5・N2 は元の例の解消にとどまる。No mutant の証拠もR5の訂正が必要 |
| confirmed-open 1件 | **一部妥当。** 既存 oracle 全体の整理は #18 でもよい。今回追加・変更した law の到達保証と具体的な見逃しは #17 で処理すべき |
| accepted-design 1件 | **ゲート廃止の判断は妥当。** 独立 gap check による検証済みという扱いにはできない |

W0a では実験 #15 に基づいて `oracle-gaps` を廃止しており、その決定自体を今回の欠陥とは扱いません。

ただし、通常の差分ミューテーションは、登録された oracle が意図した比較で誤回答を拒否したことまでは証明しません。台帳にある `Killed 1506` と `CompileError 1370` も区別して読む必要があります。

また、`confirmed-open` の行には #18 という担当先がありますが、今回変更した law の到達保証を今直せない理由、残存リスク、再開条件がありません。`oracles-evaluate-review.md` の延期要件を満たしていません。

**未検証の仮説**　今回の判定を左右する未検証仮説はありません。R6・R7 は設計上の異議として、本体の確定バグとは分けています。

## 7. 確認したこと・確認しなかったこと

**確認済み**

- [verify fast 全6ゲート・3,477テスト通過](work:3477 tests passed)
- TypeScript 6.0.3 の `tsc --noEmit` 通過。oracle ファイルも対象
- 前回の11件と設計上の異議の再現
- 追加された構造の壊し方13種類について、期待診断を除去するとすべて違反になること
- calibration 5件が指定された判定で誤回答を拒否すること
- [複製の192通り、実際のキー順変更32通り、忠実なコピーの正常例12通り](work:total: 192)
- 実 SQLite の `openExecution` で正常例と9種類の不正スキーマを検証
- 215イベントの新旧 graphDigest・eventsDigest の完全一致
- `git diff --check` 通過、監査対象の作業ツリーに変更なし

**未確認・未実行**

- 指示どおり mutator、`oracle-gaps`、`verify diff`、`verify cold` は未実行
- `verify fast` に失敗がなかったため Rerun・Replay は発生せず
- 過去の RED 実行や設計承認の時系列は台帳以上には検証していない
- `378a8b9` 以前の全面監査、#18 の simulate 実装監査は対象外

**#17 は R1〜R4 を解消してから再承認することを推奨します。** 特に R1 は今回の修正によって生じた例外であり、優先して直すべきです。