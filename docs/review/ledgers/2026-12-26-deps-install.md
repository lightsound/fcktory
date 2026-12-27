# 台帳：npm の依存が要る検査（#52、段 1・段 2）

- 対象：`af2f08d..54a3651`。監査 1 往復目は GPT-6.2 Sol と Gemini 4 Neon（実装は Claude Opus 5.6）。どちらも CHANGES_REQUESTED。
- 直しの RED：下の「RED」の列。直す前のコードで 17 件が落ちた（`expected { mode: 'plain' } to match object { mode: 'refused' }` など）。
- 指揮の判断：置き場のファイルに書き込みの許可を残す件は `accepted-design`（どの Box にも読み取り専用でしか見えない）。

| ID | 主張 | 場所 | 区分 | 処分 | 直しと RED |
|---|---|---|---|---|---|
| Neon B1 | `bun scripts/x.mjs` は、ファイルが無いと `package.json` の同名の `scripts` を動かして合格する | `src/tools/check-outcome.ts` `bunProblem` | 安全 | fixed-now | `./` か `/` で始まるものだけ通す。`../` も断る。古い期待値は設計 §10-4 に反していたので改めた。`check-outcome.test.ts` |
| Sol B1 | 公開パッケージ 0 件だと Bun がキャッシュを作らず、Linux の入れ直しが始められない | `src/tools/deps/bun-store.ts` | 原稿で再現 | fixed-now | 工場が先に作る。中身の無い置き場は使わずに取り寄せ直す。`install.test.ts`・適合テスト |
| Sol B2 | ただの引数の `vitest.mjs` を Vitest の起動と誤認する | `src/tools/check-outcome.ts` `vitestMode` | 原稿で再現 | fixed-now | Node がスクリプトとして読みうる位置だけを見る。値かスクリプトか決められない位置は両方とも候補にし、Vitest なら断る。`node --run` も `package.json` の名前を通るので断る。`check-outcome.test.ts` |
| Sol N1・Neon N1 | 任意の依存の欠けを、Bun の文面だけで見ている。出力が切れると見落とす | `bun-store.ts` | 原稿で再現 | fixed-now | 切れたら失敗。加えて、lockfile からこの OS・CPU・libc に要るものを求め（`neededPackages`）、置き場のフォルダと照らす（`notFetched`）。sample-app では Mac 519 件・Linux 518 件が過不足なく一致。`bun-lock.test.ts`・`fetched.test.ts`・`install.test.ts` |
| Neon N2 | 設定ファイルが通常のファイルでないと、変更を見落とす | `src/tools/deps/changes.ts` | 安全 | fixed-now | 読めない設定ファイルは、変わっていなくても断る。`changes.test.ts` |
| Neon N3 | `workspace:` に公開パッケージの行、`null` の欄、大文字違いの名前が通る | `src/tools/deps/bun-lock.ts` | 手組みの IR のみ | fixed-now | 3 点とも断る（段 3 で効くため今直した）。`bun-lock.test.ts` |
| Neon N4 | 設定ファイルの一覧が 2 か所で違う | `changes.ts`・`plan.ts` | 原稿で再現 | fixed-now | 一覧を 1 つにした。`plan.test.ts` |
| Neon N5 | 取り寄せに渡すファイルの許可が umask 任せ | `bun-store.ts` | 原稿で再現 | fixed-now | `0640` にする。`install.test.ts`（umask 077） |
| Sol N2・Neon N7 | 落ちた後の `home-*`・`observe-*` と、使用の記録より前の作業フォルダが残る | `bun-store.ts`・`snapshot-runner.ts` | 原稿で再現 | fixed-now | 作業フォルダの名前にプロセス番号を入れ、死んだプロセスのものを次の起動で消す。`install.test.ts` |
| Neon N7 | `bun install` がツリーの `.env` を読む | `bun-store.ts` | 原稿で再現 | fixed-now | `--no-env-file` を付けた。`install.test.ts` |
| Neon N6 | Linux の引数、任意の依存の欠け、同時の取り寄せの試験が無い | `test/tools/deps/` | — | fixed-now | 3 つとも足した（欠けは本物の Bun で） |
| Sol N3 | 段 1・段 2 の RED の記録が無い | 報告書 | — | accepted-design | 過去の分は作れない。今回から記録する |
| 指揮 8 | 検査が遅い | `bun-store.ts` | — | fixed-now | 内訳を測ると後片付けが最大（負荷 4 で 8.3 秒中 3.5 秒）。改名してから裏で消す。取り寄せの後片付けも同じ形にした（段 3） |

