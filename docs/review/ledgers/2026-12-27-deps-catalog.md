# 台帳：`catalog` のある lockfile（sample-app-e）

- 設計と確かめたこと：`docs/design/deps-store.md` §16。
- RED：`~/.cache/fcktory-reviews/2026-12-27-deps-catalog/red/`。`unit.txt` は catalog の 13 件、`peers.txt` は `peer = false` の 3 件が、直す前のコードで落ちた記録。

## 改めた期待値

| 試験 | 変えたこと | 根拠 |
|---|---|---|
| `bun-lock.test.ts` | `catalog`・`catalogs` を「対応していない部分」の例から外した | 読むと決めた（2026-12-27、持ち主） |
| `changes.test.ts` | ルートの `catalog`・`catalogs` の変更を「必ず差し戻す」の例から外した。`"catalog:"` を「版の範囲でない」の例から外した | 同上。依存の変更として 1 行ずつ見る |
| `store-key.test.ts`・`install.test.ts` | `deps-3` → `deps-4` | 先に断るものが変わった |

## 実装中に見つけたもの

| 主張 | 場所 | 区分 | 処分 | 直しと RED |
|---|---|---|---|---|
| `peer = false` のリポで、Bun が取り寄せない peer を「欠け」として止める（sample-app-e の eslint・redis など） | `bun-lock.ts` `neededPackages`・`bun-store.ts` | 本物で再現 | fixed-now | `omitsPeers`。置き場の名前も分けた。`fetched.test.ts`・`bun-lock.test.ts`・`install.test.ts` |

## 審査で見てほしい判断

- AI は、`overrides` が `catalog:` で指す行の版を変えられる（§16 の 4）。`overrides` 自体の変更は断る。
- AI は、基準の catalog にある別名の行を、ほかのワークスペースから `catalog:` で頼める（§16 の 3）。

## 監査 1 往復目（`e649728`）

GPT-6.2 Sol（Blocking 2）と Gemini 4 Neon（Blocking 3）。どちらも CHANGES_REQUESTED。上の 2 つの判断は、両方が妥当とした。直す前のコードで落ちた記録は `red/fix1.txt`（13 件と、後から足した 1 件）。

| ID | 主張 | 場所 | 区分 | 処分 | 直しと RED |
|---|---|---|---|---|---|
| Sol B1・Neon B2 | `peer = false` の読み方が Bun とずれる。見落とすと取り寄せが止まり、誤って読むと欠けを見逃す | `fetched.ts` `omitsPeers` | 原稿で再現 | fixed-now | 確かに読める形だけを読み、ほかは直し方を添えて止める。判定は `plan.ts` で 1 回。Bun 1.5.0 に実際に読ませた書き方を固定のケースにした。`fetched.test.ts`・`plan.test.ts`・`install.test.ts` |
| Sol B2 | 使う版が変わったのに「宣言だけが変わった」と出る | `resolved.ts`・`surface/dependencies.ts` | 原稿で再現 | fixed-now | 誰がどの版を使うかを前後で比べる（`whatEachGets`）。直接書いた依存でも起きたので一緒に直した。`resolved.test.ts`・`dependencies.test.ts` |
| Neon B1 | `overrides` が「ほか N か所」に隠れる | `surface/dependencies.ts` | 原稿で再現 | fixed-now | 必ず先頭に出す。`dependencies.test.ts` |
| Neon B3 | `catalogs[""]` を既定の catalog として扱わない | `catalog.ts` | 原稿で再現 | fixed-now | 3 つを合わせ、重複は差し戻す。`changes.test.ts`・`bun-lock.test.ts` |
| Neon N1 | `workspaces` の無いリポで `catalog:` を足すと工場の失敗になる | `changes.ts` | 原稿で再現 | fixed-now | 理由を付けて差し戻す。`changes.test.ts` |
| Neon N2・Sol の 2 件目 | 基準のまま許す範囲が書かれていない | 設計書 | — | fixed-now | §16 の 3 |
| Neon N3 | 本物の Bun での `peer = false` の試験が無い | `bun-install.it.test.ts` | — | fixed-now | 1 件足した |
| Sol の 1 件目 | `deps-4` で前の置き場と証跡が使われなくなる | `store-key.ts` | — | accepted-design | 規則を変えたときの決まり。最初の 1 回だけ取り寄せ直す |

## 監査 2 往復目（`5dfa8c0`、最後）

Gemini 4 Neon は APPROVED。GPT-6.2 Sol は CHANGES_REQUESTED（Blocking 1）。1 往復目の指摘は、どちらも直ったと確認した。RED は `red/fix2.txt`（3 件）。

