<!-- 監査 A（手引きなし）：Codex セッション b-b5e4f92114cd.jsonl、2026-12-19T10:03:29.481Z → 2026-12-19T10:11:01.287Z（セッション記録の先頭行を整形） -->
# CHANGES_REQUESTED

**Blocking 11件、Non-Blocking 8件。** 対象の既存テストは14ファイル、2,122件すべて通過しました。しかし、出荷条件を満たさない試運転が成功するケースと、コメント除去によって実行コードの意味が変わるケースを再現しました。

特に B1・B2・B3 は、M2以降の実装に進む前に修正すべきです。

以下、行番号は監査対象の `/tmp/fck-review-a` を基準にしています。

## [Blocking]

### B1. 検査定義が異なる証跡でも出荷できる

**`src/engine/simulate.ts:205–215`**

`checkShipAttestations` が `expected.checkSpecDigests` を参照していません。検査名、ツリー、ツールチェーン、依存関係が一致すれば、古い検査定義の証跡を受理します。

**再現済み。** 正しい人間承認と `checkId: "c"`, `checkSpecDigest: "old"` の機械証跡を用意しました。

| 期待する検査定義 | 実際 | 正しい結果 |
|---|---|---|
| `{ c: "old" }` | shipped | shipped |
| `{ c: "new" }` | shipped | blocked |
| `{}` | shipped | blocked |

`docs/architecture-blueprint.md:100` の不変条件7と、`test/engine/simulate.oracle.test.ts:1657` のlawに直接違反します。

**修正方向** — 必須検査ごとに期待する定義が存在することと、`att.checkSpecDigest` の完全一致を要求してください。

**テスト側の問題** — `test/engine/simulate.test.ts:731–799` と `test/engine/simulate.oracle.test.ts:1521–1651` の両方に、検査定義だけを変えた拒否ケースがありません。後者は上書き用の型を用意しているものの、実際には使用していません。

### B2. コメント除去が実行コードを破壊し、テストも誤った結果を正解にしている

**`src/hygiene/comment-hygiene.ts:289–300`**

インラインブロックコメントを直前の空白ごと削除しています。トークンの境界と自動セミコロン挿入（ASI）が変わります。

**再現済み。** 除去前後をNodeで実行しました。`a=1, b=2, value=5` としています。

| 入力 | 除去結果 | 実行結果の変化 |
|---|---|---|
| `return /* dead(); */value;` | `returnvalue;` | 5 → ReferenceError |
| `return a +/* dead(); */++b;` | `return a +++b;` | 4 → 3 |
| `a + /* x(); */+b` | `a ++b` | 正常 → SyntaxError |
| `return /*\n dead();\n*/ 42;` | `return 42;` | undefined → 42 |

**テスト側の重大な問題** — 以下の両方が、上表の壊れた出力を期待値にしています。

- `test/hygiene/comment-hygiene.test.ts:324–340`
- `test/hygiene/comment-hygiene.oracle.test.ts:407–453`

後者の `:475` のlawでは、インラインコメントを空白1個、改行を含む場合は改行1個に置換すると明記されています。期待値がlawと矛盾しています。

**修正方向** — インラインブロックを空白または改行に置換し、前後のコードを維持してください。通常テスト・oracle双方の期待値を修正し、上記の入力を既存のAST同値性テストに含めてください。

### B3. GraphIRへの変換が浅く、非JSON値と原稿への参照が残る

**`src/ir/dsl.ts:151–162,314–319`**

`toPureJson` のオブジェクト処理が子要素を再帰処理せず、`out[k] = v` で直接代入しています。

**再現済み。** AIの出力スキーマ内の `properties.v.example` に以下を設定しました。

| 入力 | 実際の結果 |
|---|---|
| 関数、NaN、undefined、Date、疎配列 | コンパイル成功 |
| BigInt | TypeError |
| 循環参照 | RangeError |
| 関数を含むGraphIRのJSON往復 | 元のGraphIRと不一致 |

さらに、コンパイル後に原稿の `tool.covers` に要素を追加すると、コンパイル済みIRの内容も変化しました。保存済み `graphDigest` は変化しません。

`docs/architecture-blueprint.md:94` および `test/ir/dsl.oracle.test.ts:1360` の純JSON・クロージャ排除の契約に違反します。

**修正方向** — オブジェクトの各値にも `toPureJson` を再帰適用し、検証済みのコピーを格納してください。非JSON値は `CompileError(NON_JSON_VALUE)` に統一します。

**テスト側の問題** — `test/ir/dsl.test.ts:422–429` とoracleの異常系に、ネストした非JSON値を拒否するケースがありません。

