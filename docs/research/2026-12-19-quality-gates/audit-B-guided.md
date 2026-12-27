<!-- 監査 B（challenge-review ＋ oracles-review 付き）：Codex セッション c-6145b5d8bbdf.jsonl、2026-12-19T10:03:38.573Z → 2026-12-19T10:15:26.775Z（セッション記録の先頭行を整形） -->
CHANGES_REQUESTED

**既存テスト753件と型検査はすべて通過しましたが、出荷判定、GraphIR の生成、コメント除去、SSE の後始末に重大な欠陥を再現しました。** 特に、実装の誤動作をテストが正解として固定している箇所があります。

監査対象は `9ae33d3356eb39b2f0763ea0988d716d7adfb863` です。独立監査として、他の監査担当者の結果は参照していません。

## [Blocking]

### B1. 検査定義が違う証跡でも出荷できる

**裏付けのある欠陥 — Enforcement / Concepts**

- **箇所** `src/engine/simulate.ts:205-215,633-637`、`test/engine/simulate.oracle.test.ts:1521-1682`、`test/engine/simulate.test.ts:731-799`
- **現象** `checkShipAttestations` が `expected.checkSpecDigests` を一度も参照していません。検査内容が変わっても同じ `checkId` の古い証跡で出荷できます。設計文書の不変条件7と、oracle の1657行目に明記された law に違反します。
- **再現済み** 有効な人間承認と `checkSpecDigest: "s"` の機械証跡を用意し、期待する検査定義だけを変更しました。

| 期待する検査定義 | 期待結果 | 実測 |
|---|---|---|
| `{c: "s"}` | shipped | shipped |
| `{c: "new"}` | blocked | **shipped** |
| `{}` | blocked | **shipped** |

実際の `simulatePipeline` でも、分岐先の二つの tool に同じ `checkId` と異なる定義を与えると、古い定義だけが実行されて `shipped` になりました。

- **テストの穴** `expectedOverrides.checkSpecDigests` は宣言されていますが、不一致を作る履歴がありません。既存の oracle に不一致履歴を一時的に入力すると、意図した `ship` チェックポイントで違反を検出できました。
- **修正方向** 検査定義の存在と完全一致を必須にする。同一 `checkId` に複数の定義がある場合の扱いも doctor で決める。各 digest を独立に変える履歴を生成する。
- **反証条件** 検査定義の一致を要求しない正式な契約が存在する場合。現在の law は明示的に一致を要求しています。

### B2. コメント除去が実行中のコードを破壊し、テストも破壊後の結果を正解にしている

**裏付けのある欠陥 — Formulation / Suitability / Enforcement**

- **箇所** `src/hygiene/comment-hygiene.ts:289-299`、`test/hygiene/comment-hygiene.oracle.test.ts:407-446,475`、`test/hygiene/comment-hygiene.test.ts:324-339,376-383`
- **現象** インラインのブロックコメントを前方の空白ごと削除しています。トークンが結合し、自動セミコロン挿入も変わります。
- **再現済み** Node 26 で除去前後のプログラムを実行しました。

| 入力 | 除去後 | 実行結果の変化 |
|---|---|---|
| `return /* dead(); */value;` | `returnvalue;` | `10` → `ReferenceError` |
| `return a +/* dead(); */++b;` | `return a +++b;` | `4` → `3` |
| `return a + /* x(); */+b;` | `return a ++b;` | `3` → `SyntaxError` |
| `return /*` 改行 `dead(); */ 42;` | `return 42;` | `undefined` → `42` |

LF、CRLF、CR、U+2028、U+2029 のすべてで最後の問題を再現しました。

