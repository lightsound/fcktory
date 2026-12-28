# fcktory — エージェント向け運用ルール

Node 26 + Effect v4 の自作ソフトウェア工場。設計の正本は `docs/`（`architecture-blueprint.md`・`technical-decisions.md`）。依存の一覧は `package.json`。

## 今の姿

AI に実装させ、機械の検査・別の AI の審査・人の承認を通った木だけを出荷する工場。工程は TypeScript で書き、実行の前に純データのグラフ（GraphIR）に直して検査する。状態の正本は SQLite の追記型イベントログだけで、落ちた後はログを畳み込み直して続きから進む。AI は隔離した箱の中で動き、秘密と出荷の権限を持たない。

### コマンド

| コマンド                             | すること                                                                                                                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fcktory do …`                       | 文章で仕事を頼む入口。`plan` → `start` →（`answer`・`resume`・`cancel`）→ `finish`。ほかに `status`・`show`・`settings`・`agents`・`flow`・`checks`・`cloud`（`docs/design/do-command.md`、`docs/skills/fcktory-do/SKILL.md`） |
| `fcktory run`                        | spec を渡して工程を動かす。`do` もこれを使う                                                                                                                                                                                   |
| `fcktory gate list / show / answer`  | 人の承認待ちを見て、答える                                                                                                                                                                                                     |
| `fcktory capture`・`fcktory replay`  | 終わった Run を回帰ケースにする・別の配役で比べる                                                                                                                                                                              |
| `fcktory plan`・`doctor`・`simulate` | AI を動かさずに、グラフを出す・検査する・台本で流す                                                                                                                                                                            |
| `fcktory ui`                         | Run を見る画面を開く（閲覧専用。`docs/design/m5-viewer.md`）                                                                                                                                                                   |

### ディレクトリ

下の層は上の層を import しない。

- **検査で守っている所**（ゲート 5、`.fallowrc.jsonc` の `boundaries`）：「機能」と「入口」は、下の表の順にしか import できない（`cli` → `do` → `run` → `spec` → それより下。`replay` → `capture` → それより下）。それより下の層は、この 2 つの層を import できない。`src` に新しいフォルダを作ったら、`boundaries` に層を書く（書かないと検査が落ちる）。
- **まだ守れていない所**：「型」から「部品」までのフォルダ同士は、今も互いに頼り合っている（`engine` と `store`、`tools` と `sandbox` など）。表の順は目標の向き。

| 層       | 場所                                                                                                                | 中身                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 型       | `src/schema`・`src/ir`                                                                                              | イベントの型、工程の DSL と GraphIR、`doctor`                                                                       |
| 状態     | `src/reducer`・`src/store`                                                                                          | イベントの畳み込み（`reduceRun`）、SQLite のログ・lease・証跡の再利用                                               |
| エンジン | `src/engine`・`src/sim`                                                                                             | `decide`（次の一手を返す純関数）と `drive`（実行して追記する）、台本での模擬                                        |
| 部品     | `src/sandbox`・`src/tools`・`src/tree`・`src/mcp`・`src/quota`・`src/gate`・`src/ship`・`src/surface`・`src/stream` | AI の箱と 3 社のアダプタ、検査の実行、git の木、AI からの提出、利用枠、承認の危険度、出荷、人に見せる文、SSE の配信 |
| 機能     | `src/spec`・`src/run`・`src/do`・`src/replay`・`src/capture`                                                        | spec の部品と検証、本物の Run の組み立て、文章で頼む仕事、比較、回帰ケース                                          |
| 入口     | `src/cli`・`bin/`                                                                                                   | コマンドの定義                                                                                                      |

ほかに `packages/ui/`（見る画面。画面の依存はここに閉じる）、`models/`（TLA の模型）、`scripts/`（品質ゲート、借りた機械、VM の準備）、`docs/design/`（単位ごとの設計）、`docs/review/`（監査の手引きと台帳）、`docs/research/`（調査の原本）。

### 用語

| 言葉                               | 意味                                                                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Run                                | 工程を 1 回動かしたもの。イベントログの単位                                                                                 |
| GraphIR・ノード・ポート            | 工程を直した純データのグラフ。ノードは `ai`・`tool`・`gate`・`ship` の 4 種類で、結果は名前の付いた出口（ポート）で次へ進む |
| Plan                               | GraphIR に索引と方針を足した、`decide` が読むもの（`src/engine/plan.ts`）                                                   |
| Trail                              | 畳み込みのうち、エンジンだけが使う分（通った辺、起動の回数など。`src/engine/trail.ts`）                                     |
| Cast・配役                         | 役（`@impl` など）に、どの会社のどの AI を当てるか                                                                          |
| Box・箱                            | AI やコマンドを閉じ込める隔離。Linux は bwrap＋systemd、Mac は Seatbelt                                                     |
| 封印（seal）・`T_sealed`           | AI の提出を受けて確定した木。秘密の検査はここで行う。`T_snap` は検査に使った、作業中の木の写し                              |
| 証跡（Attestation）・`proof_cache` | 「この木はこの検査に通った」「人がこの木を承認した」の記録。出荷の条件。同じ木・同じ検査の結果は使い回す                    |
| Gate                               | 人に聞く所。開いている間、プロセスも枠も持たない                                                                            |
| council・合議                      | 複数の AI に並べて審査させ、食い違いを消さずに出す仕組み                                                                    |
| shadow                             | 本編の結果に影響しない、並走の観測                                                                                          |
| 安全の中核                         | ミューテーションが必須のファイル（下の「安全の中核」、`mutation-core.json`）                                                |
| 台帳                               | 監査の指摘と、その扱いの記録（`docs/review/ledgers/`）                                                                      |

## Node

Node を使うコマンドの先頭には毎回これを付ける（`.node-version` と違う Node では `verify` が即終了する）。

```sh
export PATH="$HOME/.vite-plus/js_runtime/node/26.15.1/bin:$PATH"
```

## 進め方（2026-12-20 改訂、持ち主決定・Mythos 5.2 相談）

根拠と数字は `docs/technical-decisions.md` の「開発手順の見直し（2026-12-20）」。

1. **本物を先に 1 回通す**：外のもの（`claude`、bwrap・Seatbelt、git）につなぐ作業は、磨く前に本物で 1 回動かす。
2. **厳しさは 2 段**：
   - **安全の中核**（下の一覧）を変える単位：RED → 実装 → 関係するテスト → 監査 1 回目 → 修正 → `verify diff`（中核だけのミューテーション。借りた機械）1 回 → 全体の検査 1 回 → push。
   - **それ以外**：RED → 実装 → 関係するテストと、あれば適合テスト・e2e →（監査するなら監査と修正）→ 全体の検査 1 回 → push。ミューテーションの定期実行はない（2026-12-25、週 1 回の全体検査は中核だけ）。
3. **単位は半日以内、src の差分 600 行前後まで**。その日のうちに main へ入れる。ブランチの上にブランチを積まない。
4. **監査はミューテーションの前**。2 往復まで・仕分けは今のまま（`docs/review/README.md`）。2 往復目は確認だけなので、「安全」の指摘が残っていなければ push の後でよい。
5. **生き残りの穴埋めは 1 単位 30 分まで**。中核でも 30 分で片付かないものは、理由を付けて台帳に記録する。
6. **全体の検査は main に入れる直前に 1 回だけ、借りた機械で**（2026-12-27、持ち主決定。下の「全体の検査は最後に 1 回」）。親が回す。中核を変えた単位は、子の `diff` の報告（SHA と結果）を確かめる。`cold` は週 1 回とマイルストーンの締め（`nightly` の定期実行は止めた）。
7. **親の監督**：スレッドを起こしたら 5 分後に動いているか（出力が出ているか）を確かめ、以後は 30 分ごとに見る。同時に動かすのは子 2 本＋監査 1 組（最大 3 本）まで。重い処理は親が持つ 1 本の待ち行列で回す。

### M4 以降の配役（2026-12-22、持ち主合意）

- 指揮と実装は Claude Opus 5.6（low。2026-12-26 に 持ち主が改めて指示）。親は仕様分解・検収・統合・push を担い、`src/**` の実装は子に任せる。枠切れや制限に当たったら止めて 持ち主に報告する。
- 審査（中核の監査も）は `gpt-6.2-sol` と `gemini-4-neon`（どちらも medium）の 2 本並列（2026-12-26、持ち主指示。それまでは 3 本並列）。各監査に `/tmp` 以外の専用 `TMPDIR` を渡し、親が指摘を 1 回の修正指示にまとめる。2 往復目は Blocking を出したモデルだけ。
- **途中で枠が切れたとき**（2026-12-22、持ち主指示）：黙って別モデルに替えない。
  - 監査役には、項目ごとの結果を専用 `TMPDIR` の `progress.md` に追記させる。親は、判定が届かないまま止まった監査を「中断」と扱い、APPROVED に数えない。
  - 親は、中断したモデル・理由・終わった項目・再開できる時刻を台帳に書き、持ち主に伝える。
  - 実装と別ベンダーの監査が 1 本でも完了していれば、残りの判定で先へ進み、中断した分は枠の回復後に確認する。1 本もなければ、残った項目を別ベンダーのモデルに引き継ぎ、交代したことを台帳と報告に書く。引き継ぎ先もなければ main に入れずに待つ。
  - 実装役が切れたときは、作業木をそのまま残して報告する。別モデルへの交代は 持ち主に確認してから。
- 中核の `verify diff` は監査の修正後、commit 済みの SHA を別 worktree で軽量枠（`claude-sonnet-5-6` か `gemini-helium`、low。GPT は使わない：持ち主指示 2026-12-22）が回す。同時に 1 本だけ。
- `devin` は fcktory 自体の実装・監査に使わない。アダプタの開発と疎通確認で動かすのは可。

### 安全の中核（ミューテーションが必須の範囲）

出荷・承認・証跡の判定、利用枠の浪費、イベントログの破損、隔離の突破に直結するコード。一覧の正本は `mutation-core.json`（`verify.ts` が読む。入るまでは下の一覧）。

- `src/engine/decide.ts`・`attest.ts`・`plan.ts`・`start.ts`
- `src/reducer/**`・`src/store/**`・`src/mcp/**`・`src/quota/**`
- `src/ir/check-specs.ts`・`src/tools/check-outcome.ts`（検査の終了コードから port を決める純関数）・`src/tools/fingerprint.ts`（ToolRunner の指紋を測った事実から求める純関数。証跡の再利用の鍵）
- `src/sandbox/` のうち方針の純関数：`connect-policy.ts`・`spec.ts`・`paths.ts`・`linux/bwrap-args.ts`・`linux/systemd-args.ts`・`linux/seccomp.ts`・`mac/sbpl.ts`・`claude/args.ts`・`claude/seal.ts`・`claude/secret-scan.ts`
- `src/tools/live-box.ts`（AI のコマンドの箱と、その片付け役。片付け役は、箱の外で働けば利用者の全プロセスを殺しうる。単体試験では kill を必ず差し替える）
- `src/sandbox/ai/gitleaks.ts`（封印する木の秘密を探す 2 つ目の検査。取り寄せる版の指紋と、gitleaks の終わり方の判定）

隔離の残り（プロセスの起動、回収、ドライバの殻）は、実 OS での適合テストが主な検査。

## 品質ゲート（`scripts/verify.ts`）

| コマンド                                        | 中身                                                                                                                                                                                                      | 使ってよい人                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `node scripts/verify.ts fast`                   | ゲート 1〜5・7（ミューテーションなし。約 9,300 件、空いた Mac で約 5 分、混むと 20 分）                                                                                                                   | 機械を借りられないときの全体の検査               |
| `node scripts/verify.ts diff [--base <ref>]`    | fast ＋ 変更されたファイルのうち安全の中核だけの差分ミューテーション（中核の変更がなければゲート 6 は理由付きで PASS）                                                                                    | 子スレッド。中核を変えた単位で、監査の後に 1 回  |
| `node scripts/verify.ts nightly [--base <ref>]` | fast ＋ base 以降に変わった実行時のソース全部の差分ミューテーション。生き残りは `.mutator/nightly-<日付>.txt` に記録するだけで、終了コードは 0                                                            | 必要なときだけ（定期実行は 2026-12-25 に止めた） |
| `node scripts/verify.ts`（既定）                | fast ＋ 未 push 分すべての差分ミューテーション（中核に限らず、生き残りで落ちる）                                                                                                                          | 親スレッドだけ（必要なとき）                     |
| `node scripts/verify.ts cold`                   | 安全の中核の全ミューテーション（共有キャッシュなし）。借りた機械では 4 つに分けて同時に進め、前回の記録があれば、変更が届く分だけやり直す。マイルストーンの締めは `mutate.sh cold --fresh` で全部やり直す | 週 1 回の定期実行と、マイルストーンの締め        |

- 中核の一覧は `mutation-core.json` の `core`（glob）。`diff` はこれと「base 以降に変わった実行時のソース」の重なりだけを `--include` で回す。
- `nightly` の `--base` を省くと、前回の `nightly` が終わった位置（ローカルの ref `refs/fcktory/nightly`、worktree 共通・push されない）から回す。初回は `--base <ref>` が必要。件数は Killed と Timeout を分けて最後に表示する（Timeout は混雑で増える）。
- 人が読むだけの説明文（`withDescription("…")` と、`makeFilter` の `{ expected: "…" }`）の変異は、どのモードでも作らない（`mutator.config.json` の `scripts/mutator-wording.ts`）。名前・パス・判定の値と、実行時に組み立てる文は今までどおり。
- `diff`・`nightly`・`cold` と既定は、対象が大きいとソースを組に分けて mutator を順に回し、結果を 1 つに合わせる（`scripts/verify-groups.ts`）。mutator は 1 回分の記録を 1 つの文字列で書くので、512 MB を超えると最後に落ちるため。結果の出ない組が 1 つでもあれば FAIL になり、終わった組の結果は表示・記録に残る。小さい差分で組分けを試すときは `VERIFY_MUTATION_GROUP_BYTES=<ソースのバイト数>` を付ける。
- 重い処理（`diff`・mutator）の前に `uptime` を見て、1 分平均の負荷が 12 を超えていたら下がるまで待つ。重い処理を 2 つ同時に走らせない。

### 全体の検査は最後に 1 回（2026-12-27、持ち主決定）

- **作業中と監査の直しの後**：変えたファイルに関係するテストと、型・整形だけ。実装役も同じで、報告の前に全体は回さない。

  ```sh
  node_modules/.bin/vp check
  node_modules/.bin/vitest list --changed origin/main --filesOnly   # 何本になるかを先に見る
  TMPDIR=$HOME/.cache/t59 node_modules/.bin/vitest run --changed origin/main
  ```

  - `--changed` は import をたどって選ぶ。多すぎるとき（`src/cli/**` を変えると 100 本を超えることがある）は、変えた所の試験ファイルを名前で指定する。
  - import でたどれないもの（別プロセスで動かすプログラム、文字として読むファイル）の試験は選ばれない。変えたら名前で足す。
  - `TMPDIR` は短い道にする。長いと Unix ソケットの上限で落ちる。

- **全体**：監査と直しが全部終わり、最新の main に載せ直した最後の版（commit 済み）で、親が 1 回だけ。次の 2 つを同時に進めてよい。
  1. **借りた機械で全部**（準備を入れて約 5 分）。`diff` は `fast` の全部を含み、中核の変更が無ければミューテーションは飛ばす。中核を変えた単位では、必須の `diff` がそのままこの 1 回になる。

     ```sh
     export FCK_RENTED_PROJECT=<Google Cloud のプロジェクト>
     scripts/rented/mutate.sh up
     scripts/rented/mutate.sh diff origin/main
     scripts/rented/mutate.sh status        # 終わるまで
     scripts/rented/mutate.sh get <フォルダ>
     scripts/rented/mutate.sh down
     ```

  2. **Mac では、Mac でしか確かめられない試験だけ**（借りた機械では飛ばされるか、別の道を通るもの）。隔離に触れたら `FCK_SANDBOX_IT=mac` の適合テストも。

     ```sh
     TMPDIR=$HOME/.cache/t59 node_modules/.bin/vitest run --maxWorkers=4 \
       $(grep -rlE 'darwin|onPrepared' test --include='*.test.ts' | grep -v '\.it\.test\.ts')
     ```
  - 落ちたら、落ちた試験だけを動かして原因を見る。混雑のせいと決めつけない。コードを直したら、最後の版でもう 1 回。
  - 通った後に足したのが文書だけなら、`vp check` でよい。検査の間に main が進んだら、載せ直してもう 1 回（進んだのが文書だけなら要らない）。
  - 文書だけの単位は、全体を回さず `vp check` でよい。
  - 機械を借りられないとき（割り当て切れ、ほかが使用中で急ぐとき）は、Mac で `node scripts/verify.ts fast`。出力は全部ファイルに残す。

- **どちらも同時に 1 本**。借りる機械の名前は 1 つなので、使う前と `down` の後に、並行している指揮のスレッドに一言送る。Mac では、ほかに試験が動いていないかを見てから始める。検査中の作業木は変えない。
- **監査役は全体を回さない**。必要なら関係する試験だけをファイル指定で動かす。監査の指示文にもそう書く。

### ミューテーションを回す場所（2026-12-25、持ち主決定）

**ミューテーションは Mac で直に回さない。借りた使い捨ての機械で回す。** `diff`・`nightly`・`cold`・既定の `verify`・素の `mutator` のすべて。作業中の試験は Mac でよい。全体の検査も借りた機械で回す（上の「全体の検査は最後に 1 回」）。

- 理由：変異は、わざと壊した fcktory を隔離の外で動かす。2026-12-25、`src/sandbox/mac/own-dirs.ts` のフォルダ名を空にする変異が、ホーム直下の普通のファイルを全部消すと分かった（借りた機械で起き、Mac では手前で止めた。`docs/review/ledgers/2026-12-24-tidy-survey.md`）。次に何が壊れるかは予測できない。
- Mac では `verify` も `mutator` も始まる前に断る（`scripts/mutation-place.ts`）。
- 回し方：`scripts/rented/mutate.sh`（`up` → `diff <base>`・`nightly [base]`・`cold [--fresh]` のどれか → `status` → `get <フォルダ>` → `down`）。鍵やログインは置かない。終わったら必ず `down` で消す（機械の名前は 1 つなので、ほかの検査が動いている間は断る。消し忘れても 12 時間で自動で消える）。機械を借りるのは費用がかかるので、1 回 20 ドルを超えそうなら先に 持ち主に聞く。
- **週 1 回**（2026-12-25、持ち主決定）：`scripts/rented/mutate.sh weekly <フォルダ>` が、機械を借り、中核の全体を回し、結果を取り、機械を消すまでを続けて行う。前回の記録から変更が届く分だけやり直し、前回は無かった生き残りを最後に並べる。約 20〜30 分。
- **例外はない**（2026-12-25、持ち主決定「今後 Mac 本体では一切動かさず」「全部 Linux で回す」）。Mac のドライバの配線を見る試験も、借りた機械で一緒に回る。そこには `sandbox-exec` の身代わり（`scripts/rented/sandbox-exec`。命令をそのまま動かすだけで、**隔離はしない**）を置き、`FCK_SEATBELT_STAND_IN=1` で知らせる（`test/support/seatbelt.ts`）。身代わりは使い捨ての機械にだけ置く。
- **変異では確かめられないもの**：本物の Seatbelt の隔離と、Mac のファイル名の扱い（`homeLockFile` の試験 1 件は Mac でだけ動く）。隔離に触れる変更は、Mac で `FCK_SANDBOX_IT=mac` の適合テスト（`test/sandbox/mac.it.test.ts`）を動かして確かめる。
- Mac での断りは、このリポジトリの設定（`mutator.config.json`）を読んだときに効く。`mutator` に `--config-file` や `--root` で別の設定を渡すと効かないので、Mac では渡さない。

### ミューテーションの回し方（2026-12-20）

- **中核の `diff` は 1 回の引き渡しにつき 1 回**。生き残りを直した後の確認は、直しを commit し、`diff` の agent レポートにある `key` を使って、同じ機械で `scripts/rented/mutate.sh only <key> <key>` で回す。
- **`diff` は commit 済みの SHA を借りた機械で回す**（`mutate.sh` は作業木の `HEAD` を送る）。その間、元の worktree で次の作業（RED を書くなど）を続けられる。

  ```sh
  export FCK_RENTED_PROJECT=<Google Cloud のプロジェクト>
  scripts/rented/mutate.sh up
  scripts/rented/mutate.sh diff <ref>
  scripts/rented/mutate.sh status        # 終わるまで
  scripts/rented/mutate.sh get <フォルダ>
  scripts/rented/mutate.sh down
  ```

  1 台で同時に回すのは 1 つだけ（`mutate.sh` が断る）。

## バグの直し方

- **RED 先行**：変更前のコードで落ちるテストを書き、落ちた出力を記録してから本番コードを直す。
- テストが落ちたら、まず出力の `Rerun:` または `Replay:` の行を**そのまま**実行して再現を確かめる。
- 期待値を書き換えてテストを通すのは禁止。仕様や law の根拠を示せる場合だけ例外。
- 監査の指摘は `docs/review/oracles-evaluate-review.md` の台帳で処理する（`docs/review/README.md`）。監査は 1 単位につき 2 往復まで。指摘は「原稿で再現」「手組みの IR のみ」「安全」に仕分けて扱う（同 README の「指摘の仕分け」）。

## 並列作業中に触らないファイル

割り当てられていない限り、次は変更しない。

- `package.json`・`pnpm-lock.yaml`・`tsconfig.json`・`vite.config.ts`
- `scripts/verify.ts`・`.fallowrc.jsonc`
- `src/schema/**`・`src/reducer/**`・`src/ir/types.ts`

## Git

commit と push は、指示がない限りしない。

### コミットの件名

- 形は `種類(範囲): 件名 (#番号)`。種類は `feat`・`fix`・`test`・`docs`・`refactor`・`perf`・`ci`・`chore`。
- 件名は動詞で始め、何をどう変えたかを書く。72 文字まで。一覧で読んで中身が分かること。
- 経緯・理由・試したことは本文に書く。

| 避ける                                                                                          | こう書く                                                            |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `fix(do): a cancelled plan is over when that is known, and one that ended is left to end (#55)` | `fix(do): stop waiting on a plan once its cancel is recorded (#55)` |
| `docs(review): a cancel of Claude at work, and of what does not stop, for real (#55)`           | `docs(review): record live cancel tests with Claude (#55)`          |