### B4. doctorが必須の検査定義ダイジェストを検証していない

**`src/ir/doctor.ts:301–307`**

`isToolShapeValid` が `checkSpecDigest` を確認していません。

**再現済み。** 正常なtoolから `checkSpecDigest` を削除した場合と、数値 `3` に変更した場合、どちらも `doctor()` は `[]` を返しました。試運転では証跡発行時に `SchemaError` が発生しました。

**修正方向** — `typeof node.checkSpecDigest === "string"` を必須条件に加えてください。

**テスト側の問題** — `test/ir/doctor.oracle.test.ts:2294` のlawには必須と明記されていますが、`:2345–2382` の履歴に対象ケースがありません。通常テストの `test/ir/doctor.test.ts:1149–1155` も同様です。

### B5. プロトタイプと同名のIDでノードが消失し、doctorが例外を投げる

**`src/ir/dsl.ts:196–200,319,536,586,676`**  
**`src/ir/doctor.ts:509,533,651–655`**

ID辞書の一部が通常の `{}` で初期化されています。

**再現済み。**

- `step` のIDを `"__proto__"` にすると、コンパイル後の `Object.keys(ir.nodes)` が空になります。
- `par`、`map`、`loop` のIDでも同様に項目が消失します。
- 存在しないループを指す戻り辺の `loopId` に `"constructor"`、`"toString"`、`"__proto__"` を指定すると、doctorが `TypeError` を投げます。
- JSONとして読み込んだ `"__proto__"` というループの `maxAuto: 0` が診断されません。

**修正方向** — ID辞書をすべて `Object.create(null)` または `Map` に統一し、参照時にも所有プロパティの存在を確認してください。

**テスト側の問題** — `test/ir/doctor.test.ts:1173–1201` はコンパイル済みIRを文字列置換しており、コンパイラ自身のID消失を検出できません。ループ予算の欠落も検証していません。

### B6. shadowの承認・検査・失敗が本編に影響する

**`src/engine/simulate.ts:697–701,868,965–967,1330–1340`**

観測枝と本編が、作業ツリー、証跡、直近の承認、失敗処理を共有しています。

**再現済み。**

| 入力 | 実際の結果 |
|---|---|
| 本編は検査だけ、shadowだけが承認、`maxConcurrent: 1` | shipped |
| 本編の検査後に書き込み、shadowだけが新しいツリーを再検査 | shipped |
| 正しい検査後にshadowが `isolated_write` | 本編の出荷がblocked |
| shadowだけでループ予算を超過 | 本編までSimulationError |

`docs/architecture-blueprint.md:242` は、shadowが本編の進行・成否に一切影響しないことを要求しています。

**修正方向** — shadowの実行状態と証跡を本編から分離してください。観測枝のGateやShipは静的に禁止するか、本編の承認・出荷判定に使用できない設計にします。

### B7. quorumの必要成功数が実行時に無視される

**`src/engine/simulate.ts:1311–1387`**

`parIr.quorum` を実行時の判定に使用していません。

**再現済み。** 以下の構成を実行しました。

```typescript
seq(
  checkC,
  par(
    { good: passOnlyTool, bad: failOnlyTool },
    { join: "quorum", quorum: 2 },
  ),
  approveGate,
  shipRequiringC,
)
```

成功は1枝だけですが、doctorは診断ゼロ、試運転は `shipped / completed` になりました。

逆に、後続ノードのない `quorum: 1` では、成功数を満たしていても失敗枝が終端エラーとして扱われました。

**修正方向** — 合流時にshadowを除外して成功数を数え、各join方式の結果を確定してから後続辺を選択してください。必要数未達と達成の両方をテストします。

### B8. 並列合流後の分岐が枝の宣言順に依存する

**`src/engine/simulate.ts:1107–1118,1369–1391`**

合流後に複数の異なる遷移先が残ると、すべての辺を通過済みとして記録し、実際には `frontier[0]` だけを実行します。

**再現済み。**

```typescript
on(
  par({ good: doneTool, bad: failTool }, { join: "all" }),
  { done: wrongDone, fail: recover },
)
```

- `good, bad` の順では `wrongDone` を実行。
- `bad, good` の順では `recover` を実行。
- どちらも両方の遷移先への `edge.traversed` を記録。

**テスト側の問題** — `test/engine/simulate.oracle.test.ts:729–740` は失敗枝を先に配置しているため偶然通ります。`:1235–1243` の `everyEdgeInIr` は辺の存在しか検証せず、未実行の遷移先を通過済みと記録しても検出できません。