- **テストの穴** oracle の law は空白または改行への置換を要求していますが、期待値には `returnvalue;` や `return 42;` が書かれています。通常テストにも同じ誤りがあります。既存のチェックに意味を保存した代替出力を渡すと、逆に違反として拒否されました。AST 保存テストは危険な入力を含んでいません。
- **修正方向** コメント範囲に改行が含まれる場合は改行を、含まれない場合は空白を残す。トークンの組み合わせと改行種別を生成し、位置情報を除いた AST の同一性を確認する。
- **反証条件** 実行コードの意味を変更してよい契約が存在する場合。現行の law とテスト名は意味の保存を要求しています。

### B3. DSL がネストした非 JSON 値を見逃し、コンパイル結果も原稿と参照を共有する

**裏付けのある欠陥 — Enforcement / Concepts**

- **箇所** `src/ir/dsl.ts:104-165,314-319`、`test/ir/dsl.oracle.test.ts:1026-1074,1360-1417`、`test/ir/dsl.test.ts:305-440`
- **現象** `toPureJson` は通常オブジェクトの各値を再帰処理せず、160行目でそのまま代入しています。配列や循環参照を検査するコードが通常の StepDef の内部に到達しません。
- **再現済み** AI の出力 Schema 内に値を埋め込みました。

| ネストした値 | 実測 |
|---|---|
| 関数、`NaN`、`undefined` | コンパイル成功、JSON 往復で不一致 |
| `1n` | `TypeError` |
| 循環オブジェクト | `RangeError` |

さらに、コンパイル後に原稿側の `covers` 配列を変更すると、生成済み IR の内容も変わり、保存済み `graphDigest` と一致しなくなりました。

- **テストの穴** 非 JSON の例は StepDef 自体の不正値に集中しています。正常系の JSON 往復比較では、異常値の拒否も参照の切り離しも検査できません。
- **修正方向** オブジェクトの各値にも再帰処理を適用し、検証済みのコピーだけを格納する。深さ、配列、共有参照、循環、コンパイル後の原稿変更を生成軸に加える。
- **反証条件** StepDef の深部に非 JSON 値が入らず、コンパイル後の原稿変更も不可能だと保証された場合。ただし現在の型は `Record<string, unknown>` を許容しています。

### B4. doctor が必須の `checkSpecDigest` を検査していない

**裏付けのある欠陥 — Enforcement**

- **箇所** `src/ir/doctor.ts:301-307`、`test/ir/doctor.oracle.test.ts:2294,2345-2382`、`test/ir/doctor.test.ts:1108-1171`
- **現象** tool の形状検査から `checkSpecDigest` が抜けています。`NodeIR` の型、設計文書206行目、oracle の law のすべてが文字列を要求しています。
- **再現済み** 正常な tool から当該フィールドを削除した場合、`42` または `null` に置換した場合のすべてで診断が `[]` でした。既存 oracle に数値の履歴を追加して呼び出すと `shape` チェックポイントで違反を検出しました。
- **テストの穴** 「全必須フィールド」のテスト表に当該フィールドの異常値がありません。
- **修正方向** 文字列検査を追加し、必須フィールドごとの欠落・異型を機械的に列挙する。
- **反証条件** `checkSpecDigest` が正式に任意項目へ変更された場合。

### B5. OpenAI strict Schema のルート `anyOf` を誤って受理する

**裏付けのある欠陥 — Formulation / Enforcement**

- **箇所** `src/ir/doctor.ts:138-150,258-260`、`test/ir/doctor.test.ts:729-737`、`test/ir/doctor.oracle.test.ts:1612,1673-1681`
- **現象** `type` と `anyOf` の併用拒否に `!isRoot` が付いており、ルートだけ例外になっています。同梱の Effect 4.2.1 の `node_modules/effect/src/ai/OpenAiStructuredOutput.ts:45,74-78` も、ルートの `anyOf` を禁止しています。
- **再現済み** `type: "object"`、空の `properties`、`required: []`、`additionalProperties: false` を持つ正常な Schema に、同じ正常なオブジェクトの `anyOf` を追加すると、`isStrictJsonSchema` は `undefined`、doctor は `[]` を返しました。
- **テストの穴** 通常テストがこの誤受理を明示的に期待しています。oracle は壊れた `anyOf` の子要素を検査しますが、子要素がすべて正常なルート `anyOf` を区別できません。
- **修正方向** ルートでの `anyOf` を拒否する。正常な子要素を使い、ルートとネスト位置を変えた対照例を用意する。
- **反証条件** この関数が OpenAI strict 互換性を保証しない別の Schema 方言を対象としている場合。現行 JSDoc は互換性を明記しています。