## 監査 2 往復目（`62231d0`）

GPT-6.2 Sol は CHANGES_REQUESTED（Blocking 3）、Gemini 4 Neon は APPROVED。直す前のコードで落ちた記録は `~/.cache/fcktory-reviews/2026-12-26-deps/impl/red/fix2.txt`。

| ID | 主張 | 場所 | 区分 | 処分 | 直しと RED |
|---|---|---|---|---|---|
| Sol A1 | 値を取らない Node のオプションの後の、普通の検査を断る | `src/tools/check-outcome.ts` `readsOf` | 原稿で再現 | fixed-now | 値を取らないものの一覧 `VALUELESS`（20 個、Node 26.15.1 を動かして確かめた）。一覧に無いものは今までどおり疑う。一覧が本物の Node と合うことも試験で見る。`check-outcome.test.ts` |
| Sol B1 | 最後の依存を消すと工場の失敗になる | `src/tools/deps/bun-store.ts` | 原稿で再現 | fixed-now | lockfile の無い状態を、封印・検査・一覧まで通す。許すかどうかは `package.json` から決める。`plan.test.ts`・`install.test.ts`・`store.test.ts`・適合テスト |
| Sol B2・Neon N2 | 残っているパッケージを「削除」と報告する | `src/tools/deps/resolved.ts` | 原稿で再現 | fixed-now | 入るものの増減（`packages`）と宣言の変更（`asked`）を分けた。`resolved.test.ts` |
| Sol N1・Neon N1 | Box が止められたときも、AI のせいに分類しうる | `bun-store.ts` | 原稿で再現 | fixed-now | 自分で終わったときだけ文面を読む。`install.test.ts` |
| Sol N2 | 一覧が、渡されたツリーの lockfile を確かめない | `lock-writer.ts` | 原稿で再現 | fixed-now | 違うとき、書いた記録が無いときは失敗。`install.test.ts` |
| Neon N4 | ワークスペース名の大文字違いを見落とす | `src/tools/deps/changes.ts` | 手組みの IR のみ | fixed-now | `foldName` で比べる。`changes.test.ts` |
| Neon N3 | `written` の古い行が消えない | `bun-store.ts` | — | accepted-design | 消してよいかを確かめる手段が無い。`uses` にあるのは検査の間だけで、承認待ちなどで止まっている Run は見えない。消すと、その Run の検査が工場の失敗になる。増えるのは依存の変更 1 種類につき 1 行（sample-app で約 0.2 MB） |
| Sol（指揮 8 の補足） | 片付けの上限が `openBunStore` ごと | `bun-store.ts` | — | accepted-design | 段 4 で 1 つの Run に 2 つ（検査の役と lockfile を書く役）と決まった。それぞれに上限が掛かる（`deps-store.md` §15） |

規則を変えたので、`JUDGE_VERSION` は `judge-5`、`RULES_VERSION` は `deps-3`。

## 監査 3 往復目（段 4、`c88a099`）

GPT-6.2 Sol は CHANGES_REQUESTED（Blocking 3）、Gemini 4 Neon は APPROVED。前回までの指摘は 2 体とも修正を確認。直す前のコードで落ちた記録は `~/.cache/fcktory-reviews/2026-12-26-deps/impl/red/fix3.txt`。

