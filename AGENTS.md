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

`.node-version` と同じ Node（26.15.1）を使う。違う Node では `verify` が即終了する。Node を使うコマンドの先頭には、毎回これを付ける。

```sh
export PATH="$HOME/.vite-plus/js_runtime/node/26.15.1/bin:$PATH"
```

## 進め方

ここには今の決まりだけを書く。理由と経緯は `docs/technical-decisions.md`（「開発手順の見直し」「全体の検査は main に入れる直前に 1 回だけ」「中核の外は、PR の CI を全体の検査と数える」「ミューテーションは借りた機械で回す」「開発の配役」）。検査の手順とコマンドは `docs/verify.md`。

### 変更の種類ごとの手順

| 変更の種類     | 作業中                                                           | 監査                                   | main に入れる直前（親が 1 回）                                                       |
| -------------- | ---------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------ |
| 文書だけ       | `vp check`                                                       | なし                                   | `vp check`                                                                           |
| 安全の中核の外 | RED → 実装 → 関係するテスト（あれば適合テスト・e2e）と、型・整形 | 任意。するなら監査と修正（2 往復まで） | PR の CI（`verify fast`）が最後の版で通ること。機械は借りない                        |
| 安全の中核     | 同じ                                                             | 必須。1 回目 → 修正（2 往復まで）      | 監査の修正の後に `verify diff`（中核だけのミューテーション込み）。全体の検査を兼ねる |
| 監査だけ必須   | 同じ。実 OS の適合テストも                                       | 必須。1 回目 → 修正（2 往復まで）      | PR の CI（`verify fast`）が最後の版で通ること。機械は借りない                        |

- **本物を先に 1 回通す**：外のもの（`claude`、bwrap・Seatbelt、git）につなぐ作業は、磨く前に本物で 1 回動かす。
- **単位は半日以内、src の差分 600 行前後まで**。その日のうちに main へ入れる。ブランチの上にブランチを積まない。
- **監査はミューテーションの前**。仕分けは `docs/review/README.md`。2 往復目は確認だけなので、「安全」の指摘が残っていなければ push の後でよい。
- **生き残りの穴埋めは 1 単位 30 分まで**。中核でも 30 分で片付かないものは、理由を付けて台帳に記録する。
- **全体の検査は 1 回だけ**。中核の外は PR の CI がそれに当たり、中核は親が借りた機械で回す。実装役は、報告の前に全体を回さない。監査役も回さない（必要なら関係する試験だけをファイル指定で動かす。監査の指示文にもそう書く）。中核を変えた単位は、子の `diff` の報告（SHA と結果）を親が確かめる。
- **親の監督**：スレッドを起こしたら 5 分後に動いているか（出力が出ているか）を確かめ、以後は 30 分ごとに見る。同時に動かすのは子 2 本＋監査 1 組（最大 3 本）まで。重い処理は親が持つ 1 本の待ち行列で回す。

### 配役

- **指揮と実装**：Claude Opus 5.6（low）。親は仕様分解・検収・統合・push を担い、`src/**` の実装は子に任せる。枠切れや制限に当たったら止めて持ち主に報告する。
- **審査**（中核の監査も）：`gpt-6.2-sol` と `gemini-4-neon`（どちらも medium）の 2 本並列。各監査に `/tmp` 以外の専用 `TMPDIR` を渡し、親が指摘を 1 回の修正指示にまとめる。2 往復目は Blocking を出したモデルだけ。
- **中核の `verify diff`**：監査の修正後、commit 済みの SHA を別 worktree で軽量枠（`claude-sonnet-5-6` か `gemini-helium`、low。GPT は使わない）が回す。同時に 1 本だけ。
- `devin` は fcktory 自体の実装・監査に使わない。アダプタの開発と疎通確認で動かすのは可。

**途中で枠が切れたとき**：黙って別モデルに替えない。

- 監査役には、項目ごとの結果を専用 `TMPDIR` の `progress.md` に追記させる。親は、判定が届かないまま止まった監査を「中断」と扱い、APPROVED に数えない。
- 親は、中断したモデル・理由・終わった項目・再開できる時刻を台帳に書き、持ち主に伝える。
- 実装と別ベンダーの監査が 1 本でも完了していれば、残りの判定で先へ進み、中断した分は枠の回復後に確認する。1 本もなければ、残った項目を別ベンダーのモデルに引き継ぎ、交代したことを台帳と報告に書く。引き継ぎ先もなければ main に入れずに待つ。
- 実装役が切れたときは、作業木をそのまま残して報告する。別モデルへの交代は持ち主に確認してから。

### 安全の中核

出荷・承認・証跡の判定、利用枠の浪費、イベントログの破損、隔離の突破に直結するコード。ここを変える単位は、監査とミューテーションが必須。一覧の正本は `mutation-core.json` の `core`（glob。`verify diff` はこれと「base 以降に変わった実行時のソース」の重なりだけを回す）。大きく分けると次のとおり。