### B6. SSE の読み取り終了後も CLI プロセスが終了しない

**裏付けのある欠陥 — Composition / Enforcement**

- **箇所** `src/engine/simulate.ts:276-315,616-623,1452`、`test/engine/simulate.oracle.test.ts:1729-1759`、`test/cli/cli.test.ts:96-133`
- **現象** `reader.releaseLock()` だけでは、継続配信中の SSE ストリームがキャンセルされません。読み取り中の Fiber を中断した場合も、待機中の `reader.read()` が残ります。
- **再現済み** 実際の `bin/fcktory.ts simulate` を子プロセスで実行しました。

| 条件 | 結果 |
|---|---|
| 通常の実装 | 約1.25秒で215イベントの完了結果を表示。22秒後も終了せず打ち切り |
| 読み取り終了時に `cancel()` を行う対照実験 | 同じ215イベントを処理し、約1.27秒で終了コード0 |

合成ストリームでも、成功時の `cancel` 呼び出し回数は0、中断時には `body.locked === true` を確認しました。

- **テストの穴** SSE の fixture は送信側が自ら `close()` しています。`bodyLocked: false` では購読の終了を確認できません。CLI テストも `runCli` の戻りだけを確認しています。
- **修正方向** 終端、異常終了、中断のすべてで reader をキャンセルする。閉じないストリームの解放と、実 CLI の終了コードを検査する。
- **反証条件** 通常実装で購読の解放が確認でき、実 CLI が同一条件で自発的に終了する場合。

### B7. shadow が本編の出荷可否を変更する

**裏付けのある欠陥 — Composition / Concepts**

- **箇所** `src/engine/simulate.ts:642-663,697-701,965-967,1146-1153,1330-1340`、`src/ir/doctor.ts:798-820`、`test/engine/simulate.oracle.test.ts:708-805`
- **現象** shadow は出口だけが除外され、ツリー、承認、エラーを本編と共有しています。設計文書242行目の「本編の進行・成否に一切影響を与えない」という契約を破ります。
- **再現済み** すべて doctor の診断は0件でした。

| 本編に加えた shadow | 実測 |
|---|---|
| readonly AI | 正常出荷 |
| 同じ AI を `isolated_write` に変更 | 既存証跡が失効し出荷拒否 |
| 予算切れになる loop | 本編まで `SimulationError` |
| `maxConcurrent: 1` の par に承認 Gate を追加 | 本来未承認で blocked の本編が **shipped** |

- **テストの穴** 既存の shadow テストは失敗ポートやノード名を観測しますが、shadow の有無による本編状態の不変性を比較していません。
- **修正方向** shadow の実行状態、承認、証跡、エラーを本編から分離する。許可しない操作は doctor で明示的に拒否する。shadow の追加・削除で本編の結果を比較する。
- **反証条件** shadow が本編の出荷承認を与えたり、出荷を停止させたりしてよい正式な仕様が存在する場合。

### B8. `quorum` の成立条件を無視し、分岐順によって `all` の結果も変わる

**裏付けのある欠陥 — Composition / Enforcement**

