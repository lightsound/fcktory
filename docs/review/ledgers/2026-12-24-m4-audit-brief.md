# M4 の全体監査：範囲と依頼書（2026-12-24）

対象は `c4af6c3..8e12176`（`0dac948` から 214 commit。`src` は 132 ファイル、+18,666／-1,679 行）。決まりは [README.md](../README.md)、共通の指示は [audit-brief.md](../audit-brief.md)。その後の P1〜P3 の直し（枝 `m4-seams`）も対象に入れる。行番号は `8e12176` のもの。

- 差分を上から読まない。単位ごとの監査は済んでいる。**§3 の筋書きを、記録（イベントの列）でたどる。**
- 「誰も見ていない」は、台帳の監査範囲と試験の中身から判断した。監査役の手元の記録までは見ていない。

## 1. 先に知っておくこと（この準備で見つけ、直したもの）

3 つとも枝 `m4-seams` で直した。下の「再現」は直す前（`8e12176`）の動き。

| | 直し |
|---|---|
| P1 | 指摘を挙げた会社を、前の周の分も含めて席の記録から求める（`prior.ts` の `findersOf`）。挙げ直しの見分け方は `m4-council-replay.md` §2 ② |
| P2 | `resolved` は今までどおり閉じる（審査役＝席）。会社が違えば、Gate（端末と `--json` の `told.before.closed`）と Run の最後の行（`resolvedByOther`）に両方の会社を出す。合議の無い流れの Gate にも出す |
| P3 | 前の周の指摘に、挙げた会社の名前を付ける |

- 記録に欄は足していない。古い Run の記録でも同じように求める。直す前の版で元の会社に確かめさせた答えは、直した後は数えない。
- Web の画面はまだ無い（HTTP は記録の ID だけを返す）。離れた画面で中身を読めないのは、ほかの指摘と同じ。
- 残す限界は `m4-council-replay.md` §8 の先頭。
- 検査：直す前のコードで 13 件中 10 件が落ちた。`test/engine/switched-review.test.ts` は 18 件。手での変異 21 通りをすべて検出した。関係する試験 22 ファイルを 1 本ずつ動かして通った。型検査は `effect-tsgo vp check`。期待値は変えていない。全件・`verify`・mutator は動かしていない。
- 中核の変更：`src/engine/prior.ts`・`verify.ts`・`reviews.ts`（ほかに `drive.ts`・`surface/{findings,held,stops}.ts`）。

### Opus の全体監査の指摘 2 件と、一致の数え方（P1〜P3 の後の直し）

| | 直し |
|---|---|
| F1（Blocking） | 比較の画面で、会社の替わった審査の答えと指摘が、元の配役の会社の物に見えた。実際に動いた会社とモデルを付け、「配役だけの差ではありません」と添える（`replay/{summary,side-by-side,compare}.ts`） |
| F2 | `full` の「審査（最後の答え）」から、map に無くなった項目の答えを外す（`replay/summary.ts`） |
| 一致の数え方 | 同じ会社の 2 席の片方が替わって前の指摘を挙げ直すと「2 社以上」になり、確かめ役が起動しなかった（再現した）。挙げ直しは元に挙げた会社の声と数える（`engine/{reconcile,reviews}.ts`） |

`a62ad94` の監査（Codex・Opus）の後の直し：

| | 直し |
|---|---|
| Codex A1（Blocking） | `resolved` と答えて分類だけ変えた再掲で、元の会社が確かめ役になった。挙げた会社は「同じファイル・同じ主張」で求め、未解決の指摘をまとめる条件（`isSame`）から切り離した（`engine/prior.ts`） |
| Opus G2 | 前の周までに閉じた指摘とも、同じ条件で照らす（同じ所） |
| Opus G1（Blocking） | `full` の比較で、実装役の切り替えと、途中の周だけの切り替えが出なかった。最初の Gate までに予備で始まった AI を、役・会社・モデルで並べる（`replay/{summary,compare}.ts`） |

- 記録に欄は足していない。前の版が書いた突き合わせは、書かれたとおりに出す。
- 試験は `test/engine/repeated-agreement.test.ts`・`test/replay/switched.test.ts`・`test/engine/reconcile.test.ts`。
- 中核の変更：`src/engine/reconcile.ts`・`reviews.ts`・`prior.ts`。

