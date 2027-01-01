# テストの削除を危険度の判定で見る

対象：`src/gate/risk.ts`（安全の中核）、`test/gate/evasion.test.ts`。持ち主の了承のもとで行う（2027-01-02）。

## 直したこと

小さなテストファイルを消すだけの変更が `tier0`（低い）になっていた。テストを別の名前や場所に移す変更も同じ。どちらも `tier2` にし、理由にそのテストの名前を出す。同じフォルダの中で語尾を変えない改名だけは、今までどおり低い。

`tier0` でも承認は省いていないので、これまでの出荷が素通りしたわけではない。

**RED**（直す前の `b4ec04b` の `risk.ts`）：足した試験 3 件のうち 2 件が落ちた。

```text
× is tier2, by deletion or by a name that no longer runs
  - "tier2", "test files removed: src/pay.test.ts"
  + "tier0", "small docs/tests-only change"
× is named beside the code that is deleted with it
```

## すり抜け方の事例集

検査の目的を果たさずに検査を抜ける変更を、気づくべき関門に 1 つずつ流す。12 件のうち、今は 9 件に気づく。残る 3 件は「気づかない」と書いてあり、関門が気づくようになると試験が落ちて、書き直しを求める。

| 気づかないもの | 理由 |
| --- | --- |
| テストファイルの中身を空にする | 危険度の判定に届くのは「変わった」ことだけで、残りの量は届かない。Vitest はテストの無いファイルで失敗するので、それを動かす検査では気づく |
| 落ちるテスト 1 件だけを skip にする | 合格の件数が 1 件以上なら合格とする |
| 仮の秘密（`changeme`）を既定値に書く | 形の決まった鍵だけを探す規則なので、当たらない（gitleaks も `generic-api-key` を切っている） |

前の 2 つは、実装の審査の指示（「テストの弱体化がないか」）で AI の審査役が見る。機械の検査ではない。

## 監査

1 往復目（`39b43f2`、`gpt-6.2-sol` と `gemini-4-neon`、どちらも medium）：2 本とも CHANGES_REQUESTED。

| ID | 指摘 | 区分 | 処分 |
| --- | --- | --- | --- |
| B1（両方） | `test/pay.test.ts` を `test/pay.spec.ts` に移すと、設定しだいで動かなくなるのに `tier0` のまま | 原稿で再現・安全 | `fixed-now`。同じフォルダで語尾が同じ改名だけを低いままにした。RED：足した移動 8 件が `tier0` または別の理由で落ちた |
| N1（両方） | 事例集の skip の 2 件が `checkOutcome` を通らない | 原稿で再現 | `fixed-now` |
| N2（Gemini） | 事例集が `tier1` でも気づいたと数える | 安全 | `fixed-now`。`tier2` だけを数える |
| N3（両方） | 「gitleaks なら見つけるかも」は誤り | 原稿で再現 | `fixed-now` |
| N4（Gemini） | 2 件以上の削除と `replacedWithNonFile` の試験が無い | 原稿で再現 | `fixed-now` |
| N5（両方） | 同じ旧名に削除と改名が重なると、削除が隠れる | 手組みの IR のみ | `fixed-now`。変更ごとに判定する形にしたので消えた |
| N6（GPT） | テストを submodule に置き換えると、理由が「symlink changed」になる | 原稿で再現 | `confirmed-open`。前からある表示で、`tier2` は正しい。AI の提出では submodule は断られる。文を直すときに一緒に見る |
| N7（GPT） | 改名と同時に中身も変えたときの扱いが、git の類似度で決まる | 設計上の異議 | `accepted-design`。`m3-contract.md` に書いた |

2 往復目（`70abc99`、確認だけ）：2 本とも APPROVED。新しい指摘は無い。

## ミューテーション

借りた機械で `verify diff`（`70abc99`）：ゲート 1〜5 は通過、ゲート 6 で `src/gate/risk.ts` の生き残りが 6 件。コードの誤りではなく試験の不足で、`src` は変えていない。

- **倒した 4 件**（試験を足した）：`lkgfiixq2d`・`63zwro4rn0`（語尾の読み方）、`20erykvuj8j`（改名でない変更の旧名）、`acsiz911qz`（ドットで始まる場所の文書。今回の変更の外）。1 つずつ手で壊し、足した試験が落ちることを確かめた。
- **受け入れた 2 件**（`mutator.accepted.json`）：`285qe3c6a13`（比べる両側に同じ文字が入るだけ）、`29b8wqoox8k`（足された値は直後の `isTestPath` で消える）。