- **箇所** `src/engine/simulate.ts:1311-1391`、`test/engine/simulate.oracle.test.ts:729-754,1340-1387`
- **現象** `quorum` の値を実行時に参照していません。`all` でも複数の分岐先が残った場合、先頭ノードだけが実行されます。
- **再現済み**
  - 成功1枝、失敗1枝、`quorum: 2` の後ろに Gate と Ship を置くと `shipped`。
  - `quorum: 1` の同じ並列処理は、後続ノードがあると成功し、末尾に置くと失敗。
  - `join: "all"` の成功・失敗を `on` で別々に配線すると、成功枝を先に書いた場合は成功側、失敗枝を先に書いた場合は回復側を実行。
- **テストの穴** quorum の実行例は必要数1の成功例だけです。`all` の回復例は失敗枝が先頭に固定されています。
- **修正方向** 非 shadow 枝の結果を集約してから join の成立と遷移先を決定する。成功数、閾値、枝の順序、後続ノードの有無を独立に変える。
- **反証条件** quorum が成立数を意味せず、`all` の成功・失敗もオブジェクトの挿入順で決まる契約の場合。

### B9. `map` と `loop` の入れ子順序が GraphIR から失われる

**裏付けのある欠陥 — Concepts / Composition**

- **箇所** `src/ir/dsl.ts:584-596,668-700`、`src/engine/simulate.ts:1030-1058`、`test/engine/simulate.oracle.test.ts:764-785,1019-1070`
- **現象** コンテナの親子関係がメンバー集合だけで表現されています。同じノード数と入口を持つ場合、実行側は原稿の入れ子順を復元できません。
- **再現済み** 同じ tool と同じ設定を使った `loop(map(tool))` と `map(loop(tool))` が、`graphDigest` を含めて完全に同一の GraphIR になりました。どちらも SQLite に `loop → map → tool` の順で記録されました。後者では map の内側でループするはずです。
- **テストの穴** 大小関係のあるコンテナや一方向の同数例しかなく、同じメンバー集合で入れ子を逆転する履歴がありません。
- **修正方向** GraphIR に親コンテナまたは明示的な構造情報を保持する。逆順の原稿から得られる `scope` と `map.expanded` の回数を検査する。
- **反証条件** この二つの原稿が同じ意味を持つと定義されている場合。現行の構造化 `scope` 契約からは区別が必要です。

### B10. プロトタイプと同名の ID で IR が欠落し、doctor が例外を投げる

**裏付けのある欠陥 — Enforcement / Concepts**

- **箇所** `src/ir/dsl.ts:196-200,319,536,586,676`、`src/ir/doctor.ts:509,533,629-655`、`test/ir/doctor.test.ts:1173-1219`
- **現象** 通常の `{}` を ID 辞書に使用しているため、`__proto__` の代入や継承プロパティの参照が誤動作します。
- **再現済み**
  - `step` の ID を `__proto__` にすると、入口には ID が残りますが `Object.keys(ir.nodes)` は空になります。
  - 未登録の `loopId: "constructor"`、`"toString"`、`"__proto__"` を持つ戻り辺で doctor が `TypeError` を投げます。
  - JSON から復元した `__proto__` という loop では `maxAuto: 0` が診断されません。通常名なら `INVALID_LOOP_BUDGET` です。
- **テストの穴** 既存テストはコンパイル後に JSON 文字列を置換しています。DSL の辞書への登録経路を通らず、異常予算との組み合わせもありません。
- **修正方向** ID 辞書を一貫して安全な辞書に変更し、存在判定には own property を使う。原稿からのコンパイルと JSON 復元の両経路を同じ履歴で検査する。
- **反証条件** これらの文字列が明示的に禁止され、全入力境界で拒否される場合。

### B11. doctor が有効と判断した出力 Schema で simulate が異常終了する

**裏付けのある欠陥 — Composition**

- **箇所** `src/engine/simulate.ts:318-361,752-771`、`src/ir/doctor.ts:84-118`、`test/ir/doctor.oracle.test.ts:1695-1734`、`test/engine/simulate.oracle.test.ts:570-626`
- **現象** doctor、試験値生成、実際の MCP Schema 検証の対応範囲が一致していません。
- **再現済み** 以下はすべて doctor の診断0件でした。

