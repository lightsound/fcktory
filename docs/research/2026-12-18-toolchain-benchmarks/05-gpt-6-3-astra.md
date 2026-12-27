# fcktory のツールチェーン選定　独立実測レポート

2026-12-18 JST　GPT 6.3 Astra　対象は設計 v4、M0a〜M1 の開発環境と標準プリセット。以下は採用提案で、リポジトリには未反映。

| 論点 | 推奨 | 選択を左右した実測 |
|---|---|---|
| AoT | 本体は `bun run`。固定機能の小型ブリッジだけ配布要件が生じたら `bun compile --trim` | Effect と SQLite は動作。外部 TS の既定ロードに失敗。標準入出力の小例で起動差は約 1 ms |
| 自身の検査 | 明示設定した `vp check` に統一。Bun 内蔵は単独開発や診断に使える | 不正9件は双方全件検出。設定なしの vp は9件とも見逃し exit 0 |
| テスト | 純粋コアは Node + Vitest、Bun 依存箇所は `bun test` | Vitest 実体を揃えると vp・Mutator・Oracles が通過。Bun 子プロセスは置換が効かず正常終了 |
| コード衛生 | 横断構造検査は ast-grep、TS の常設規則は Oxlint、削除は厳密な許可リストのみ | 同名のローカル関数を区別できたのはスコープを見た規則。コメントの種別だけでは意図を区別できない |

## 検証範囲と再現条件

- Darwin 27.2 arm64、Node 26.15.1、Bun `1.4.6-canary.1+fdefac451`、vp 1.8.0。**1.5 安定版・東京 Linux VM の結果には外挿しない**。外部サービスの認証は変更せず、公開 npm 配布物、ローカル CLI、公式資料を使用。既存リポの参照は指定された設計資料のみ。実験は `/tmp/fck-probe-astra` 内。Git 差分モード、SSH は使用せず、検証中の Git 起動を避けるためテスト用 PATH に終了専用のスタブを置いた。
- vp の Bun シムは依存導入後、同じパスでも安定版 `1.4.5+a7733435c` に変わった。以降は一時ディレクトリの PATH 先頭に指定 canary の実体へのリンクを置き `bun --revision` で確認。CI も作業ディレクトリ内で確認すること。
- npm 配布物の取得は下記。postinstall は止めた。ast-grep は配布済みネイティブ実体を実行時に解決した。vp が示した同梱版は Vite 8.3.8、Oxlint 1.94.0、Oxfmt 0.79.0、tsrs 7.1.0-beta.tsrs4、Vitest 5.1.1。
- 初回は Vitest 5.1.2、その後 **5.1.1** に合わせた。計測した時間は並行負荷、OS キャッシュ、プロセス起動を含む。ビルドは各1回。精密な速度順位や省メモリ性は判定しない。

```sh
bun add --ignore-scripts --exact effect@4.2.1 @typeonce/effect-machine@0.48.0 @types/bun@1.4.5 vite-plus@1.8.0 typescript@7.1.2 @typescript/native-preview@7.0.0-dev.20260707.2 vitest@5.1.2 fast-check@4.11.1 @tanstack/oracles@0.0.7 @mizchi/mutator@0.5.9 @ast-grep/cli@0.51.4 oxc-parser@0.163.0 magic-string@1.5.1
# 初回の混在試験後
bun add --ignore-scripts --exact vitest@5.1.1
```

## ① AoT の境界と効果