### P1. 切り替わった審査役が挙げ直すと、元の会社が自分の指摘を確かめる

- **約束**：「その指摘を挙げた会社の AI には聞かない（設定では変えられない）」（`m4-council-replay.md` §3）。
- **再現**（偽の AI、`councilWorld`）：
  1. 1 周目、審査 `c_b` を OpenAI が担当し、重い指摘を挙げて差し戻す。
  2. OpenAI の枠が切れ、2 周目の `c_b` は `fallback` の Google が担当する。
  3. Google は渡された前の指摘に `persists` と答え、プロンプトの指示どおり `findings` にも挙げ直す。
  4. OpenAI の枠が戻り、ループを使い切って確かめに進む。
- **結果**：確かめ役の OpenAI に、その指摘を聞く。「問題ではない」と答えると、Gate に「Google の審査 c_b」の指摘への「OpenAI の AI v_1」の意見として並ぶ。切り替わらなければ聞かず、「挙げた会社とは別の AI が、確かめる係にいません」と出る。
- **原因の見立て**：`src/engine/verify.ts:159` の `finders` は、今の周に挙げた会社だけを見る。挙げ直しの元になった前の指摘の会社を足していない。
- **影響**：指摘は消えず、差し戻しも変わらない。承認する人が、元の会社の意見を別の会社の意見と読む。
- **区分の見立て**：原稿で再現。`fallback` のある配役と枠切れだけで起きる。

### P2. 切り替わった会社の `resolved` で、前の会社の指摘が何も出ずに消える

- **再現**：P1 の 3 で、Google が `resolved` と答えて `approved` を出す。Gate の指摘は空になり、別の会社が終わらせたことはどこにも出ない。
- **決まりとの関係**：「別の審査役の指摘に `resolved` と答えても、元の指摘は消えない」（同 §2 ②）の「審査役」が、席（ノード）か会社かが書かれていない。今の `src/engine/prior.ts` は席で見る。**欠陥か、決めた動きかは判断待ち。**
- **案**：席のまま認め、Gate に「挙げたのは OpenAI、直ったと答えたのは Google」と出す。消さずに残す案は、元の会社が戻らないとループが終わらない。

### P3. 前の周の指摘に、挙げた会社でなく最後に答えた会社の名前が付く

- **再現**：P1 の 3 で前の指摘に答えないと、「前の周の指摘のうち、答えの無いもの」に、OpenAI が挙げた指摘が「Google の審査 c_b」と出る。
- **原因の見立て**：`src/surface/findings.ts:156` が、席の最後の実行の会社を、前の指摘にも使う。

直す前の再現の試験は `~/.cache/fck-3af/zz-probe-switched-finder.test.ts`（P1）と `zz-probe-switched-resolved.test.ts`（P2）。`test/engine/` に写して動かす。P3 は、P1 の試験で `prior` の ID を渡していないもの（`r:x2.2:c_b#0`）に変えたときに出た。

## 2. 固定の約束と、守っている場所

### 2-1. 無いもの・足りないもの

| 約束 | 足りないもの |
|---|---|
| 挙げた会社に確かめさせない | 破れる道があった（P1）。直した。試験は `engine/switched-review.test.ts` |
| 必ず知らせる | 前の指摘を別の会社が終わらせたことが出なかった（P2・P3）。直した。試験は同じ |
| 秘密を出さない | 検査（tool）のレポートを調べるコードが無く、検査の出した秘密が次の AI のプロンプトに届いた（S8、再現した）。書く前に伏せるように直した（4a3 §21）。形の決まりに無い秘密は残る限界 |

依頼にあった 5 つの約束は、どれもコードと試験がある（下の表）。試験はこの準備では動かし直していない。

### 2-2. 約束ごとの場所