| Schema の特徴 | simulate の実測 |
|---|---|
| 通常の `#/$defs/X` | 成功 |
| `#/definitions/X` | `InvalidPortSchema` による異常終了 |
| `anyOf` 内の `#` と `null` | `InvalidPortSchema` による異常終了 |
| 終端に `null` を選べる再帰 `$defs` | `RangeError` |
| `minimum: 2` | 生成した `1` が MCP に拒否される |
| `pattern: "^abc$"` | 生成した `"ok"` が MCP に拒否される |

- **テストの穴** doctor が正常と認定した再帰 Schema を simulate に引き渡していません。simulate の rich-schema 例は有限の深さに展開済みです。
- **修正方向** 共通の対応範囲を定義し、参照解決と有限の試験値生成を整合させる。対応不能な Schema は実行開始前に診断する。doctor の正常履歴を実際の MCP まで通す。
- **反証条件** `simulatePipeline` の対応範囲が明示的に限定され、これらが対象外と合意された場合。現在の JSDoc は任意の有効な GraphIR を対象としています。

### B12. 環境不良の検査結果からループを続行して出荷できる

**裏付けのある欠陥 — Formulation / Composition**

- **箇所** `src/engine/simulate.ts:811-825,892-895,1206-1243`、`test/engine/simulate.oracle.test.ts:256,640-659`
- **現象** 設計文書98行目では `inconclusive` と `error` は即停止です。実装はこれらを通常の再試行として扱い、`error` は `fail` として記録します。
- **再現済み** `repeatOn: ["inconclusive"]`、`maxAuto: 2` の検査から `inconclusive → pass → approve → shipped` を確認しました。`error` でも再試行して成功します。
- **テストの穴** oracle の256行目が `inconclusive` の後の成功を期待しています。
- **修正方向** 環境不良と成果物不良を区別し、停止義務を遷移の前で検査する。再試行できる失敗種別を law に明記する。
- **反証条件** M1 の試運転では環境不良も再試行すると定めた、設計文書を上書きする正式な決定がある場合。

### B13. 重複した Edge ID によって必須検査の支配判定が誤る

**裏付けのある欠陥 — Enforcement / Concepts**

- **箇所** `src/ir/doctor.ts:455-484,750-767`、`test/ir/doctor.oracle.test.ts:1572-1605`
- **現象** Edge ID の重複を検出せず、検査済み集合を ID だけで保存しています。別の経路の検査結果が上書きされます。
- **再現済み** 二つの分岐を Ship に合流させ、片方だけ必須検査 `c` を通る IR を作成しました。通常は `UNKNOWN_REQUIRED_CHECK` ですが、Ship に入る二辺の ID を同じ文字列にすると診断が消えました。
- **テストの穴** 欠落参照や合流順はありますが、辺の同一性を壊した履歴がありません。
- **修正方向** Edge ID の一意性を構造検査で保証する。重複時には支配判定に進まない。異なる経路の検査結果を一方が上書きできないことを確認する。
- **反証条件** doctor の入力が一意性を保証済みの IR に限定される場合。現行 law は malformed GraphIR の検出も要求しています。

## [Non-Blocking]

### N1. SSE の CR 単独改行を読み取れない

**裏付けのある欠陥 — Enforcement**

- **箇所** `src/engine/simulate.ts:286-297`、`test/engine/simulate.oracle.test.ts:1693-1744`
- **再現済み** 同じ3イベントを LF、CRLF、CR で配信すると、CR だけが終端前切断エラーになりました。同梱 Effect の `Sse.makeParser` はすべて3件として受理します。
- **修正方向** SSE の行終端処理を統一し、改行種別とチャンク境界を組み合わせて生成する。
- **反証条件** 読み取り対象を LF と CRLF に限定する正式な契約がある場合。現行の自前サーバーでの発生は確認していません。