**修正方向** — 合流結果を一意に決定してから遷移してください。枝を入れ替えた同値テストと、イベント上の遷移先・実行先の照合を追加します。

### B9. 重複したEdge IDで必須検査の支配判定をすり抜けられる

**`src/ir/doctor.ts:455–474,750–768`**

辺IDをSetに追加していますが、重複を拒否していません。後段の証跡判定は辺IDをキーにするため、別の辺の結果が上書きされます。

**再現済み。** 同じtoolから同じShipへ、`fail` と `pass` の2本の辺を作り、どちらもIDを `e1` にしました。

| 辺の配列順 | doctorの結果 |
|---|---|
| fail → pass | 診断なし |
| pass → fail | UNKNOWN_REQUIRED_CHECK |
| IDを別々に設定 | UNKNOWN_REQUIRED_CHECK |

**修正方向** — 重複IDを `MALFORMED_GRAPH_IR` として拒否し、不正な辺を支配関係の計算に使用しないでください。

### B10. doctorを通過した出力スキーマで試運転が異常終了する

**`src/ir/doctor.ts:84–118,138–255`**  
**`src/engine/simulate.ts:324–333,752–770`**

静的検査、実際のスキーマコンパイル、擬似出力生成の対応範囲が一致していません。

**再現済み。** 下記はいずれもdoctorの診断がゼロでした。

| 出力スキーマの内容 | 試運転結果 |
|---|---|
| `#/definitions/Tag` への有効な参照 | InvalidPortSchema |
| `anyOf: [{ $ref: "#" }, { type: "null" }]` | InvalidPortSchema |
| nullableな自己再帰 `$defs/Node` | RangeError |
| `pattern: "["` | InvalidPortSchema |
| `minLength: "4"` | InvalidPortSchema |
| 正当な `minimum: 10` | 擬似値1がMCPで拒否 |

特に、参照解決時の `$ref.slice(8)` と、nullableな再帰でも常に非null枝を選択する処理に問題があります。

**修正方向** — スキーマ検査と実行用コンパイルの規則を共有し、再帰には深さ制限と終了可能な枝の選択を導入してください。生成値もスキーマに適合させ、対応不能な場合は型付きエラーを返します。

### B11. 入れ子の異なるDSLが同一GraphIRになり、実行順序を復元できない

**`src/ir/dsl.ts:584–596,676–687`**  
**`src/engine/simulate.ts:1030–1058`**

コンテナを入口ノード集合とノード数だけで判別しています。同じ入口・同じサイズのコンテナでは、原稿の包含関係が失われます。

**再現済み。**

```typescript
map(source, loop(config, item, wiring), options)
loop(config, map(source, item, options), wiring)
```

上記2つから生成したGraphIRは、`graphDigest` を含めて深い比較で完全一致しました。

実行すると、どちらも `loop → map` の順になり、再試行のたびに `map.expanded` が発行されます。二重loopでも、本来の外側・内側が逆転するケースを確認しました。

**修正方向** — IRにコンテナの親子関係または明示的な包含順序を保存してください。コンテナの大きさによる推測だけでは元の意味を復元できません。

---

## [Non-Blocking]

### N1. SSEの終了後に購読が残り続ける

**`src/engine/simulate.ts:276–315,623,1429`**

**再現済み。** 同一ストアで単独toolの試運転を3回実行したところ、終了後の耐久PubSub購読数は `0 → 1 → 2 → 3` と増えました。読み取り途中のFiber中断では、Responseのbodyがロックされたままになりました。

`reader.releaseLock()` だけでは配信元を終了できません。

**修正方向** — 正常終了、例外、中断で `reader.cancel()` とロック解放を保証し、購読数が元に戻ることをテストしてください。

### N2. SSEのRun IDとイベントIDを照合していない

**`src/engine/simulate.ts:286–305`**

**再現済み。** Run `r` の読み取りに対し、`runId: "other"`, `seq: 1`, SSEの `id: 99` を持つ完了イベントを渡すと、Run `r` が完了しました。対応するスナップショットとの照合も成功しました。

また、CR単独を改行に使ったSSEは終端イベントを読み取れませんでした。

**修正方向** — 耐久イベントの `runId`、`id`、`seq` を照合し、LF・CRLF・CRを扱ってください。一時イベントを受け取る場合は耐久イベントと分離します。

### N3. スナップショットの不正な構造を処理できず、oracleの正常系も矛盾している

**`src/engine/simulate.ts:526–545`**  
**`test/engine/simulate.oracle.test.ts:1964–1984`**

**再現済み。** HTTP 200でJSONの `null` または `{}` を返すと、`SimulationError` にならず `TypeError` が発生しました。

