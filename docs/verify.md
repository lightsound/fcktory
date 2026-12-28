# 検査の動かし方

fcktory 自身を検査する手順。いつ何を動かすかの決まりは [`AGENTS.md`](../AGENTS.md) の「進め方」と「検査」、理由と経緯は [`technical-decisions.md`](./technical-decisions.md)。

## 作業中と、監査の直しの後

変えたファイルに関係するテストと、型・整形だけ。

```sh
node_modules/.bin/vp check
node_modules/.bin/vitest list --changed origin/main --filesOnly   # 何本になるかを先に見る
TMPDIR=$HOME/.cache/t59 node_modules/.bin/vitest run --changed origin/main
```

- `--changed` は import をたどって選ぶ。多すぎるとき（`src/cli/**` を変えると 100 本を超えることがある）は、変えた所の試験ファイルを名前で指定する。
- import でたどれないもの（別プロセスで動かすプログラム、文字として読むファイル）の試験は選ばれない。変えたら名前で足す。ファイルを移したときは `test/scripts` と `test/hygiene` も動かす。
- `TMPDIR` は短い道にする。長いと Unix ソケットの上限で落ちる。

## 全体の検査（main に入れる直前に 1 回）

監査と直しが全部終わり、最新の main に載せ直した最後の版（commit 済み）で回す。次の 2 つは同時に進めてよい。

1. **借りた機械で全部**（準備を入れて約 5 分）。`diff` は `fast` の全部を含み、中核の変更が無ければミューテーションは飛ばす。

   ```sh
   export FCK_RENTED_PROJECT=<Google Cloud のプロジェクト>
   scripts/rented/mutate.sh up
   scripts/rented/mutate.sh diff origin/main
   scripts/rented/mutate.sh status        # 終わるまで
   scripts/rented/mutate.sh get <フォルダ>
   scripts/rented/mutate.sh down
   ```

   `diff` は、始める前に模型（`models/`、tla-ts のモデル検査）のうち変更が届くものも流す。結果は `verify` とは別なので、`status` と `get` で `models.log` が `exit 0` かも確かめる。変更が届かなければ「none checked」で `exit 0` になる（下の「模型の検査」）。

2. **Mac では、Mac でしか確かめられない試験だけ**（借りた機械では飛ばされるか、別の道を通るもの）。隔離に触れたら `FCK_SANDBOX_IT=mac` の適合テスト（`test/sandbox/mac.it.test.ts`）も。

   ```sh
   TMPDIR=$HOME/.cache/t59 node_modules/.bin/vitest run --maxWorkers=4 \
     $(grep -rlE 'darwin|onPrepared' test --include='*.test.ts' | grep -v '\.it\.test\.ts')
   ```

- 落ちたら、落ちた試験だけを動かして原因を見る。混雑のせいと決めつけない。コードを直したら、最後の版でもう 1 回。
- 通った後に足したのが文書だけなら、`vp check` でよい。検査の間に main が進んだら、載せ直してもう 1 回（進んだのが文書だけなら要らない）。
- 文書だけの単位は、全体を回さず `vp check` でよい。
- 機械を借りられないとき（割り当て切れ、ほかが使用中で急ぐとき）は、Mac で `node scripts/verify.ts fast`。出力は全部ファイルに残す。
- **どちらも同時に 1 本**。借りる機械の名前は 1 つなので、使う前と `down` の後に、並行している指揮のスレッドに一言送る。Mac では、ほかに試験が動いていないかを見てから始める。検査中の作業木は変えない。
- PR と main への push では、GitHub Actions も `verify fast` を回す（`.github/workflows/check.yml`、約 6 分。ミューテーションはしない）。

## 模型の検査

`models/` の模型は、`scripts/check-models.ts`（`pnpm models`）で確かめる。全規則つきで通ることと、規則を 1 つずつ外した写しで狙った性質の反例が出ることを見る。`verify` のゲートには入っていないが、借りた機械の `diff` と `cold` の前に自動で流れる（`scripts/rented/share.sh`）。

- **`diff`**：base 以降の変更が届く模型だけ（`check-models.ts --changed <base>`）。届くのは、模型のファイル自身か、模型が import をたどって読む実装が変わったとき。手書きの模型（`run-writers`・`m3-gate-ship`）は実装を読まないので、`models/` が変わったときだけ流れる。本物の `decide` を読む模型（`m4-parallel`・`m4-quota`）は、`decide` が読む実装のどれが変わっても流れる。検査器の側（`check-models.ts`・`models-plan.ts`・`pnpm-lock.yaml`・`.node-version`）が変わったら全部。
- **`cold`**（週 1 回の `weekly` も）：全部。`weekly` は、模型が通らなければ最後に失敗で終わる。
- **結果**：`models.log` と `models.done`。`mutate.sh status` が `verify` の結果と並べて見せ、`get` は通っていなければ一言出す。
- **手で回す**：`node scripts/check-models.ts [模型の名前の一部...]`。何が流れるかだけを見るなら `--list` を付ける（`--list --changed origin/main`）。設計を変えるときは、今までどおり手でも回す。
- **時間切れ**：1 回の検査は 300 秒で打ち切る（`CHECK_MODELS_SECONDS`）。打ち切られた検査は「undecided」と表示し、違反とは分けるが、不合格にする。名前に当たる模型が無いときも不合格にする。
- GitHub Actions（`verify fast`）は模型を流さない。