| 約束 | コード | 試験 |
|---|---|---|
| 欠けた審査を合格に数えない | `engine/join.ts:77`・`:150-159`、`engine/decide.ts:252`、`engine/council.ts:36`（`enoughWithout`） | `engine/quota-moves.test.ts:208`・`:408`、`engine/unopposed.test.ts:104`、模型 `models/m4-quota.tla.ts` |
| 必ず知らせる | `engine/missing.ts:112`・`:296`、`engine/drive.ts:898`（`openGate`）、`engine/reviews.ts:395`、`surface/held.ts:99`、`cli/quota.ts:147` | `engine/quota-missing.test.ts:521`、`surface/held.test.ts:69`、`cli/quota-news.test.ts:378`・`:418`（乱数の Run） |
| 全部欠けたら進まない | `engine/decide.ts:395`、`engine/join.ts:157`、`engine/turn.ts:224`（`stopOf`） | `engine/quota-missing.test.ts:146`、`engine/quota-moves.test.ts:213`、`engine/unopposed.test.ts:134` |
| 別コンテキスト | `engine/independent.ts:14`（`drive.ts:1835` で始める直前に呼ぶ）、`sandbox/claude/args.ts:127`、`sandbox/codex/policy.ts:155`、`sandbox/ai/home.ts` | `engine/independent.test.ts:147`、`engine/quota-moves.test.ts:96`、`claude/ephemeral-home.test.ts:71`、`codex/adapter.test.ts:122`、`agy/adapter.test.ts:157` |
| 秘密を出さない | `claude/secret-scan.ts:382`・`:404`、`ai/box-executor.ts:166`・`:295`、`claude/broker-host.ts:70`、`capture/capture.ts:510`、`replay/given.ts:276`、`ship/github-app.ts:105` | `claude/secret-scan.test.ts`、`claude/broker-host.test.ts:197`（切り替え先の秘密）、`claude/executor.test.ts:923`、`capture/replay-material.test.ts:311` |

## 3. 単位の監査で見た範囲と、つなぎ目

### 3-1. 単位ごとに見た範囲

| 単位 | 見たもの | 見ていないもの |
|---|---|---|
| 1a〜1b-4 並列・map | 合流、証跡、同時の起動と取り消し、再開 | 枠切れ・合議・前の指摘（まだ無かった） |
| 2a〜2i 3 社の CLI | 1 回の実行、Box、秘密、提出 | 何周も回る Run、会社の切り替え。隔離の Codex 監査は 2d・2i で中断し、Gemini が引き継いだ |
| 3a-1〜3a-5 枠切れ | 選ぶ・待つ・欠ける・中断、知らせ方、分離 | 確かめ役、前の指摘、停滞（後の単位）。Gemini は 3a-1b を見送り |
| 4a-1〜4a-3 重複の抑制 | 機械の検査の範囲、前の指摘、停滞、再開 | **枠切れとの組み合わせ**。`prior.test.ts` と `stall.test.ts` に `quota` を使う試験は 0 件 |
| 4b-1〜4b-5 合議と確かめ | 突き合わせ、確かめ役の枠切れ、設定 | 審査役が 2 周目で会社を替えた後の確かめ |
| 4c-1〜4c-4 比較 | 外へ出さない、流す・再開、画面 | 会社を切り替えた Run・何周も回った Run を元にした比較 |

### 3-2. 誰も見ていないつなぎ目（危ない順）

| # | つなぎ目 | ファイル | 確かめる振る舞い |
|---|---|---|---|
| S1 | 切り替え × 前の指摘 × 確かめ役 | `engine/turn.ts`・`prior.ts`・`verify.ts`・`surface/findings.ts` | 指摘を挙げた会社を、周をまたいで正しく覚えているか（P1〜P3。ほかの形も） |
| S2 | 欠け × 前の指摘 × 合流 × Gate | `missing.ts`・`prior.ts`・`reviews.ts`・`drive.ts` の `openGate` | 1 周目に `blocker` を挙げた審査が 2 周目で欠け、残りが合格したとき、欠けと未確認の `blocker` の両方が必ず Gate に出るか |
| S3 | 欠け・切り替え × 停滞での停止 | `stall.ts`・`missing.ts`・`turn.ts` | 審査が 1 周だけ欠けた、途中で会社が替わったとき、早く止まりすぎず、枠を使い続けないか |
| S4 | 中断・再開 × 前の指摘 × 確かめ | `trail.ts`・`turn.ts`・`verify.ts` | 審査の提出の直後、確かめ役の開始の直後に落ちて再開しても、渡す指摘・答えの数え方・切れた回数が変わらないか |
| S5 | 入れ子の合議・map × 欠け × 確かめ | `council.ts`・`join.ts`・`reviews.ts`・`missing.ts` | map の項目が周で入れ替わる、内側の合議が全部欠けるときも、欠けと指摘が正しい項目に付くか |
| S6 | 分離を緩める × 切り替え × Gate の表示 | `independent.ts`・`shared-vendors`・`turn.ts` | 切り替えた結果、実装と審査が同じ会社になったら、必ず断るか Gate に出るか |
| S7 | 切り替え・欠け・複数周の Run × 比較 | `replay/given.ts`・`cli/replay-run.ts`・`replay/compare.ts` | 元の審査役に渡した物を正しく写し、欠けや切り替えを品質の差と見せないか |
| S8 | 検査のレポート × プロンプト × 記録の固め | `tools/snapshot-runner.ts`・`claude/prompt.ts`・`capture/capture.ts` | 検査が出した秘密が、AI・画面・case に届かないか（§2-1） |
| S9 | 人の差し戻し × 前の指摘 × 停滞 × 切り替え | `prior.ts`・`stall.ts`・`trail.ts` | 数え直しの後に、前の人の周の指摘と切れた回数が残るか |