さらにoracleの `invariant-ok` は、`state.asOfSeq: 0` に対して外側の `asOfSeq: 2` と `count: 2` を与えています。この不整合を実装が受理し、テストも成功します。

`invariant-not-completed` はSSE側がcompleted、snapshot側がrunningなので、ステータス検査を実行しなくても深い比較だけで失敗します。

**修正方向** — レスポンスの構造と内外の連番を検証してください。各異常系は、検査対象の条件だけが異なる入力にします。

### N4. MCPのtools/call応答が別リクエストでも成功扱いになる

**`src/engine/simulate.ts:444–469`**

**再現済み。** `tools/call` のリクエストIDは2ですが、以下の応答をそれぞれ成功として受理しました。

- 応答IDが99で `accepted: true`
- `isError: true` で `accepted: true`

初期化時にだけID照合があります。

**修正方向** — `tools/call` でもJSON-RPCのID、エラーの有無、`isError`、受理ポートを併せて検証してください。

### N5. 試運転失敗後もSQLite上でRunが実行中のまま残る

**`src/engine/simulate.ts:1246–1274,1421–1430`**

**再現済み。** `onExhausted` のないループで予算を使い切ると、呼び出し元には `SimulationError` が返りますが、`readSnapshot()` の状態は `running` のままでした。出力ポートが空のAIでも同様です。

**修正方向** — Run開始後の失敗処理を共通化し、適切な `run.failed` を一度だけ記録してください。エラーの返却と永続状態の両方をテストします。

### N6. CLIの明示Run IDがURLや既存Runと衝突する

**`src/engine/simulate.ts:618,626–631,1455`**  
**`test/cli/cli.test.ts:99–131`**

**再現済み。** 同じ一時DBを指定して `runCli` を実行しました。

- `--run-id repeat` の2回目で `RunExists` が型付きエラー処理を抜けました。
- `--run-id a/b` は215イベントを記録した後にSSEが404になりました。
- `--run-id a%41` は215イベント記録後も応答せず、2秒で打ち切りました。

既存テストでは英数字とハイフンの正常なIDだけを使用しています。

**修正方向** — URLのパス要素をエンコードするか、許容IDを事前検証してください。重複Runは `SimulationError` からCLIの `UserError` に変換します。

### N7. 戻り辺とループ定義の不整合が検出されない

**`src/ir/doctor.ts:518–533,648–665`**

**再現済み。** 正常なループIRの定義を以下のように個別変更しても、doctorの診断はゼロでした。

- `backEdgeIds: []`
- 実際の戻りポートと異なる `repeatOn`
- `repeatOn: []`
- 辞書キーと異なる `loop.id`

さらに、Gateの `pushback` や `amend` を通常の前進辺で `on()` に接続すると、ループなしで試運転が完了します。`docs/technical-decisions.md:45` の静的戻り辺の規約と整合しません。

**修正方向** — 辺とループ定義を双方向に照合し、Gateの差し戻しポートの結線規約を検査してください。

### N8. コメント判定が改行種別とoptional callの一部を誤認する

**`src/hygiene/comment-hygiene.ts:138–145,225–228,247–266`**

**再現済み。**

- `fn?. (optional)` をコードと判定します。`test/hygiene/comment-hygiene.oracle.test.ts:267` の `?.` 直後の空白を除外するlawに反します。
- CR単独、U+2028、U+2029で区切った3行のコメントアウト済み `if` 文は、中央の呼び出しだけが検出され、行番号も1になります。

**修正方向** — ECMA-262の改行文字の扱いを行番号・グループ化・除去処理で統一し、optional callの区切りも検査してください。

---

## 確認範囲

| 項目 | 結果 |
|---|---|
| 指定4実装ファイルと対応テスト | 確認済み |
| 指定3設計文書・JSDoc・lawとの照合 | 確認済み |
| Node.js | 26.15.1 |
| [対象テストの実行](work:2122 passed) | 14ファイル・2,122件 PASS |
| 独自の異常系・境界値・SQLite・MCP・SSE再現 | 上記19件すべて再現済み |
| [監査元の変更](work:監査元と一時コピー) | なし |
| 一時コピー・DB・再現スクリプト | 削除済み |

mutator、oracle-gaps、実際のAI CLI、GitHubへの出荷、監査対象外のリポジトリは確認していません。

**総評** — 既存テストの全通過だけでは、設計上の不変条件を保証できません。特にB2では、通常テストとoracleの両方が同じ誤った期待値を持っています。修正時は、lawから独立に導いた期待値と、実行前後の意味を比較するテストを追加することを推奨します。