[Bun compiler](https://bun.com/docs/compiler) と実機の `bun compile --help` のとおり、`bun build --compile` は実行環境込みのバンドルで JIT を使う。`bun compile` は `bun build --compile --aot` の短縮形。`bun --aot` でその場で動かす経路と、配布する実行ファイルは別々に確認した。

小型エンジンは Schema.Number で状態と Increment イベントを定義、Machine.make().handle() の update で加算、Effect.scoped と Effect.gen 内で LocalMachine.start、ref.send、メモリ DB で SELECT 42 を実行。各方式で 42、exit 0。別の標準入出力の例は console を非同期反復し、空行を捨て、JSON を1行読んで id を持つ固定応答を返す。完全な MCP 実装ではない。

| 対象と方式 | ビルド実時間 | ファイル MB（10進） | 起動から終了の中央値 ms |
|---|---:|---:|---:|
| エンジン TS 直接 | — | — | 312.65 |
| 同 通常 compile | 0.173 s | 138.30 | 108.34 |
| 同 AoT | 7.858 s | 70.70 | 54.47 |
| 同 AoT + trim | 8.303 s | 65.72 | 36.73 |
| 標準入出力 TS 直接 | — | — | 32.86 |
| 同 AoT | 3.336 s | 56.52 | 30.95 |
| 同 AoT + trim | 3.869 s | 39.64 | 31.85 |

各方式1回を除外後、実行順を回して15回ずつ新プロセスで測定し stdout と終了コードを照合。エンジン直接は 199〜913 ms、AoT は 30〜207 ms と幅がある。標準入出力は3方式の範囲が重なった。固定 JSON を出すだけなら trim 24.21 MB。実際の I/O を加えた表の値を配布判断に使う。常駐時の毎秒処理件数やメモリ、復元・並行処理の正しさはこの実験からは分からない。

```sh
bun check --aot --explain bench/engine.ts
bun --aot bench/engine.ts
bun build --compile bench/engine.ts --outfile engineplain
bun compile bench/engine.ts --outfile engineaot
bun compile --trim bench/engine.ts --outfile enginetrim
```

`bun --aot` はこの例で 12.82 s。`check --aot --explain` は 301 files / 189,986 lines、型エラーなし。Effect 内の動的正規表現2件に TS100058、Machine の start のプロパティ検索、WeakMap、複数のオブジェクト形状に関する指摘が出た。パッケージ内で高速化対象になったプロパティアクセスは 5,548/18,661（29.7%）。これはコンパイラの静的分類であり、CPU 時間の比率ではない。[診断の意味](https://bun.com/docs/compiler/explain)

### 外部 TS を後から差し替える実験

`const m = await import(process.argv[2]!)` で絶対パスのモジュールを読み `m.default(4)` を出力。関数を `n+1` から `n+9` へ変更して別プロセスで再実行した。

| 経路 | 結果 |
|---|---|
| `bun bench/loader.ts "$path"`、通常 compile | 5 → 13。再ビルド不要 |
| `bun check --aot --explain bench/loader.ts` | TS100064 警告だが exit 0。`bun --aot` も初回 5 を返した |
| `bun compile`、同 `--trim` | ビルド成功。実行は外部ファイルが埋め込まれておらず ERR_MODULE_NOT_FOUND、exit 1 |
| `bun compile --aot-allow-code-from-disk bench/loader.ts --outfile disk` | 5 → 13。5.11 s、62.93 MB、既定版は 61.52 MB |

[公式互換表](https://bun.com/docs/compiler/compatibility)では、ディスク側コードはインタプリタで動き、組み込み済みモジュールを import できず、依存パッケージも別コピーになる。Effect の同一性や共有状態が問題になるかは依存ごとに検証が必要。`--compile-in-place` はビルドしたマシン限定。埋め込んだ定義を更新するには再ビルドが必要で、実行時にファイルとして読み直す外部 JSON 等は別。長寿命プロセスのモジュールキャッシュ更新は未検証。実行可能な TS は信頼した定義に絞り、対象リポ側のコードにホスト権限を渡さない。既存の隔離境界を維持する。

結論は、本体の常駐と動的定義が主なら JIT。固定の小バイナリを1ファイルで持ち運ぶ利点がある場合のみ AoT を試す。採用時は Linux の実配布物で標準入出力、終了、エラー、起動、常駐負荷を再計測する。

追試で `await import("./pipe.ts")` と静的に解決できるパスも確認した。AoT は2モジュールを取り込み、元ファイルを `n+9` から `n+2` に変更後も 13 → 13、TS 直接実行は 6。`import()` という構文だけで可否を決めない。

## ② 静的検査は明示設定した vp を採る

[vp check 公式](https://viteplus.dev/guide/check)の条件を満たす設定をパッケージのルートに置き、次の形で検証した。

```ts
import { defineConfig } from "vite-plus";
export default defineConfig({ lint: { options: { typeAware: true, typeCheck: true } } });
```

```sh
vp check --continue-on-error --deny-warnings
# 比較側
bun check --no-script
bun lint --no-script --type-aware --max-warnings=0 main.ts
bun fmt --no-script --check main.ts
# 対照。すべてローカル依存にある実体
tsc --noEmit
tsgo --noEmit
tsrs --noEmit
```

`strict: true`、`noUncheckedIndexedAccess: true`、`skipLibCheck: false`、`module: "Preserve"`、`moduleResolution: "Bundler"`、`target: "ESNext"`、`types: ["bun"]`、`noEmit: true`。検査用 tsconfig は main.ts を明示。エンジン例に Brand の RunId と JobId、Context.Service、Layer.succeed、Effect.gen と provide、Schema.decodeUnknownSync、SQLite の行型、Bun.spawn のパイプ、Bun.serve を追加した。spawn/serve はここでは型検査のみ。正常例と独立した不正9件の全体を比較した。

| 検査 | 正常時 exit | 不正時 exit | 検出件数 |
|---|---:|---:|---:|
| bun check | 0 | 1 | 9 |
| bun lint --type-aware | 0 | 1 | 9 |
| tsc 7.1.2 | 0 | 2 | 9 |
| tsgo 7.0.0-dev.20260707.2 | 0 | 1 | 9 |
| tsrs 7.1.0-beta.tsrs4 | 0 | 2 | 9 |
| vp check 設定あり | 0 | 1 | 9 |
| vp check 設定を退避 | — | **0** | **0** |

全9件は TS2322。Bun check の表示は 451 files。比較したファイル位置は順に 44:14、45:14、46:14、47:44、48:14、49:14、52:47、53:47、54:14。内容は JobId→RunId、未供給 Store の消失、失敗型 missing の消失、Increment.by に文字列、Schema.String の値を number へ、SQLite の数値を string へ、spawn の不正 stdout、serve で数値を返す fetch、ReadableStream を string へ。SQL と行型の対応自体は検証しない。型アサーションや誤った SQL 型注釈を防ぐのは実 DB テスト。

- 型情報付き lint では両方とも浮いた Promise を no-floating-promises として警告し、既定は exit 0。上記の警告上限を付けると両方 exit 1。整形済みで型だけ不正な例を bun fmt は正しく通し、意図的な空白崩れは Bun と vp がともに exit 1 とした。すべての整形規則の一致を意味しない。
- `vp check --no-lint --no-fmt` は明示したパッケージルートと上記 defineConfig で9件を検出した。途中で親のみに package.json があり、子にプレーンな設定オブジェクトを置いた試行では `No checks enabled`。どちらの差に由来するかは未分離。実際の CI の cwd から不正例で検出を確認する。`--continue-on-error` は先行する fmt エラーがあっても他の結果を集めるために使う。
- [Bun check 公式](https://bun.com/docs/runtime/check)は TS 7.1 互換を掲げる一方、本 canary の `process.versions.typescript` は `7.0.2` で、Mutator のログもこの値を表示した。互換目標と実体のバージョン表示を混同しない。今回の一致をもって高度な型推論すべての互換性を保証できない。実リポの project references、宣言出力、より深い型、異なる診断コードは未試験。

**判断理由**　Bun 内蔵で正確さを損ねた実例は今回ない。逆に Bun の方が正確という根拠もない。純粋コアで Vitest を置き、標準プリセットの vp と禁止構文規則を共用するなら、同じ設定とエディタ運用に揃える利点が大きい。通常の必須検査は一系統にして、更新時に独立した `tsc --noEmit` と正常・異常の小例で比較する。型検査が設定されていない対象リポでは vp 成功を型検査済みと記録せず、別途そのプロジェクトの型検査を実行する。Bun 側を選ぶ場合も、今回重複した2コマンドの役割を確認してから常時実行を決める。

## ③ テストはパッケージ境界で分ける

純粋な ir / kernel / reducer / doctor は Node + Vitest 5 で固定し、Mutator と Oracles を同じパッケージから使う。store-bun / harness-bun は実際の Bun で SQLite、プロセス、終了と回収を検査する。最初は core と bun-io の2つのテスト対象で足りる。純粋側で Bun のグローバル型を暗黙に見せず、実行層から依存を注入する。Vitest の include と `bun test` の作業ディレクトリを分け、同じテストを2回拾わない。共通の入出力例を両環境から読み、判定ロジックの二重実装を避ける。

### 実行結果

| 実行方式 | 観測 |
|---|---|
| `bun test`、bun:test から SQLite と spawn | メモリ DB の 41+1、/bin/echo の stdout、exit の3アサーション成功 |
| Node + Vitest 5.1.2 で同じ I/O、import を vitest に変更 | bun:sqlite が解決できず収集前に失敗 |
| `bun --bun ../node_modules/vitest/vitest.mjs run` | 5.1.2 は I/O 1件成功。5.1.1 の既定 forks は child.channel?.unref is not a function で失敗。5.1.1 でも `--pool=threads` は成功 |
| `bun --bun ../node_modules/.bin/mutator --runner vitest -j 1 --max-workers 1` | node:module に findPackageJSON の export がなく exit 1 |
| Node で Mutator を起動し `--runner bun` | 型検査込み5変異を実行。3 killed、2 survived。SQLite の :memory: を空文字にする変更と close 削除を見逃した。テスト側が観測していない挙動で、ランナーの失敗とは判定しない |
| `bun test` で Oracles の列挙型 Law | Vitest 導入時も、Vitest のパッケージを一時退避して解決不能にした時も3件成功。後者で Node の oracle-gaps は vitest/node 不在で exit 2、refused |
| 版を揃えた Node + vp test、Mutator、oracle-gaps | 3 tests pass、Mutator 2/2 killed、Oracles 2/2 killed・0 gaps。Bun 起動の oracle-gaps もこの純粋例は通過 |

### 見落としやすい Vitest の二重ロード

vp 1.8.0 が依存する Vitest は 5.1.1。明示的な Vitest 5.1.2 と混在させると、通常の `vitest run` と oracle-gaps は成功するのに `vp test run` は 0 tests、Mutator は dry run exit 4。どちらも `Cannot read properties of undefined (reading 'config')`。5.1.1 に揃え、パッケージ側と vite-plus 側の `vitest/node` が同じ実パスに解決されることを確認した後、両方成功。バージョン文字列だけでなく依存の重複も監視する。

根拠は配布物 [Mutator の runtime.ts](https://unpkg.com/@mizchi/mutator-vitest@0.5.9/src/runtime.ts) が `vite-plus/test` → `vitest` の順に解決し、[Oracles の check.mjs](https://unpkg.com/@tanstack/oracles@0.0.7/oracle-gaps/check.mjs) が対象の `vitest/node` を解決する点。単にコマンド名を vitest に変更しても Mutator 側の優先順は残る。初期構成は Node 26.15.1、vp 1.8.0、Vitest 5.1.1、fast-check 4.11.1、Mutator 0.5.9、Oracles 0.0.7 を固定。Mutator CLI は Node >=24、Vitest アダプタの peer は ^5.0.0。Oracles は Vitest ^4.1.0 || ^5.0.0、fast-check ^4.0.0 を要求する。[Oracles 配布 manifest](https://unpkg.com/@tanstack/oracles@0.0.7/package.json)・[Mutator CLI](https://unpkg.com/@mizchi/mutator@0.5.9/package.json)

```sh
# 各テスト用ディレクトリから。親に node_modules
vp test run
node ../node_modules/.bin/mutator --runner vitest -j 1 --max-workers 1
node ../node_modules/.bin/oracle-gaps --package . --source src/step.ts --contexts 1 --no-store --seed 42 --out ./report
# Bun I/O 側
bun test
node ../node_modules/.bin/mutator --runner bun -j 1 --max-workers 1
```

[Vitest アダプタ](https://unpkg.com/@mizchi/mutator-vitest@0.5.9/src/session.ts) は createVitest、Vite プラグインと setupFiles を使用し、通常の Vitest coverage は無効化する。Mutator 自身のヒット計測と V8 カバレッジは別。[Bun アダプタ](https://unpkg.com/@mizchi/mutator-bun@0.5.9/src/session.ts) は dry run と変異ごとに bun test を起動し、--isolate、preload、JUnit を組み合わせる。[公式のランナー説明](https://github.com/mizchi/mutator/blob/main/docs/runners.md)どおり実験扱い。I/O の変異はまず任意検査で使い、大規模な並列・タイムアウト・カバレッジ帰属を確認するまでは必須化しない。

### 子プロセスの計装を直接検証

[child-writes.mjs](https://unpkg.com/@tanstack/oracles@0.0.7/oracle-gaps/child-writes.mjs) が [child-schemata.cjs](https://unpkg.com/@tanstack/oracles@0.0.7/oracle-gaps/child-schemata.cjs) を読み込み、node:module.register で ESM ローダーを登録する。実験では target.mjs が ORIGINAL を export し、consumer.mjs が静的 import して表示する。ORACLE_GAPS_CHILD_SCHEMATA に `[[対象の実絶対パス, "export default 'INSTRUMENTED'"]]` の JSON ファイルパス、ORACLE_GAPS_CHILD_WRITES にログパスを設定した。

`NODE_OPTIONS=--import=<child-writes.mjsの絶対パス>` でも、直接 `--require <child-schemata.cjs>` でも Node は INSTRUMENTED、Bun は ORIGINAL。全て exit 0。Node 26 では register に DEP0205 も出た。これは配布ローダー単体の置換試験で、すべての子プロセス構成の網羅試験ではない。Node 側から起動した Bun プロセスの内部まで自動計装された扱いにしない。純粋例の成功だけで Bun 全面移行はできない。


### CI の合否は終了コードだけで決めない

- コア例は `step(n) = n+1` の 0 と 1 を列挙し、独立の期待値 1 と 2 を比較。決定性検査を含む3件が成功した。判定だけ `check: () => pass` に置換すると、同じ3件が通り、**0 killed / 2 gaps / exit 0** となった。結果 JSON の `results[].outcome` は正常例が killed、弱い例が survived。`provisional` は双方 false。完了確認、baseline、対象件数、未所有、判定不能、見逃し数を別に扱う。少なくとも必須の Law の未検出を成功扱いしない。例外を許す場合は理由を記録する。Mutator も今回の2 survivors で exit 0。必要な場合は `--fail-on-survived` 等を明示する。
- 逆方向の対照として、入力99だけ誤る関数を同じ入力0・1で検査すると 3/3 killed、0 gaps。探索範囲の穴は残る。境界値、生成履歴、エラー、再試行、復元の代表例を仕様から用意すること。fallow は確定どおり別枠で残す。
- 通常テスト、変異検査、oracle-gaps は独立して実行し、二重計装を避ける。Mutator は変更関数を優先、Oracles は独立モデルで仕様を守りたい遷移へ集中。今回の小例での成功はバージョン更新時に再確認する。

## ④ ast-grep の置き換えは用途ごとに判断する

既存の変更パス配列を直接渡す `ast-grep scan` と、0件なら no_targets とする設計を維持する。常時適用する TS 規則の一部は vp に寄せる。`jssg` は [Codemod の JavaScript ast-grep](https://codemod.com/blog/jssg) で、`@ast-grep/cli` の別名ではない。今回の実行対象は CLI 0.51.4。

| 手法 | 適した使い方と判断 |
|---|---|
| [ast-grep](https://ast-grep.github.io/guide/rewrite/rewriter) | 複数言語、変更ファイル限定、構文だけで一意な書換え。標準で維持。単純パターンでは名前解決が足りない |
| [Oxlint jsPlugins](https://oxc.rs/docs/guide/usage/linter/js-plugins.html) | TS/JS の恒常的な禁止規則。scope・診断・fix を vp で共用する。型や別名 import、再 export の追跡は個別に試験する |
| Oxc parser + MagicString | 独自ツールが生成したと断定できるコメント等の小範囲削除。既存の lint 規則で表現できるなら独立工程を増やさない |
| [GritQL](https://docs.grit.io/language/syntax) | 大きな宣言的移行に向く。今回の既存ルール資産や単純な禁止構文のためにもう一つ実行系を増やす利点は小さい |
| [Biome プラグイン](https://biomejs.dev/guides/plugins/) | GritQL などで診断や修正提案が可能。Biome 既採用なら候補。vp の案件に検査基盤を二重導入する理由は薄い |
| [ts-morph](https://ts-morph.com/details/comments) | 型・シンボルを跨ぐ一括変更向け。コメント範囲やノードの操作は可能でも、その文章を消してよいとは判定できない |

後半3手法と jssg は一次資料による機能比較。速度の順位づけや全製品の網羅調査はしていない。

### 実測と削除の境界

```sh
ast-grep run -l ts -k comment --json=compact sample.ts
ast-grep run -l ts -p 'old($N)' --json=compact sample.ts
vp lint --fix fixed.ts
node strip.mjs
```

- 例にライセンス、SPDX、@ts-expect-error、oxlint-disable-next-line、日本語説明、PURE 注釈、コードだけの1行、説明付きの行、JSDoc の計9コメントと、絵文字・スラッシュ入りの文字列を用意した。ast-grep はコメント9件を正しく拾い、文字列は除外。呼び出しパターンは外側の old(1) と引数が遮蔽する old(2) の両方に一致した。独自条件を追加しない単純パターンの結果である。
- Oxlint ルールで scope.set を親へたどり、ローカル宣言があれば対象外とすると、実際の変更は外側の old(1) → modern(1) だけだった。これは構文とスコープの実証用。実用では置換先の存在・衝突、相当する挙動も要確認。
- Oxc の comments の start/end を MagicString に渡し、行頭の空白以外にコードがなく、コメント全体がテスト用許可文字列 `// old(1);` と一致する場合だけ削除。改行は維持した。9件中1件、再実行は8件中0件。期待した文字列との全体一致も確認した。**一般のコードらしいコメントを安全に削除できるという結果ではない**。

実運用では任意の説明やコード例は報告だけにする。自動削除はプロジェクトが予約した生成マーカー等に絞る。ライセンス・著作権、JSDoc、TS/ESLint/Oxlint/Prettier、三重スラッシュ、PURE、バンドラ・カバレッジ指示、sourceMappingURL とその隣接行は保護する。構文エラー、曖昧な対象、改行の変化、意図しない差分があれば修正を止める。修正は隔離した作業コピーで再解析、再適用差分ゼロ、静的検査、テストを確認する。TSX、CRLF、多行、ASI、未解決 import は本例の試験範囲外。対象リポの設定や JS プラグインを評価する処理も既存の隔離内で動かす。

## 設計資料への反映案

1. `docs/tech-stack.md` の図と本文は対象リポの標準を Bun と記載している箇所がある。今回の指定に合わせて vp 標準と明記し、「工場自身の開発」と「検査対象のコマンド選択」をそれぞれ記す。
2. Bun 1.5 を先取りした採用条件は canary 実測として区別し、AoT は固定機能の配布候補に限定する。
3. Vitest 5.x の範囲指定だけでは足りない。実際に解決される版とパス、3コマンドの疎通、弱いテストで CI が落ちることを確認する。
4. コメント除去は既定で候補提示とし、予約された生成物のみ自動修正する。以上は提案であり、既存文書は編集していない。

## 付録　実際の小型フィクスチャ

各節は独立して実行した。型検査では正常な main.ts に負例を追記した。テストはそれぞれ type: module の個別パッケージで、依存は親から解決する。

### bench/engine.ts

```ts
import { LocalMachine, Machine } from "@typeonce/effect-machine"
import { Effect, Schema } from "effect"
import { Database } from "bun:sqlite"
const root = Machine.state({ fields: { count: Schema.Number } })
const events = Machine.events({ Increment: { by: Schema.Number } })
const counter = Machine.make({root,events}).handle({
 root: () => ({ count: 0 }),
 on: { Increment: { update: { root: ({ root, event }) => ({ count: root.count + event.by }) } } }
})
const program = Effect.scoped(Effect.gen(function*(){
 const ref = yield* LocalMachine.start(counter)
 yield* ref.send(events.Increment({by:1}))
 const db = new Database(":memory:")
 const row = db.query<{n:number}, []>("SELECT 42 AS n").get()
 db.close()
 return row?.n
}))
console.log(await Effect.runPromise(program))
```

### bench/stdio.ts

```ts
for await (const line of console) {
 if(!line.trim()) continue
 const request = JSON.parse(line)
 console.log(JSON.stringify({jsonrpc:"2.0",id:request.id,result:{ok:true}}))
}
```

### bench/loader.ts

```ts
const p = process.argv[2]!
const m = await import(p)
console.log(m.default(4))
export {}
```

### typed/tsconfig.json

```json
{
  "compilerOptions": {
    "strict": true,
    "module": "Preserve",
    "target": "ESNext",
    "moduleResolution": "Bundler",
    "types": ["bun"],
    "noEmit": true,
    "skipLibCheck": false,
    "noUncheckedIndexedAccess": true
  },
  "include": ["main.ts"]
}
```

### typed/main.ts 正常例

```ts
import { LocalMachine, Machine } from "@typeonce/effect-machine";
import { Effect, Schema } from "effect";
import { Database } from "bun:sqlite";
const root = Machine.state({ fields: { count: Schema.Number } });
const events = Machine.events({ Increment: { by: Schema.Number } });
const counter = Machine.make({ root, events }).handle({
  root: () => ({ count: 0 }),
  on: { Increment: { update: { root: ({ root, event }) => ({ count: root.count + event.by }) } } },
});
const program = Effect.scoped(
  Effect.gen(function* () {
    const ref = yield* LocalMachine.start(counter);
    yield* ref.send(events.Increment({ by: 1 }));
    const db = new Database(":memory:");
    const row = db.query<{ n: number }, []>("SELECT 42 AS n").get();
    db.close();
    return row?.n;
  }),
);
console.log(await Effect.runPromise(program));
import { Brand, Context, Layer } from "effect";
type RunId = string & Brand.Brand<"RunId">;
type JobId = string & Brand.Brand<"JobId">;
const runId = Brand.nominal<RunId>();
export const jobId = Brand.nominal<JobId>();
class Store extends Context.Service<
  Store,
  { readonly read: (id: RunId) => Effect.Effect<number, "missing"> }
>()("Store") {}
const layer = Layer.succeed(Store)({
  read: (id) => (id ? Effect.succeed(42) : Effect.fail("missing" as const)),
});
const flow = Effect.gen(function* () {
  const store = yield* Store;
  return yield* store.read(runId("run"));
});
export const provided: Effect.Effect<number, "missing", never> = flow.pipe(Effect.provide(layer));
export function io() {
  const proc = Bun.spawn(["echo", "ok"], { stdout: "pipe" });
  const stream: ReadableStream<Uint8Array> = proc.stdout;
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  return { stream, server };
}
```

### typed/main.ts への追記分

```ts
export const wrongRun: RunId = jobId("job");
export const missingLayer: Effect.Effect<number, "missing", never> = flow;
export const wrongE: Effect.Effect<number, never> = provided;
export const badEvent = events.Increment({ by: "1" });
export const wrongSchema: number = Schema.decodeUnknownSync(Schema.String)("ok");
export const wrongSql: string = new Database(":memory:")
  .query<{ n: number }, []>("select 42 as n")
  .get()!.n;
export const badSpawn = Bun.spawn(["echo"], { stdout: "wrong" });
export const badServer = Bun.serve({ port: 0, fetch: () => 42 });
export const wrongStream: string = io().stream;
```

### core/src/step.ts

```ts
export function step(n:number){ return n+1 }
```

### core/step.oracle.test.ts

```ts
import { oracleProperty, differs, pass } from "@tanstack/oracles"
import { step } from "./src/step"
oracleProperty({
 id:"successor",
 law:{statement:"step returns the successor",authority:"probe",limits:"0 and 1"},
 owns:["src/step.ts"],
 histories:[0,1],
 model:n=> n===0?1:2,
 driver:(n,observe)=>observe("value",step(n)),
 check:(_,trace,expected)=>differs("value","successor",trace[0]?.value,expected) ?? pass
})
```

### io/src/read.ts

```ts
import {Database} from "bun:sqlite"
export function read(){
 const db = new Database(":memory:")
 const n = db.query<{ n:number },[]>("select 41 as n").get()!.n
 db.close()
 return n+1
}
```

### io/read.test.ts

```ts
import { test,expect } from "bun:test"
import { read } from "./src/read"
test("sqlite",async()=>{
 expect(read()).toBe(42)
 const proc = Bun.spawn(["/bin/echo","ok"],{stdout:"pipe"})
 expect(await new Response(proc.stdout).text()).toBe("ok\n")
 expect(await proc.exited).toBe(0)
})
```

### hygiene/sample.ts

```ts
/*! @license MIT */
// SPDX-License-Identifier: MIT
// @ts-expect-error expected for regression
export const x: string = 1;
// oxlint-disable-next-line no-debugger
debugger;
// データを保持
export const url = "🚀 // old()";
export const pure = /* @__PURE__ */ old(1);
// old(1);
// old(1); this is an example
/** @example old(1); */
export function local(old: (n: number) => number) { return old(2); }
```

### hygiene/vite.config.ts

```ts
export default {lint:{jsPlugins:["./rules.mjs"],rules:{"probe/no-old":"error"}}}
```

### hygiene/rules.mjs

```js
export default {meta:{name:"probe"},rules:{"no-old":{meta:{type:"problem",fixable:"code",schema:[]},create(ctx){return {CallExpression(n){
 if(n.callee.name!=="old")return;
 let scope=ctx.sourceCode.getScope(n)
 while(scope){if(scope.set.has("old"))return;scope=scope.upper}
 ctx.report({node:n,message:"old call",fix(f){return f.replaceText(n.callee,"modern")}})
}}}}}}
```

### hygiene/strip.mjs

```js
import {parseSync} from 'oxc-parser'
import MagicString from 'magic-string'
import {readFileSync,writeFileSync} from 'node:fs'
function clean(s){
 const file=parseSync("sample.ts",s)
 if(file.errors.length)throw Error("invalid")
 const edits = new MagicString(s)
 const candidates=file.comments.filter(c=>c.type==="Line" && !s.slice(s.lastIndexOf("\n",c.start-1)+1,c.start).trim() && /^\/\/ old\(1\);$/.test(s.slice(c.start,c.end)))
 for(const c of candidates) edits.remove(c.start,c.end)
 console.log(file.comments.length,candidates.length)
 return edits.toString()
}
const source=readFileSync("sample.ts","utf8")
const fixed=clean(source)
if(fixed!==source.replace("// old(1);\n","\n")||clean(fixed)!==fixed)throw Error("Unexpected change")
writeFileSync("clean.ts",fixed)
```