## ミューテーションは借りた機械だけ

**ミューテーションは Mac で直に回さない。例外はない。** `diff`・`nightly`・`cold`・既定の `verify`・素の `mutator` のすべて。Mac では `verify` も `mutator` も始まる前に断る（`scripts/mutation-place.ts`）。この断りは、このリポジトリの設定（`mutator.config.json`）を読んだときに効くので、Mac では `mutator` に `--config-file` や `--root` で別の設定を渡さない。

- **回し方**：`scripts/rented/mutate.sh`（`up` → `diff <base>`・`cold [--fresh]`・`nightly [base]` のどれか → `status` → `get <フォルダ>` → `down`）。作業木の `HEAD`（commit 済みの SHA）を送るので、その間、元の worktree で次の作業を続けられる。
- **機械は 1 台、同時に回すのは 1 つ**（`mutate.sh` が断る）。鍵やログインは置かない。終わったら必ず `down` で消す（消し忘れても 12 時間で自動で消える）。1 回 20 ドルを超えそうなら先に持ち主に聞く。
- **中核の `diff` は 1 回の引き渡しにつき 1 回**。生き残りを直した後の確認は、直しを commit し、`diff` の agent レポートにある `key` を使って、同じ機械で `scripts/rented/mutate.sh only <key> <key>` で回す。
- **週 1 回**：`scripts/rented/mutate.sh weekly <フォルダ>` が、機械を借り、中核の全体を回し、結果を取り、機械を消すまでを続けて行う（約 20〜30 分）。前回の記録から変更が届く分だけやり直し、前回は無かった生き残りを最後に並べる。マイルストーンの締めは `mutate.sh cold --fresh` で全部やり直す。
- **Mac の試験の身代わり**：借りた機械には `sandbox-exec` の身代わり（`scripts/rented/sandbox-exec`。命令をそのまま動かすだけで、**隔離はしない**）を置き、`FCK_SEATBELT_STAND_IN=1` で知らせる（`test/support/seatbelt.ts`）。身代わりは使い捨ての機械にだけ置く。
- **変異では確かめられないもの**：本物の Seatbelt の隔離と、Mac のファイル名の扱い（`homeLockFile` の試験 1 件は Mac でだけ動く）。隔離に触れる変更は、Mac で `FCK_SANDBOX_IT=mac` の適合テストを動かして確かめる。
- 重い処理（`diff`・mutator）の前に `uptime` を見て、1 分平均の負荷が 12 を超えていたら下がるまで待つ。重い処理を 2 つ同時に走らせない。

## `verify` のモード（`scripts/verify.ts`）

| コマンド                                     | 中身                                                                                                                              | 使うとき                                                         |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `node scripts/verify.ts fast`                | ゲート 1〜5・7（ミューテーションなし。約 9,500 件、空いた Mac で約 5 分、混むと 20 分）                                           | CI と、機械を借りられないときの全体の検査                        |
| `node scripts/verify.ts diff [--base <ref>]` | fast ＋ 変更されたファイルのうち安全の中核だけの差分ミューテーション（中核の変更がなければゲート 6 は理由付きで PASS）            | 全体の検査（借りた機械）。中核を変えた単位では、監査の後に 1 回  |
| `node scripts/verify.ts cold`                | 安全の中核の全ミューテーション（共有キャッシュなし）。借りた機械では 4 つに分けて同時に進め、変更が届く分だけやり直す             | 週 1 回の定期実行と、マイルストーンの締め                        |

## ふだん使わないモードと、ミューテーションの細かい動き

- `node scripts/verify.ts nightly [--base <ref>]`：fast ＋ base 以降に変わった実行時のソース全部の差分ミューテーション。生き残りは `.mutator/nightly-<日付>.txt` に記録するだけで、終了コードは 0。定期実行はしていない。`--base` を省くと、前回の `nightly` が終わった位置（ローカルの ref `refs/fcktory/nightly`、worktree 共通・push されない）から回す。初回は `--base <ref>` が必要。件数は Killed と Timeout を分けて最後に表示する（Timeout は混雑で増える）。
- `node scripts/verify.ts`（既定）：fast ＋ 未 push 分すべての差分ミューテーション（中核に限らず、生き残りで落ちる）。親スレッドだけが、必要なときに使う。
- 人が読むだけの説明文（`withDescription("…")` と、`makeFilter` の `{ expected: "…" }`）の変異は、どのモードでも作らない（`mutator.config.json` の `scripts/mutator-wording.ts`）。名前・パス・判定の値と、実行時に組み立てる文は変異する。
- `diff`・`nightly`・`cold` と既定は、対象が大きいとソースを組に分けて mutator を順に回し、結果を 1 つに合わせる（`scripts/verify-groups.ts`）。mutator は 1 回分の記録を 1 つの文字列で書くので、512 MB を超えると最後に落ちるため。結果の出ない組が 1 つでもあれば FAIL になり、終わった組の結果は表示・記録に残る。小さい差分で組分けを試すときは `VERIFY_MUTATION_GROUP_BYTES=<ソースのバイト数>` を付ける。