### N2. 同じ graphDigest でも使用する出力ポートが変わる

**裏付けのある欠陥 — Concepts**

- **箇所** `src/ir/dsl.ts:171-186,322`、`src/engine/simulate.ts:364-369,764-768`、`test/ir/dsl.test.ts:151-193`
- **再現済み** AI のポートを `green, blue` と `blue, green` の順で宣言すると、単独ノードの digest は同じですが、実際の選択ポートは異なります。後続ノードを追加すると今度は digest 自体が変わります。
- **修正方向** ポート選択の優先順位と辺の生成順を明示し、挿入順を入れ替えた入力で実行結果まで比較する。
- **反証条件** ポートの挿入順が正式な意味を持ち、digest とは独立に扱う契約の場合。

### N3. 実行失敗と SQLite 上の Run 状態が一致しない

**設計上の異議 — Composition**

- **箇所** `src/engine/simulate.ts:1246-1274,1428-1452`、`test/engine/simulate.oracle.test.ts:1193-1214`
- **再現済み** 予算切れまたは空ポートで `SimulationError` が返った後も SQLite は `running` です。選ばれなかった失敗分岐に Ship がある場合は、SQLite が `completed` になった後で呼び出しが失敗します。
- **修正方向** 実行自体の失敗と試運転の検証失敗を区別し、前者は終了イベントを永続化する。失敗後の snapshot も oracle で確認する。状態設計と既存の終了処理の変更が必要です。
- **反証条件** これらが再開対象の Run、または正常終了後の独立した検証エラーとして意図的に定義されている場合。

### N4. CLI の `--run-id` によって経路解決が壊れる

**裏付けのある欠陥 — Composition**

- **箇所** `src/engine/simulate.ts:616-629,1453-1458`、`src/cli/cli.ts:30-33`、`test/cli/cli.oracle.test.ts:28-33`
- **再現済み** `abc/xyz` と `abc#xyz` は SSE が404になります。通常の文字列や日本語の ID は成功しました。同一 DB で同じ ID を再使用すると `RunExists` が Effect の `Die` になります。
- **修正方向** パス要素をエンコードするか、受理可能な ID を実行前に検証する。重複を通常のユーザーエラーに変換する。
- **反証条件** ID の文字種制限と重複拒否が上流で保証される場合。

### N5. MCP の tools/call 応答 ID を照合していない

**裏付けのある欠陥 — Enforcement**

- **箇所** `src/engine/simulate.ts:444-469`、`test/engine/simulate.oracle.test.ts:1814-1872`
- **再現済み** `initialize` は正常に応答させ、ID 2 の `tools/call` に対して ID 99 で `accepted: true` と正しいポートを返すと成功します。
- **修正方向** 各リクエストと応答の ID、エラーの有無を照合する。初期化とツール呼び出しを独立に壊す履歴を追加する。
- **反証条件** transport が応答の対応関係を必ず検証する契約を持つ場合。現在の差し替え可能な transport では保証されません。

### N6. SSE と snapshot の深い一致を oracle が十分に検査していない

**裏付けのある欠陥 — Enforcement**

- **箇所** `test/engine/simulate.oracle.test.ts:1964-2017`
- **再現済み** 一時スクリプトから既存の driver と check を呼び出し、状態全体の比較を `status` だけの比較に置き換えた対照実験を行いました。snapshot・invariant 関連の8履歴がすべて通りました。
- **原因** 不一致例では `status` 自体が異なります。状態が一致したまま未完了という独立条件も、この oracle 内では作られていません。
- **修正方向** `status`、件数、seq を揃えたまま、証跡、Gate、使用量、ノード状態のいずれかだけを変える。失敗条件を一つずつ独立に検査する。
- **反証条件** 同じチェックポイントに到達する別の登録済み oracle が、状態の一部分だけの比較を拒否する場合。

