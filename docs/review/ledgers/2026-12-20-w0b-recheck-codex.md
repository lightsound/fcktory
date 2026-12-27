> 監査の生の出力（Codex、R1〜R7 に絞った最終確認）。監査スレッド `0b1576bf`、対象 `9a62458..70fa014`、2026-12-20 受領。親スレッド `1a6deea6` 経由で `/tmp/fck-parent/recheck-17-codex.md` から転記した。処分は [2026-12-19-w0b.md](./2026-12-19-w0b.md) の「10. 第 4 回（最終確認）」。

# CHANGES_REQUESTED

対象は `9a62458..70fa014`。**前回の R1〜R7 の再現例はすべて解消しました。** ただし、R2 の修正に起因する新しい退行を2件確認しました。

[verify fast は全6ゲート・3,561テスト通過](work:3561 tests passed)。

## 1. R1〜R7 の再確認

| ID | 判定 | 再実行結果 |
|---|---|---|
| R1 | 直った | 深さ12,000の `parent.id`・`parent.kind`・戻り辺・消尽辺の `loopId` をすべて例外なく拒否 |
| R2 | **一部** | `contains` と `unevaluatedItems` の宣言順を反転しても同じ digest・同じ理由文。ただし下記の退行2件あり |
| R3 | 直った | 到達不能な閉路の先の ship は支配判定を保留。検査が存在しない場合と、閉路から独立した ship は従来どおり拒否 |
| R4 | 直った | 両ポート不正のとき、`done` の診断だけを除去すると `per-port verdicts` 違反 |
| R5 | 直った | 実際の calibration 履歴で複製元は `tk`、変更対象は `chk-tc`。正しく違反 |
| R6 | 直った | NUL 衝突の正例は受理。混在の負例で空回答を与えると違反 |
| R7 | 直った | 未宣言ポートの辺2本を反転しても、5項目の多重集合が一致 |

[calibration と比較部分の再実行結果](work:R5 altered)

## 2. [Blocking] 新しい退行

### F1. 未参照の `$defs` 内にある `#/definitions` が受理される

**裏付けのある欠陥・再現済み**

- `src/ir/port-schema.ts:38-50`
- `docs/architecture-blueprint.md:264`

次の出力スキーマを AI ノードに設定し、正常にコンパイルした GraphIR を doctor に渡しました。

```ts
{
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
  definitions: { Tag: { type: "string" } },
  $defs: { x: { $ref: "#/definitions/Tag" } },
}
```

| 条件 | 9a62458 | 70fa014 |
|---|---|---|
| プロパティから直接参照 | 拒否 | 拒否 |
| 参照された `$defs` 内 | 拒否 | 拒否 |
| 未参照の `$defs` 内 | 拒否 | **受理** |

[旧版と新版の比較結果](work:unused old)

Effect の変換ライブラリは未参照の定義を変換しません。削除した先回り拒否には、独立した検査上の意味が残っていました。

新しい schema law は `test/ir/graph-laws.oracle.test.ts:1418-1421` で欠陥を置いた定義を必ず参照するため、この退行を検出できません。

**修正方向**　`#/definitions/…` の拒否を復元し、未参照の定義にも置く生成履歴を追加する。

**反証条件**　未参照の定義については `#/definitions/…` を許容するという仕様が正式に採用された場合。現在の blueprint にはその例外がありません。

### F2. キー正規化で正常なスキーマがスタックオーバーフローする

**裏付けのある欠陥・再現済み**

- `src/ir/port-schema.ts:139-159`

正常な空オブジェクトスキーマに、検証結果に影響しない拡張データを追加しました。

```ts
{
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
  "x-data": JSON.parse(
    "[".repeat(12000) + "0" + "]".repeat(12000)
  ),
}
```

| 経路 | 9a62458 | 70fa014 |
|---|---|---|
| `compilePortSchema` | 成功 | `RangeError` |
| doctor | 診断なし | `STRICT_SCHEMA_INCOMPATIBLE` |
| 実 SQLite の `openExecution` | 成功 | `InvalidPortSchema` |

[旧版の実行結果](work:openExecution 12000 ok)・[新版の実行結果](work:openExecution 12000 [ 'InvalidPortSchema')

`canonicalKeys` が注釈や未知の拡張データを含めて再帰走査するためです。`examples` でも同じ例外を確認しました。

なお、深さ12,000の原稿は既存の DSL 自体にも再帰深度の制約があります。今回は JSON から直接構成した GraphIR と `openExecution` の公開経路で退行を確認しています。

**修正方向**　キー正規化を明示的なスタックによる走査に変更する。あるいは、意味に影響しない注釈値の内部を走査しない方式を検討する。

**反証条件**　これらの公開経路すべてに適用される、正式な JSON 深度制限が既にある場合。

## 3. 指定された回帰確認

| 対象 | 結果 |
|---|---|
| 正常な参照 | `"0"`、`"undefined"`、`__proto__`、NUL、空文字列など9種類を受理 |
| 正常なスキーマ | `$defs` 参照・プロトタイプ名を含むプロパティを受理。深い注釈値には F2 あり |
| 閉路のない支配判定 | [10,935通りで変更前後の差ゼロ](work:DAG: 10935) |
| B1 | ループ外への戻り辺を拒否 |
| B2 | 消尽辺だけ、両フラグ同時成立、ループ内への消尽辺を拒否 |
| N1 | NUL を含む異なる出口を区別 |
| N3 | 同名の par 枝を拒否 |
| N4 | checkId 順、その中はノード ID 順を維持 |
| N5 | 複製192通りで比較失敗ゼロ。実際のキー順変更32通りを確認 |
| N6 | `parent` は3つ。215イベントの新旧 digest が完全一致 |

指定された B1・B2・N1・N3〜N6 の退行はありません。

## 4. 実装者の判断

**(a) R7 の診断の同一性 — 妥当。**

構造化された5項目の多重集合なら、診断の欠落・重複・対象の取り違えを区別できます。衝突診断の順序とスキーマの理由文も個別の保証として残っており、契約と比較方法が整合しました。

**(b) `#/definitions` の先回り拒否の削除 — 一部不適切。**

理由文をライブラリに委ねる判断は妥当です。ただし、未参照の定義をライブラリが走査しないため、拒否分岐を削除しても振る舞いが変わらないという判断は F1 によって反証されました。

## 5. 確認範囲

- `verify fast` 全6ゲート通過。初回は比較用旧版ファイルを fallow が検出したため、比較環境を分離して再実行。
- `git diff --check` 通過。監査対象の作業ツリーに変更なし。
- mutator・gap check・`verify diff`・`verify cold` は未実行。
- 指定範囲外の全面監査は実施していません。

**F1・F2 の修正後、この2件に限定して再確認すれば十分です。**