- エンジンの判定（`src/engine/decide.ts`・`attest.ts`・`plan.ts`・`start.ts` ほか）と、`src/reducer/**`・`src/store/**`・`src/mcp/**`・`src/quota/**`・`src/tree/**`
- 検査と証跡の純関数（`src/ir/check-specs.ts`、`src/tools/check-outcome.ts`、`src/tools/fingerprint.ts` ほか）と、依存の扱い（`src/tools/deps/` の一部）
- 隔離の方針の純関数（`src/sandbox/` の `connect-policy.ts`・`spec.ts`・`paths.ts`、`linux/`・`mac/` の引数と規則、各社のアダプタの方針）と、封印する木の秘密の検査（`claude/secret-scan.ts`・`ai/gitleaks.ts`）
- Gate の危険度（`src/gate/risk.ts`）と出荷（`src/ship/` の一部）
- `src/tools/live-box.ts`（AI のコマンドの箱と、その片付け役）。片付け役は、箱の外で働けば利用者の全プロセスを殺しうる。**単体試験では kill を必ず差し替える**。

隔離の残り（プロセスの起動、回収、ドライバの殻）は、実 OS での適合テストが主な検査。

`mutation-core.json` には、中核のほかに 3 つの欄がある。中核のファイルを名前で挙げているフォルダ（`src/engine`・`src/ir`・`src/sandbox`・`src/tools`・`src/gate`・`src/ship`）では、**どのファイルも 4 つの欄のどれか 1 つに書く**。書いていないファイルがあると `test/scripts/core-list.test.ts` が落ちる。中核のファイルから切り出した新しいファイルは、中核に書く（書かないと `verify diff` が黙って飛ばす）。

- `coreNext`：中核に入れると決めたが、生き残りをまだ測っていないもの。入れるまでは中核の外の手順。
- `auditOnly`（監査だけ必須）：間違えると利用者のファイルやプロセスに届くが、実プロセスを動かすので変異に向かないもの（`mac/group.ts`・`mac/own-dirs.ts`・`linux/driver.ts`・`mac/driver.ts`）。変えるときは監査が必須で、ミューテーションは要らない。
- `outside`：どちらでもないもの。

## 検査

手順とコマンドは `docs/verify.md`。ここには、いつも守ることだけを書く。

- **作業中と、監査の直しの後**は、変えたファイルに関係するテストと、型・整形だけ。

  ```sh
  node_modules/.bin/vp check
  node_modules/.bin/vitest list --changed origin/main --filesOnly   # 何本になるかを先に見る
  TMPDIR=$HOME/.cache/t59 node_modules/.bin/vitest run --changed origin/main
  ```

  import でたどれないもの（別プロセスで動かすプログラム、文字として読むファイル）の試験は選ばれないので、名前で足す。ファイルを移したときは `test/scripts` と `test/hygiene` も動かす。

- **全体の検査**は、監査と直しが全部終わり、最新の main に載せ直した最後の版（commit 済み）で 1 回だけ。
  - **安全の中核の外**：PR を出し、GitHub Actions の `fast` が最後の版で通ること。機械は借りない。main へ直接 push しない（検査が、入った後になる）。
  - **安全の中核**：借りた機械で `scripts/rented/mutate.sh diff origin/main`（`fast` の全部と、中核のミューテーション）。
  - どちらも、Mac でしか確かめられない試験は Mac で動かす。隔離に触れたら `FCK_SANDBOX_IT=mac` の適合テストも。
- 落ちたら、落ちた試験だけを動かして原因を見る。混雑のせいと決めつけない。コードを直したら、最後の版でもう 1 回。通った後に足したのが文書だけなら `vp check` でよい。
- **ミューテーションは Mac で直に回さない。例外はない。** 借りた使い捨ての機械（`scripts/rented/mutate.sh`）で回す。Mac では `mutator` に `--config-file` や `--root` で別の設定を渡さない（断りが効かなくなる）。
- **借りる機械は 1 台、同時に回すのは 1 つ**。使う前と `down` の後に、並行している指揮のスレッドに一言送る。終わったら必ず `down` で消す。1 回 20 ドルを超えそうなら先に持ち主に聞く。Mac でも、試験は同時に 1 本。検査中の作業木は変えない。
- **中核の `diff` は 1 回の引き渡しにつき 1 回**。生き残りを直した後は、同じ機械で `mutate.sh only <key> <key>` で確かめる。
- 中核の全体（`cold`）は、週 1 回（`mutate.sh weekly <フォルダ>`）とマイルストーンの締め。
- 機械を借りられないとき（割り当て切れ、ほかが使用中で急ぐとき）は、Mac で `node scripts/verify.ts fast`。出力は全部ファイルに残す。
- PR と main への push では、GitHub Actions も `verify fast` を回す（`.github/workflows/check.yml`。ミューテーションはしない）。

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