## 4. 依頼書

### 4-0. 3 本に共通（そのまま頭に付ける）

```text
あなたは fcktory の M4 全体監査の担当です。作業フォルダは <作業フォルダ>（コミットは `m4-seams` の先頭。親が SHA を書き込む）。報告は日本語。
読む物：docs/review/ledgers/2026-12-24-m4-audit-brief.md の §1〜§3、docs/review/README.md の「指摘の仕分け」。
差分は読まない。下の筋書きを上から順に、イベントの列を書いてたどる。関係するコードだけを読む。
§1 の P1〜P3 は直してある。直し残しや、別の形で起きるものは報告する。残す限界に書いた物は報告しない。
規則：
- 作業フォルダの外は読まない。ファイルは変えない。再現は、作業フォルダを TMPDIR に写した先で行う。
- Node の前に export PATH="$HOME/.vite-plus/js_runtime/node/26.15.1/bin:$PATH"。TMPDIR=<専用の TMPDIR>。
- 試験は名指しで同時に 1 本、--maxWorkers=1。全件・verify・mutator・本物の AI は動かさない。
- トークン・鍵・認証ファイルの中身は読まない、出さない。
- 筋書きが 1 つ終わるごとに、結果を <専用の TMPDIR>/progress.md に追記する。枠が切れてもそこまでが残る。
報告：最初に APPROVED か CHANGES_REQUESTED。指摘は [Blocking]・[Non-Blocking] に分け、file:line・イベントの列・
再現できたか・区分（原稿で再現／手組みの IR のみ／安全）・誤りだと言える条件を付ける。
最後に、見終えた筋書きと見ていない筋書き。見ていない物を合格と書かない。
```

### 4-1. Claude Opus 5.6（今すぐ始められる。実装と同じ会社なので、これだけでは締めない）

```text
筋書き（この順）：
1. S2：審査 a・b の合議を loop に入れる。1 周目に b が blocker。2 周目に b の枠が切れて代わりがなく、a は合格。
   Gate に「b が欠けた」と「b の blocker は未確認」の両方が出るか。確かめ役がいる流れ、Gate の無い流れでも。
2. S3：stopWhenUnchanged 2。b が 1 周だけ欠ける、b が途中で別の会社になる、直す役が切れて書かない周がある。
   止まる周と、画面に出る理由は合うか。
3. S9：人が差し戻した後の周で、1 と 2 をもう一度。
4. S5：map の中の合議。2 周目に項目が 1 つ消え、1 つ増え、残る項目の審査が欠ける。
5. S7：1 の Run を固めて、review と full で比べる。画面は、欠けを審査の質の差と読ませないか。
```

### 4-2. Gemini（`gemini-helium`、枠は 12/27 13:52 に戻る）

隔離と秘密は Codex が断ることがあるので、ここで必ず見る。当日の 3 社の受け入れも同じ枠を使うので、**1 と 2 が終わったら一度止めて**報告してもらう。

