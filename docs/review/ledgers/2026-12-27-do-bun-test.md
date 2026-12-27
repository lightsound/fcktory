# `bun test` を検査に使う・`bun.lock` の形式 1（#59 の⑤）の台帳

対象：`2abc9ba`（`bun test`）と、その後の形式 1。実装は Claude Opus 5.6 low。安全の中核で変えたのは `src/tools/check-outcome.ts`（`bun test` の読み方と件数）と `src/tools/deps/bun-lock.ts`（形式 1）。

## 決めたこと
| 決めたこと | 理由 |
|---|---|
| 依存を入れる Bun をそのまま使い、道具の指紋には足さない | 版とハッシュは依存の指紋に入っている。足すと前の計画の鍵が変わる |
| `JUDGE_VERSION` は、はじめ上げず、監査の指摘 2 で `judge-6` に上げた | はじめは「`bun test` は今まで断っていて、古い決まりの証跡が無い」と考えたが、自分で `commands.bun` を書いた構成では有り得た |
| 件数は公式の JUnit の、根の `tests − failures − skipped` | 画面の文字を読まない |
| 形式 1 を受け付ける | Bun の元のコードで、2 との違いは読むときの厳しさだけ。その 3 つは前から断っている（`deps-store.md` §19） |
| `configVersion` の無い lockfile は断ったまま | 並べ方の既定が違い、書き直しで 0 が足される。形式とは別の違い |

## 本物での確かめ（Mac、Bun 1.5.0）
- 適合試験：`bun-install.it` と `command-desk.it` で 26 件合格。
- 手元の形式 1 のリポ 11 個の lockfile を読むだけの検査にかけた：7 個は合格、4 個は `configVersion` が無くて断る。
- 写しで、番号を書き換えずに依存を入れた：sample-app-c（`bun test scripts/test` が合格）、sample-app-b（Bun 1.4.2）は合格。sample-app-f（Bun 1.3.14）は取り寄せで `ConnectionClosed` になり、3 回とも入らなかった。

## sample-app-c の全体の `bun test`（2,839 件）が落ちる内訳
最初に報告した 260 件は、`do plan` が既定で使う git を渡さない試し方のせいで多く出ていた。同じ既定にそろえると、合格 2,693・skip 2・不合格 144・読み込みのエラー 92。
- **読み込みのエラー 92**：見えている原因は `@heroui-pro/react` の部品（`sidebar`・`empty-state` など 11 種）が無いこと。リポでは `vendor:ensure` が別に用意するので、lockfile から入れただけでは揃わない。
- **不合格 144 のうち、git を使う 7 ファイルの 66 件**：多くは、箱の中の git が `/etc/gitattributes` を読めず（Operation not permitted）警告を出し、警告が出たことを失敗と読む試験が落ちる。検査の箱の前からの作りで、直していない。
- **`scripts/vendor-artifacts`・`electrobun-updater-overlay` の 22 件**：同じ用意が要るもの、Bun の版の決め打ち（リポの期待は 1.4.2、動かしたのは 1.5.0）など。
- 残りは画面の部品が無いものと、1 件ずつは調べていないもの。

## 残る点
- `configVersion` の無い lockfile（手元で 4 個）。
- Bun 1.3.14 での取り寄せの失敗（原因は調べていない。これまで確かめてあるのは 1.4 以降）。
- `toolchain.commands` に別の Bun を自分で書いた検査は、終了コードだけで判定する（前からの動き）。
- Linux の箱、Bun 1.4 系での `bun test`、本物の AI を通した流れは確かめていない。

## 監査（`d9371b9`）
- Gemini 4 Neon medium：APPROVED（試験は動かせず、読んだだけ）。直すとよい 2 件は直した：`bun.lock` の無いリポの断る文に「検査では bun も」と出る／`bun` を断る文が `bun test` を案内しない。
- GPT-6.2 Sol medium：**中断**（12/27 12:03）。コードを読んでいる途中で、OpenAI 側が「サイバーセキュリティ上の危険があり得る内容」と判定して止めた。判定も指摘も届いていないので、APPROVED に数えない。

## ミューテーション（借りた機械、`diff`、`03117c0`）
- Killed 559・Timeout 1・Survived 7・NoCoverage 0。7 件はすべて `src/tools/check-outcome.ts`。
- 5 件は試験の穴：報告の前後の空白、後ろに余計な文字がある報告、名前の途中に `--reporter` のある引数。試験を足した。あわせて `--reporter` で始まる引数は、続きの文字によらず断るようにした。
- 2 件は空文字の既定値で、何に変えても同じ動きになるもの。既定値が要らない書き方に変えた。
- 直した後（`3182c2b`）、同じ機械で `check-outcome.ts` をやり直した：Killed 42・生き残り 0。Mac の `verify fast` は 9,209 件合格。

## 監査：Sol の代わり（`4c725c2`、持ち主の決定）
作った担当とは別の Claude が一から審査：**APPROVED**、Blocking 0。Bun 1.3.11・1.3.14・1.4.4・1.5.0 で実際に動かし、不合格・途中終了・読み込みのエラーなどが合格になる道は無かった。直すとよい 3 件：
1. 取り寄せの間に Bun の中身が変わると、測っていない Bun で検査が動く（`snapshot-runner.ts`。箱を開く直前にもう一度照合する）。
2. `toolchain.commands.bun` に、依存を入れる Bun と中身が同じで場所の違うものを書くと、件数を見ない合格と見る合格の鍵が同じになる（前からの鍵。持ち主の設定でだけ起きる）。
3. 依存が 1 つも無いリポでは Bun が `bun.lock` を作らず、断る文の直し方ができない。

### 3 件の直し
落ちる試験を先に書いてから直した。
1. 依存を入れた後、箱を開く直前にもう一度照合し、違えば検査を動かさない。
2. 件数を見るかどうかを、場所ではなく測ったハッシュで決める。`JUDGE_VERSION` は `judge-6`（**安全の中核** `check-outcome.ts`。変えたのは版だけ）。前の証跡は使わず、検査はやり直しになる。
3. 断る文と `deps-store.md` §18 に、依存が 1 つも無いリポでは使えないことを足した。

試験：`verify fast` は 9,211 件合格。Mac の適合試験（`bun-install.it`・`command-desk.it`、本物の Bun 1.5.0）は 26 件合格。

### 3 件の直しの監査（`8615d45`、main `ff911fc` の上）
- GPT-6.2 Sol medium：**APPROVED**（関係する試験 134 件を動かした）。直すとよい 1 件：自分で `toolchain.commands.bun` を書いた場合は `bun.lock` が無くても動くことが §18 から読めない → §18 に足した。
- Gemini 4 Neon medium：**APPROVED**、指摘なし（試験は動かせず、読んだだけ）。
- Mac の `verify fast` は 9,272 件合格。
- 借りた機械の `diff`（`01e5f60`）：全 7 ゲート合格。Killed 208・生き残り 0。