| ID | 主張 | 場所 | 区分 | 処分 | 直しと RED |
|---|---|---|---|---|---|
| Sol B1 | 依存の無いリポに最初の 1 件を足すと、知らせが「変更なし」になり、人に聞かない | `src/tools/deps/plan.ts` `dependencyNews` | 原稿で再現 | fixed-now | 「入れられなかった」として理由を返す。`dependencies` を渡していない Run でも出る。旧仕様を見ていた試験の 1 行は外した。pnpm・npm は変えていない。`plan.test.ts`・`finish.test.ts` |
| Sol B2 | 取り寄せの Box に渡す基準の設定に、秘密が入っていないことを見ていない | `src/tools/deps/plan.ts` `filesFor` | 安全 | fixed-now | 純関数 `credentialsIn` を足し、`planInstall`・`planLockfile` の両方が通る所で見る。中身は出さない。`mutation-core.json` に登録。`credentials.test.ts`・`plan.test.ts`・`dependencies.test.ts`・適合テスト |
| Sol B3 | リポの中の Bun かどうかを、ホストで起動した後に調べる | `src/do/dependencies.ts` | 安全 | fixed-now | 起動の前に、候補の場所とリンク先を見る。リンクされた作業木と、その元の両方を対象リポとして扱う。渡す環境変数も絞った（vite-plus の版の切り替えは `PATH` と `HOME` だけで動くことを確かめた）。`dependencies.test.ts`（動いたら印を残す偽の Bun） |
| Sol N1 | 設定の同時保存に排他が無い | `src/do/find-tests.ts` | — | accepted-design | 前からある方法で、書く前後の照合がある。壊れるのではなく、後の書き込みが勝つことがあるだけ |
| Sol N2 | spec なしの `--resume` が、指紋の不一致で止まる理由を読めない | `src/cli/run.ts` | 原稿で再現 | fixed-now | 同じ `--spec` を渡すよう 1 行足した。`dependencies-spec.test.ts` |
| Neon N1 | 計画が後で断られても、保存した Bun の版が残る | `src/cli/do.ts` | — | accepted-design | 版を 1 回で決めて固定するのが目的なので、残ってよい |
| Neon N2 | 報告先を自分で指定した `vitest run` も候補になる | `src/do/find-tests.ts` | — | accepted-design | 試しで断られ、理由が要約に出る方が分かりやすい |

## 監査 4 往復目（`729209f`）と、Linux で落ちた試験

GPT-6.2 Sol は CHANGES_REQUESTED（Blocking 2）。監査はこれで終わりで、直しは指揮が差分と試験で確かめる。直す前のコードで落ちた記録は `~/.cache/fcktory-reviews/2026-12-26-deps/impl/red/fix4.txt`。

| ID | 主張 | 場所 | 区分 | 処分 | 直しと RED |
|---|---|---|---|---|---|
| Sol 1 | `"workspaces": []` を書くだけで「最初の依存を足した」になり、人に聞く | `src/tools/deps/plan.ts` `compare`、`src/tools/deps/manager.ts` | 原稿で再現 | fixed-now | 依存の宣言か、空でない `workspaces` があるときだけにした（`asksOf`）。空のときに Bun 1.5.0 が lockfile を作らないことも確かめた。読めない `package.json` は、その理由をそのまま出す。何も求めずに lockfile だけを足した木も「変更なし」になる。`manager.test.ts`・`plan.test.ts` |
| Sol 2 | `dir = "./cache/password=fixture"` のような場所の名前を認証情報と見なす | `src/tools/deps/credentials.ts` `NAMED` | 原稿で再現 | fixed-now | 直前が `/` の名前は数えない。`credentials.test.ts` |
| Sol 2 の残り | 行ごとに見るので、ほかの値の中の `token=…`（例：`"a token=b"`、URL の `?token=…`）や、コメントの中のものも断る | 同上 | — | accepted-design | TOML・INI としては読まない（Bun の読み方とずれると見落とすため）。多めに断る側で、断る文にファイルと行が出るので、持ち主が直せる |
| Linux 1 | 「この Mac の版」の試験が Linux で落ちる | `src/do/summary.ts` `FROM_LABEL` | — | fixed-now | 読み込んだ時ではなく、呼んだ時の機械で文を決める |
| Linux 2 | `stage4-paths`・`stage5-commands`・`stage5-review`（4 件）・`stage5-step-config` が Linux で落ちる（main でも） | `test/do/` | — | fixed-now | 計画を作る組だけ `asMac()` を使う。`fck-worker` がいない機械で落ちていた |
| Linux 3 | `stage5-agents` の「starts no CLI that has the token in its install」が Linux で落ちる（main でも） | `test/do/stage5-agents.test.ts` | — | fixed-now | **守りは Linux でも効いていた**（codex は断られていた）。落ちたのは、断られないはずの agy の方。`asMac()` のせいで `removeTreeSync` が Mac 用の `chmod -R -P` を使い、GNU chmod 9.4 に `-P` が無いので HOME を空にできなかった。`lookUpAgents` の組では `asMac()` を使わない（どの機械として見るかは引数で渡している）。コードは変えていない |