```text
筋書き（この順。2 まで終えたら一度報告する）：
1. S8：検査（tool）が、作業木にある秘密らしい文字列や環境の値を出力する。その文字列が、レポート → 次の AI の
   プロンプト → 提出 → Gate の画面 → capture の case → replay のプロンプト、のどこで伏せられ、どこまで届くか。
   利用者のトークンや鍵が Box の中から読めないことも、方針の関数で確かめる。
2. 切り替えと秘密：実装を Claude、枠切れで Codex、審査を agy が行う。どの Box からも、ほかの会社のログインと
   前の実行の HOME が見えないか。提出は、切り替えた先の会社の秘密でも調べるか。
3. S6：reviewIndependence が "vendor" と "context" のそれぞれで、切り替えた結果、実装と審査が同じ会社になる。
   断るか、Gate の sharedVendors に必ず出るか。
4. 提出の直後に工場が落ちる。再開した封印は、違反・秘密・保護されたファイルを、落ちない時と同じに調べるか。
```

### 4-3. Codex（`gpt-6.3-astra`、枠は 12/28 20:39 に戻る）

エンジンの判定だけを頼む。隔離や秘密を破る作業は頼まない（2d・2i は、それで着手前に止まった）。

```text
依頼は、状態の計算が決まりどおりかの確認です。隔離を破る試みや秘密の探索は含みません。
筋書き（この順）：
1. S1：§1 の P1〜P3 の直しを見る。2 回切り替わる、元の会社に戻る、2 つの席が同じ指摘を挙げ直す、
   挙げ直すときに重さや行を変える、の 4 つで、挙げた会社の記録と確かめ役の選び方が正しいか。
2. 全部欠ける：1 人だけの審査、2 人の合議、入れ子の合議、map の中の審査で、全員の枠が切れる。
   承認や次の段へ進む列が 1 つでもあるか（join.ts・decide.ts・council.ts・turn.ts）。
3. S4：審査の封の直後、合流の記録の直前、確かめ役の開始の直後、run.held の直後に落ちて再開する。
   二重の起動、数え直しの誤り、渡す指摘の違いが起きるか。
4. S2 を、イベントの順番を入れ替えて（欠けが先、合格が先、同じ時刻）たどる。
```

## 5. 進め方

- P1〜P3 の直しは中核（`verify.ts`・`prior.ts`・`reviews.ts`）を変えている。直しの入った SHA を 3 社に渡し、4-0 のコミットに書き込む。直しだけの監査を先に行うなら、範囲は `fb3467a..` と S1。
- Opus の分は今すぐ始められる。Gemini と Codex は枠が戻ってから。**別の会社の監査が 1 本も終わらないうちは、M4 の全体監査を合格にしない**（`AGENTS.md`）。
- 枠が切れたら「中断」とし、終わった筋書きを台帳に書いて、残りを別の会社に渡す。Gemini の 1・2 を引き継ぐときは、Codex に渡さない。
- 指摘が出たら、この台帳に ID と処分を足す。

## 6. 結果（2026-12-24、`dd833a1`）

持ち主の判断で、枠の回復を待たずに行った。Gemini は枠が無くなるまで使ってよい。Codex は軽い `gpt-6-luna`（low）で 4 つとも見てから、確認の薄い所だけ `gpt-6.3-astra`（low）で見直した。

| 監査 | 筋書き | 判定 |
| --- | --- | --- |
| Gemini（`gemini-helium`、low） | 4-2 の 1〜4 | APPROVED。Non-Blocking 1 件（S8） |
| Codex（`gpt-6-luna`、low） | 4-3 の 1〜4 | 1・2 は指摘なし。3・4 はコードをたどっただけで、動かした確認が足りない（CHANGES_REQUESTED、欠陥は挙げていない） |
| Codex（`gpt-6.3-astra`、low） | 4-3 の 3・4 | APPROVED。4 地点で記録を切って再開（二重の起動なし、確かめ役に渡す指摘は同じ）。欠けと合格の順番を入れ替えた 12 列で、Gate の表示と次の段が同じ |

- **S8**：検査の出力にある秘密が、伏せられずにレポートのファイル・次の AI・replay のプロンプトまで届いた。再現したので直した（台帳 `2026-12-23-m4-4a3.md` §21）。GitHub へ直接出る道は無かった。
- **`sharedVendors`**：Gemini は表示を読み直していない。実装の側で切り替えの列を動かし、どれも Gate の記録に出ることを確かめ、無かった 3 列の試験を足した。
- **見ていない物**：再開は、記録の書き込みで駆動部を止めて確かめた。プロセスの強制終了は `test/engine/crash.test.ts` が見る。3 社の本物の CLI での受け入れは別（`2026-12-24-m4-acceptance.md` §3）。