| ID | 主張 | 場所 | 区分 | 処分 | 直しと RED |
|---|---|---|---|---|---|
| Sol B1 | `./peer-tests` のような無関係な値と複数行の配列があるだけで止まる | `fetched.ts` `omitsPeers` | 原稿で再現 | fixed-now | `peer` を設定しうる行があるときだけ疑う。`fetched.test.ts`・`plan.test.ts` |
| 直しの途中で発見 | 複数行の文字列を閉じる行が `#` で始まると、その後ろの `peer = false` をコメントとして見落とす（`install = { x = """` の次の行が `# """, peer = false }`。Bun は peer を外す） | 同上 | 手組みの IR のみ | fixed-now | 三重引用符のあるファイルでは、`#` で始まる行もコメントと決めない。`fetched.test.ts` |
| Sol の Non-Blocking | 同じ版の要求元が複数の場所にあり、使う版が入れ替わると知らせに出ない | `bun-lock.ts` `whatEachGets` | 手組みの IR のみ | accepted-design | 制限として §16 に書いた。Bun がその形を作るところは確かめられていない |

## 変異の検査（`624bf40`、基準 `fe86f6f`、借りた機械）

Killed 961、Timeout 3、未検出 43（Survived 41、NoCoverage 2）。Timeout の 3 件は回し直しても同じで、検出に数える。製品コードの欠陥は見つからなかった。

- **試験で塞いだ 26 件**：変異を 1 つずつ手で入れ、足した試験が落ちることを確かめた（`red/mutants-by-hand.txt`）。
  - 持ち主への知らせ：どの package.json の版が変わったか、版の数が前後で違うときの場所、新しく頼んだだけのものを「変わった」と言わないこと（`resolved.test.ts`）
  - 差し戻しの判定：`resolutions` の `catalog:`、ルート以外の `catalogs`、`workspaces` の中の `catalog`、基準からある誤りで止めないこと（`changes.test.ts`）
  - `peer = false` の読み方（`fetched.test.ts`）と、`catalog:` の前後と名前の中の空白（`bun-lock.test.ts`）
- **受け入れた 17 件**：理由を `mutator.accepted.json` に登録した（下の表）。
- **登録から外した 1 件**：`1oyrmdm0hb8`（`changes.ts` の `sorted`）。今回は試験で検出された。

| key | 場所 | 受け入れた理由 |
|---|---|---|
| `qepf9n3ooz` | `bun-lock.ts:354` | 同じ：どちらの文字列も lock のキーになれない |
| `ac2cykjj8e` | `bun-lock.ts:358` | 同じ：読む側は undefined かだけを見る |
| `27iqsaki14s` | `catalog.ts:16` | 同じ：`s` 付きの `.*` は必ず末尾まで取る |
| `xt43uezgxl` | `catalog.ts:58` | 同じ：空の表と「無い」は、引いても比べても同じ |
| `1bj0n62ar3g` | `catalog.ts:87` | ほぼ同じ：親の無い `"."` だけ。断る文の名前が変わる |
| `1a6pm3n22tq` | `catalog.ts:92` | 同じ：`s` 付きの `.*` は必ず末尾まで取る |
| `foagh0hf5r` | `catalog.ts:92` | 改行を含むキーだけ。厳しい側に倒れる |
| `1bn2ea7kpy5` | `changes.ts:131` | 同じ：catalog でない版は後で必ず除かれる |
| `ka94amcuqh` | `changes.ts:150` | 同じ：無い catalog どうしを比べるだけ |
| `tr9yzpf96g` | `credentials.ts:35` | 同じ：渡る文字列に改行の類が無い |
| `u0g6fd4zud` | `fetched.ts:26` | 同じ：どちらの文字列にも peer の設定が無い |
| `14h5o8mcrew` | `fetched.ts:39` | 同じ：先頭は読まず、key は undefined のまま |
| `1l4qwyyihh1` | `plan.ts:124` | 同じ：見るのは "refused" かどうかだけ |
| `14y39rk4pfx` | `resolved.ts:156` | 同じ：パッケージの名前になれない文字列 |
| `1lojii3hx1d` | `resolved.ts:157` | 同じ：パッケージの名前になれない文字列 |
| `231kqkbn2wt` | `store-key.ts:53` | 同じ：要素が 1 つ多いので、peer ありの名前とは別のまま |
| `lql91ke3g3` | `store-key.ts:53` | 同じ：peer ありの名前すべてに同じ語が付くだけで、peer なしとは別のまま |

**確認（`3567407`）**：塞いだ 26 件と登録から外した 1 件を、借りた機械の `only` で回し、27 件すべて Killed。機械は削除済み。`verify fast` 合格（8,779 件）。