### N7. CLI の JSON と DB 利用を検証せずに合格できる

**裏付けのある欠陥 — Enforcement**

- **箇所** `test/cli/cli.oracle.test.ts:178-192,239-254`、`test/cli/cli.test.ts:54-69,105-126`
- **再現済み** 既存の CLI oracle に二つの誤答を与えました。どちらも合格しました。
  - `plan --json` でノード10個の値をすべて `null` にし、edges、loops、digest などを省略した出力。
  - `simulate --db` で指定された DB を無視し、一時 DB で実行する応答。指定ファイルが作成されていないことも確認しました。
- **修正方向** JSON 全体を GraphIR として検証し、指定 DB を別接続で再度開いてイベントと snapshot を照合する。
- **反証条件** CLI が約束するのが現在確認している数項目の表示だけで、GraphIR 出力と指定 DB 利用を保証しない場合。

### N8. 認証のテストが404でも合格する

**裏付けのある欠陥 — Enforcement**

- **箇所** `test/engine/simulate.oracle.test.ts:1926-1962`
- **再現済み** `gate-unauthorized-401` の認証トークンを正しいものにした対照実験で、存在しない Gate による404が返りました。既存の check は合格しました。
- **原因** エラー名と空でない理由だけを確認しています。
- **修正方向** 実在する Gate を準備し、不正トークンの場合に401となり、状態が変わらないことを確認する。正常トークンの成功例も同じ前提で実行する。
- **反証条件** この law が認証拒否の識別を目的としていない場合。

### N9. コメントの行番号とグループ化が改行種別に依存する

**裏付けのある欠陥 — Enforcement**

- **箇所** `src/hygiene/comment-hygiene.ts:247-266`、`test/hygiene/comment-hygiene.oracle.test.ts:299-480`
- **再現済み** CR、U+2028、U+2029 の直後にある2行目のコメントが1行目として報告されます。3行に分けた `if` ブロックも中央の呼び出しだけが除去されます。
- **修正方向** 行頭、行末、隣接判定、行番号に共通の行終端処理を使う。改行だけを置換した入力で結果の対応関係を調べる。
- **反証条件** LF と CRLF だけを対象にする契約の場合。

### N10. oracle の固定期待値と履歴の構造が手引きの要件を満たさない

**裏付けのある欠陥 — Formulation / Enforcement**

- **箇所** `test/ir/dsl.oracle.test.ts:1366`、`test/ir/doctor.oracle.test.ts:1583-1585,2267,2422`、`test/engine/simulate.oracle.test.ts:1663`、`test/hygiene/comment-hygiene.oracle.test.ts:110,273,482`、`test/cli/cli.oracle.test.ts:93`
- **確認済み** 対象の12個の `oracleProperty` はすべて固定配列の履歴です。複数のモデルが `plan.expected`、`c.expected`、`plan.code` など、入力に同梱された正解を返します。レビュー手引きの **Pinned only** と **Unit test in an oracle file** に該当する構造です。
- **具体的な影響** B1、B2、B4 のように、ケース表から一項目が抜けたり、誤った正解が入ったりしても、一般的な law が守られているかを独立に判定できません。
- **修正方向** 証跡の各属性、Schema の木、コンビネータの入れ子、コメント周囲の構文について独立した参照規則と生成履歴を導入する。固定例は同じモデルへの回帰入力として維持する。
- **反証条件** 有限領域を完全列挙している証拠と、各期待値を独立に導出した根拠が提示される場合。今回確認した反例は列挙範囲外に存在します。

### N11. doctor oracle に未定義ケースを無条件で通す経路がある

**裏付けのある欠陥 — Enforcement**