## ミューテーションの生き残り（`61b95cc`、借りた Linux 機）

検出 1,609・時間切れ 3 に対し、気づけなかったものは 267 件（実行時エラーと数え直しの分を含む。`mutation2/undetected-keys.tsv`）。`src/tools/` の 146 件と、`src/tree/store.ts` の 121 件に分けて扱った。塞いだ分は `2b794b9` で、同じ種類の借りた機械で確かめ直した（2026-12-27、`mutation3/report.md`）。

- `recheck-keys.txt` の 111 件（`--only`）：**全件検出**。うち 40 件は 1 回目が時間切れで、その 40 件だけを回し直して検出になった。
- `diff 61b95cc`（対象は、直した `credentials.ts` だけ）：Killed 75・Timeout 2・Survived 2・受け入れ済み 4。Survived の 2 件は次のとおり。
  - `woy9xtl4x`（15 行、`.npmrc` の変数を消す正規表現の `g`）：1 行に変数が 2 つある形（`_authToken=${A}${B}`）の試験を足した。`g` を手で外すとこの試験が落ちることを確かめた（`red/fix6.txt`）。借りた機械では回し直していない。
  - `tr9yzpf96g`（35 行）：下の表のとおり残す。

**見つかった不具合 2 件**（どちらも `src/tools/deps/credentials.ts`。認証情報が、取り寄せの Box に渡る設定に残っていても断らない。RED は `red/fix5.txt`）：

| ID | 不具合 | 処分 | 直し |
|---|---|---|---|
| 穴 1 | `bunfig.toml` の名前を大文字の `\U` で書く（`"\U00000074oken" = "…"`）と見落とす。`\u` と `\U` を区別していなかった | fixed-now | 区別する。本物の Bun 1.5.0 がこの書き方の名前（`url`）を読むことを確かめた |
| 穴 2 | `https://$USER:<パスワード>@…` のパスワードを、変数の名前の続きと読んで見落とす | fixed-now | 名前とパスワードを別々に見る |

合わせて、文字を番号で書いた名前は `.npmrc` でも元の文字に戻して見るようにした（引用符の中を同じように読む実装があるため。多めに断る側）。

| 種類 | 件数 | 扱い |
|---|---|---|
| 試験を足して塞いだもの（確かめ直しで全件検出） | 111 | `recheck-keys.txt`。間違った合格（`vpr check` などが通る、`-e` に似た名前の後の vitest を見落とす）、違う依存（名前の無い行、上のワークスペースと同じ名前の下の写し、別の CPU・C ライブラリ用）、知らせの間違い（`constructor` という名前の依存、後から加わったリンクの `package.json`）を先に見た |
| 直しで行が変わり、key が無くなったもの | 6 | `credentials.ts` の `spelledOut`（5 件）と、消した条件（1 件）。新しい key は上の `diff 61b95cc` で判定した |
| 意味が変わらないもの | 28 | `mutator.accepted.json` に理由付きで登録（うち 1 件は前から登録済み） |
| 残すもの（`src/tools/`） | 1 | `credentials.ts` の `.npmrc` のコメントの終わり（`tr9yzpf96g`）。違いが出るのは、コメントの中に行を分ける特別な文字（U+2028）があるときだけで、今のコードは多めに断る |
| 残すもの（`src/tree/store.ts` の #52 で変えた行） | 4 | 565・569・570・586 行。git が読まない改行と中身、作業木を読むかどうかの指定だけで、できる木は同じ |
| 対象外（`src/tree/store.ts` のほかの行） | 117 | 前から残っているもの（`2026-12-24-tidy-survey.md`） |

## 残るもの

- 裏で消すのは同時に 1 つ、待てるのは検査 2 回分まで。続けて検査すると、消す作業と CPU・ディスクを取り合う。
- 作業フォルダの持ち主は、プロセス番号だけで見分ける。番号が別のプロセスに使い回されている間は、残りが消えない（間違って消すことはない）。