- **箇所** `test/ir/doctor.oracle.test.ts:1426-1427,1583-1598`
- **再現済み** 未登録のケース名を既存のモデルと driver に入力すると、driver が `[]` を返し、モデルも `?? []` で同じ結果を期待するため、本番の doctor を呼ばずに合格しました。
- **修正方向** ケース名を判別共用体で管理し、未定義ケース、期待値の欠落をテスト構成エラーとして検出する。
- **反証条件** 型または登録時の検査が未定義ケースの追加を確実に拒否する場合。現在の `DoctorCase.name` は `string` です。既存66ケースに未登録名があるという指摘ではありません。

## 未検証の仮説

### H1. 並列実行の証跡が別のワークツリーに対応する可能性

**[Non-Blocking] 未検証の仮説 — Concepts**

- **箇所** `src/engine/simulate.ts:642,697-701,849-868,1317-1341`
- `isolated_write` を複数持つ並列枝でも `currentTreeSha` が単一です。一方の枝が変更したツリーに対する検査結果を、別の枝の成果として扱う可能性があります。
- **未再現** shadow との干渉は B7 で再現しました。通常の並列枝については、統合後のツリーをどの時点で決定するかの契約が不足しています。
- **次の検証** 二つの独立書き込みと検査を持つ枝を入れ替え、検査対象と統合後のツリーを照合する。
- **反証条件** M1 の試運転が、並列枝であっても単一の直列ツリーを使うと正式に定義されている場合。

## Shortcuts 全16項目の確認結果

| 項目 | 判定 |
|---|---|
| Law after code | law と実行モデルの不一致あり。B2、B4。承認時系列は未確認 |
| Law as examples | 固定ケースへの依存あり。N10 |
| Skipped design grammar | 過去の設計作業の証拠不足 |
| Production first | 修正前の RED 記録を確認できず |
| Unproven refactor | 変更前後の記録を確認できず |
| Re-asking an adopted law | 該当を示す証拠なし |
| Model hacking | B2、B5で誤った期待値を確認。変更の動機は未確認 |
| Unreachable claim | B1、B4、N6で必要な履歴が欠落 |
| Quiet exclusion | 明示的な skip は未発見。比較範囲の不足はN6〜N8 |
| Pinned only | 該当。N10 |
| Lowered budget | 変更履歴不足で判定不能 |
| Inserted, not refactored | 変更履歴不足で判定不能 |
| Unit test in an oracle file | 固定正解を返すモデルが複数存在。N10 |
| “Pre-existing” as a dismissal | 該当を示す証拠なし |
| No mutant | 過去の修正証拠は未確認。今回の誤答対照は個別に実施 |
| An exit | survivor を正当化した記録は未発見。gap check は未実行 |

固定履歴には生成プロパティ向けの ORC-007・015 を機械的に適用していません。ただし、一般的な契約を保証するための履歴不足は残ります。また、対象 oracle は冒頭の契約説明や独立モデルの根拠がほぼなく、ORC-003 の要求にも不足があります。`M1 Phase 3 §1-2` などの参照先は、指定された仕様文書だけでは追跡できませんでした。

## 確認範囲

- challenge review、指定 SKILL、oracle-checklist v1、glossary を全文確認。
- Enforcement、Formulation、Suitability、Composition、Concepts の5段階で反例を検討。
- Node 26.15.1 で対象10テストファイル、**753件すべて成功**。
- TypeScript 6.0.3 の `tsc --noEmit` 成功。対象の oracle 5ファイルが型検査に含まれることも確認。
- SQLite、MCP、HTTP、SSE、CLI 子プロセスを使った個別再現と、既存 oracle のチェックポイントへの誤答対照を実施。
- **mutator、oracle-gaps は指示どおり未実行。** 全 mutant の検出率や修正前後の履歴は保証していません。
- 監査対象のファイルは変更していません。一時コピーは削除済みです。

**優先順位は B1・B7 の出荷判定、B2 のコード破壊、B3 の IR 純粋性、B6 の CLI 終了処理です。** この4領域だけでも、現状の承認は見送るべきです。
