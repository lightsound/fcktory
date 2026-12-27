# 自作の判定を、独立した答えと比べた結果（#34、2026-12-26）

対象は `d806878`。**コードは変えていない。** 直すかは 持ち主が決める。使った値はすべて作り物。

理由：公開部分の読み取り（`src/gate/exports.ts`）で、監査とミューテーションが見つけなかった見落とし 109 件を、TypeScript の答えとの比べ合わせが見つけた。ほかの自作の判定にも同じ形の穴がないかを見た。

## 1. まとめ

| 判定 | 比べた相手 | 試した数 | 結果 |
| --- | --- | --- | --- |
| 秘密の検出 `secret-scan.ts`（種類） | gitleaks 8.30.1 の規則 | gitleaks が見つけた 212 種類・2,520 件 | **形だけで分かる 112 種類のうち 95 種類、「名前 = 値」で分かる 100 種類の全部を見つけない** |
| 同（知っている 13 種類の前後の文字） | 正解（鍵が必ず入っている） | 13 種類 × 11,449 通り | **11 種類が、直前に英数字が付くと見つからない**。実際に起きる形は `%3D`・`%20`・`\u003d` の直後 |
| 保護するパス `matchGlob` | git（`:(glob)`）と Node の `matchesGlob` | 376 万・2,072 万の組 | 違いは **フォルダ名だけの指定** と `名前**/` だけ |
| 送信先の住所 `isForbiddenAddress` | IANA の特別な住所の一覧 | IPv4 262,253・IPv6 65,651 | 一覧にあって断らないもの 14 区画。実害は見当たらない |
| 送信先の名前 `normalizeHost` | WHATWG URL（Node） | 408,366 | 違い 0 |
| 中継への要求 `decideConnect` | Node の HTTP パーサ | 4,950 | 6（先頭の見出しが空白で始まる要求を通す。送信先の読み違いは 0） |
| Mac の隔離 `sbpl.ts` | 本物の Seatbelt | 3,476 | 漏れ・書き換え 0 |
| Linux の隔離 `bwrap-args.ts` | 本物の bwrap 0.9.0（`fck-sandbox`、6.8.0） | 3,600 | 中身の漏れ 0。**書ける場所の中にある読むだけのフォルダを、親ごと動かしてすり替えられる**（今の fcktory はこの形の Box を作らない） |
| システムコールの制限 `seccomp.ts` | カーネルの番号表、Docker と Flatpak の一覧 | 番号 0〜1023 × 2 種の CPU | 番号の間違い 0。Docker が断り、こちらが断らず、実際に使えたものが 7 |
| 危険度 `risk.ts` | Renovate の対象ファイル | 207 の名前 | **Renovate が依存・CI とみなす 87 のうち 70 が `tier2` にならない** |
| パス `paths.ts`・`isWithin`・`pathSegments` | OS の `realpath`、Node の `path` | 1,884・3,667,225・137,257 | 違い 0 |
| `sameJson` | Node の `isDeepStrictEqual` | 2,547,216 | `known` が `__proto__` を持つときだけ違う。`known` は工場自身の型なので起きない |

比べる相手がないもの（調べていない）：`acp/firewall.ts`、`codex/policy.ts`、`agy/policy.ts`、`home-policy.ts`、`claude/args.ts`、`src/engine/**`・`src/reducer/**`・`src/store/**`・`src/quota/**`。答えが fcktory の仕様そのもので、外に正解がない。`systemd-args.ts` は実行していない。

## 2. 秘密の検出

- 見つけない種類の例（形だけで分かるもの）：GitLab、npm、PyPI、Stripe、Hugging Face、SendGrid、DigitalOcean、Databricks、Notion、Linear、Sentry、Vault、Slack のアプリ用（`xapp-`）と設定用（`xoxe-`）、AWS の `ABIA`・`ACCA`。
- gitleaks の `private-key`・`jwt` は作った標本の形が不自然で外れただけ。openssl と ssh-keygen で作った PEM の鍵は 18 件すべて見つけた。見つけない鍵の形：PGP（`PRIVATE KEY BLOCK`）、SSH2、PuTTY、age、DER、PKCS#12。
- 書き方を変えた 1 つの鍵（`ghp_…`）：

| 書き方 | fcktory | gitleaks |
| --- | --- | --- |
| そのまま、URL の中、YAML | 見つける | 見つける |
| `%3D` の直後、`\u003d` の直後、`_` の直後 | **見つけない** | 見つける |
| base64、16 進 | **見つけない** | 見つける |
| UTF-16、見えない文字で分ける、2 つの文字列に分ける | 見つけない | 見つけない |

- `redactStrings`（記録に残す文）は見えない文字を外して探すが、`scanSealed`（封印する木）は外さない。同じ規則で強さが違う。
- 影響：封印の検査は、AI が書いた木が GitHub へ出る前に秘密を止める所。工場が値を知っている秘密（`knownSecrets`）は、`%3D` などの直後でも見つかる。base64・16 進・分割では見つからない。
- 誤って止める件数は測っていない。規則を足すなら、先に測る。

## 3. 保護するパス

- `.github`、`.github/`、`./vite.config.ts`、`*.{ts,js}`、`vite.config.[jt]s` は、**断られず、何も守らない**。`docs/design/m3-contract.md` の決まり（`*`・`?`・`**` だけ）のとおりだが、git や CODEOWNERS ではフォルダ名が中身も指すので、書いた人は守られていると思う。
- `src**/x` は `src/x` に当たらない（git と Node では当たる）。

## 4. 隔離

- Linux：`/work`（書ける）の中に読むだけの `/work/d/roin` を置くと、Box は `mv /work/d /work/moved` の後、`/work/d/roin/f` を自分で作れる。ホストの側でも入れ替わる。元の中身は読むだけ・隠したままで、漏れも書き換えもない。Mac は `sbpl.ts` の `between` が断る。今の Box は、作業木を最後に載せ（後から中に載せる指定は `validateSpec` が断る）、`hide` は空なので、この形にならない。
- Linux：`/proc/1/environ` で、bwrap を起こした側の環境変数が読める（`--clearenv` は bwrap 自身には効かない）。本物の `systemd-run --user` で見えた名前は `HOME`・`LANG`・`XDG_RUNTIME_DIR` など 17 個で、秘密はなかった。
- システムコール：Docker が断り、こちらで実際に使えたのは `personality`（番地のランダム化を切る）、`userfaultfd`（利用者空間だけ）、`get_mempolicy`、`set_mempolicy`、`move_pages`、`kcmp`、`socket(AF_ALG)`。どれも単独で外へ出る道ではない。残りはカーネルが断った（権限なし）。

## 5. 危険度

- 依存の例：`Gemfile`、`pyproject.toml`、`pom.xml`、`build.gradle`、`composer.json`、`deno.json`、`.gitmodules`。CI の例：`.circleci/config.yml`、`.travis.yml`、`azure-pipelines.yml`、`action.yml`、`.gitlab-ci.yaml`。ほかに `compose.yaml`、`Containerfile`、`.npmrc`、`.husky/pre-commit`、`id_rsa`、`.netrc`。
- `system-prompt.md`・`agents/reviewer.md`・`AGENT.md`・`WARP.md`・`QWEN.md` は `tier0`（小さな文書）になる。
- 影響：今の `tier` は人に見せる印だけで、`tier0` でも承認は省かれない。**`tier0` の承認を省く仕組みを入れる前に直す必要がある。**

## 6. やり直し方

道具と標本を作る手順は `~/.cache/fck-tidy/oracle/`（`s/gen.py`・`s/ours.ts`・`s/ctx.ts`・`s/enc.ts`・`s/glob.ts`・`s/net.ts`・`s/risk.ts`・`s/misc.ts`・`s/bpf.py`、`sb/run.ts`、`lx/run.py`・`lx/sys.py`・`lx/swap.sh`）。乱数の種は固定。Mac の隔離は作業用フォルダの作り物だけ、Linux は `fck-sandbox` の `/tmp` だけを使い、済んだ後に消して VM を止めた。

## 7. ほかの製品のやり方と、使える OSS（2026-12-26、持ち主の質問）

- **秘密の検出**：GitHub は、Copilot だけでなく Claude・Codex が書いたコードにも、自社の検出を PR の仕上げの前にかける。同じ標本（形だけで分かる 112 種類）で、半分以上の標本を見つけた種類の数：

| 道具（ライセンス） | 112 種類のうち | 備考 |
| --- | --- | --- |
| fcktory の今の規則 | 12 | 一部の標本だけ見つけたものを足すと 15 |
| secretlint 15.2.0（MIT、npm の部品） | 41 | Node から呼べる |
| Betterleaks 2.0.3（MIT、Go の 1 ファイル、27 MB） | 100 | gitleaks の作者の後継 |
| gitleaks 8.30.1（MIT） | 112 | 標本を gitleaks の規則から作ったので、満点になる。新機能は終わりで、安全の修正だけ |

- 誤って止める件数：このリポジトリの 569 ファイルと、依存の公開部品の 12,000 ファイルで、gitleaks の「名前の付いた」規則に当たったのは 7 ファイル。すべて試験用の作り物。`generic-api-key` は 15 ファイルに当たるので、入れるなら外す。
- 注意：gitleaks と Betterleaks は、行に「許す」印があると既定で見逃す。gitleaks は、調べる木の中の `.gitleaks.toml` も読む。AI が書いた木を調べるときは、どちらも切る。
- **保護するパス**：GitHub Agentic Workflows（MIT）は `.github/`・`.claude/`・先頭が `.` のフォルダ・依存の一覧などを、設定なしで既定で守る。フォルダは前方一致で中身ごと守る。
- **危険度**：CodeRabbit・cubic は、危険な場所を利用者が書き、そこは自動承認しない。既製の一覧として借りやすいのは、GitHub Agentic Workflows の依存・CI の一覧と、Renovate の対象ファイル。
- **Linux の隔離**：OpenAI Codex と Anthropic の sandbox-runtime（どちらも Apache-2.0）は、間のフォルダも 1 つずつ固定して、名前を変えられないようにしている。同じ bwrap で直せる。

## 8. Betterleaks を入れる前に分かったこと（2026-12-26）

- GitHub の「悪意のあるソフト」の一覧に、Betterleaks の npm の Mac 用の部品 3 つ（どれも 2.0.0 の試験版）が載っている（GHSA-5cr9-vm24-6jcj、GHSA-g6rw-rh6x-qfc3、GHSA-4pvw-42h6-6f74）。作者は誤判定だとして取り下げを求めている（github/advisory-database#12684、12/15）。12/26 の時点で取り下げも返答もない。作者は、Mac 用の部品を npm に出すのを止めている。
- 7 章の比較では、npm ではなく GitHub の配布物の 2.0.3 を Mac で動かした。同じ版の公開のソースを、同じ Go（1.27.5）と設定で VM の中で組み立て直すと、**1 バイトも違わなかった**（SHA-256 `1da6e503…24474`）。配布の途中で何かが足された跡はない。ソースと 62 の依存の中身は読んでいない。
- gitleaks 8.30.1 には、知られている問題の届け出はない。配布物は公開のチェックサムと一致した。

## 9. 保護するパスの直し（2026-12-26、持ち主の決定）

- `protects`（`secret-scan.ts`）を足し、`protectedPaths` の照合だけに使う。フォルダ名は中身ごと守り、`./x`・`x/`・`{a,b}`・`[jt]` も効く。今まで守っていたものは、すべて守り続ける（fast-check の試験）。RED は 15 件（変更前のコードで落ちた）。
- 残した限界：`{a,b}` や `[jt]` を使う指定の `*`・`**` は、`.` で始まる名前に当たらない（`**/*.{ts,js}` は `.storybook/main.ts` を守らない）。フォルダ名を書けば守れる。

## 10. gitleaks の組み込みと監査（2026-12-26、持ち主の決定「gitleaks に替える」）

- `src/sandbox/ai/gitleaks.ts`：8.30.1 をハッシュで固定し、封印の前に自作の規則の次にかける。探せなかった木は受け取らない。gitleaks は入力の先頭が PDF や zip に見えると全部を読み飛ばすので、先に 64 KiB の改行を送る。
- 本物での確認：Mac と Linux（`fck-sandbox`）の適合試験、Linux の通しの試験（`run.it` 7 件、`m3-acceptance.it` 4 件）が通った。Mac の通しの試験は、別の fcktory が動いていたので回していない。
- Linux では `test/tree/store.test.ts` の「never treats a symbolic ref as its own pin」が 1 件落ちる。今回の差分は `src/tree` に触れていない。VM の git は 2.43.0、Mac は 2.54.0。原因は確かめていない。
- 監査 1 往復目（対象 `7712910`）：

| 監査 | 判定 | 扱い |
| --- | --- | --- |
| `gemini-helium` low | APPROVED | 別ベンダーの完了した監査 |
| `claude-opus-5-6` low | APPROVED | |
| `gpt-6.3-astra` low | 判定保留 | 秘密検査の回避の実証には対応できないと断った。中断と扱い、APPROVED に数えない |

| 指摘 | 処分 |
| --- | --- |
| N1 `{docs/,notes/}`・`{./docs,notes}`・前後の空白・先頭の `!` は、受理されて何も守らない（Opus、`!` は Gemini も） | fixed-now |
| N2 深いパスで照合が遅い（21 ms → 1,251 ms） | fixed-now |
| N3 本番の封印は `protectedPaths` を見ていない。見るのは Gate の危険度だけ | accepted-design（文書を実際に合わせた） |
| N4 検索が 60 秒を超えると Run が crash で終わる | fixed-now（180 秒に延ばした） |
| `..` を断らない（Gemini） | refuted（`ProtectedPaths` が断る） |

## 11. 借りた機械での検査（2026-12-26、`97fdc6c` の `verify diff`）

- 中核の差分の変異：Killed 651、Timeout 13、Survived 34、NoCoverage 5（927 秒）。39 件を 1 件ずつ見た。
- 試験を足して気づけるようにしたもの 15 件：保護する名前の大文字違い（Gate の 2 か所、4 件）、期限で切れたダウンロードが最後まで届いたように見えるとき、上限ちょうどの大きさ、この機械の種類の名前、4 つの環境の配布物のハッシュ（5 件）、始められない・読み残したときの文（2 件）、`instruction.md`。
- 理由を付けて受け入れたもの 24 件（`mutator.accepted.json`）。どれも結果が変わらないか、止まる側に倒れる。中のプログラムのハッシュ 4 件は、間違えば AI を始めずに断るので、単体の試験では値を確かめていない。本物を入れて確かめるのは `gitleaks.it.test.ts`（その機械の分だけ）。
- 直した後の `only`（`86341fc`）：見逃し 0。
- 監査の 2 往復目はしていない（1 往復目に Blocking がなかったため）。指摘を直した `97fdc6c` の本体のコードは、監査役は見ていない。試験とこの検査で確かめた。
- `origin/main`（`ebac47d`）を取り込んだ後の Mac の `verify fast`：全ゲート PASS、8,051 件。

## 12. 危険度の一覧と、間のフォルダの直し（2026-12-26）

- **危険度**（§5）：依存と、自動で動くものの名前を `src/gate/risk.ts` に足した（依存 22 → 80、CI など 18 → 64 の指定）。今まで `tier2` だったものは減らしていない。Renovate との比べ合わせは、87 のうち外れ **70 → 16**。
- 残した 16：言語や道具の版の指定（`rust-toolchain(.toml)`・`.node-version`・`.nvmrc`・`.tool-versions`・`.python-version`・`.ruby-version`・`global.json`）、`gradle.properties`、`mvnw`、インフラの記述（`x.tofu`・`terragrunt.hcl`・`main.bicep`・`Chart.yaml`・`values.yaml`・`kustomization.yaml`）。今回の一覧に入っていない。Renovate の対象なので、足すかは別に決める。
- **間のフォルダ**（§4）：`bwrap-args.ts` が、書けるマウントと、その中の `ro`・`hide` との間のフォルダを、それ自身に重ねてマウント点にする。ホストに無いフォルダは `--bind` だと bwrap が始まらない（元を先に探すため）ので、`--perms 0700 --dir` で作ってから `--bind-try` で重ねる。`0700` は、直す前に bwrap が作っていた権限と同じ（bwrap 0.9.0 で測った）。
- **一緒に直した穴**：`nestedSymlinks` は、ホスト側が別の場所にあるマウント（`/srv/deps` → `/work/d/ro`）の載せる先を調べていなかった。`d` が `real` へのリンクだと、重ねてもリンクの改名は成功した（VM の bwrap で確かめた）。載せる先も調べ、リンクがあれば始めない。
- RED：単体は 124 件が落ちた。本物の Linux では、直す前は間のフォルダ 5 つの `mv` がすべて成功し、`ro` 2 つと `hide` 1 つの場所に偽物を書けた。直した後はすべて `Device or resource busy` で、間のフォルダの中の普通の読み書きはできる。
- 本物の Linux（`scripts/lima/test.sh`）：2,232 件が通り、1 件落ちた。落ちたのは §10 と同じ `test/tree/store.test.ts` の 1 件で、直す前も落ちる。

監査 1 往復目（`1d5ffc3`、`gpt-6.2-sol` medium が CHANGES_REQUESTED、`gemini-4-neon` medium が APPROVED）：

| 指摘 | 処分 |
| --- | --- |
| Sol Blocking：ホストのパスを調べられない（`EACCES`）とき、リンクも隠す対象も「無い」とみなして Box を始める | fixed-now（`src/sandbox/look.ts`。`ENOENT`・`ENOTDIR` だけを「無い」とし、ほかは `LaunchFailed`。Mac のドライバも同じ）。RED は本物の Linux で確かめた：直す前は隠すはずのパスを隠さずに始まった |
| Sol：`conanfile.*` が `src/conanfile.ts` も拾う | fixed-now（`.py`・`.txt` だけにした） |
| Neon：マウントの元の側を調べる試験がない | fixed-now（試験を足した） |
| Neon：ホストの `/` を載せると `//nm` というパスになる | wontfix（`/` を載せる Box はない。`//nm` は `/nm` と同じ場所を指す） |

- 直した後の本物の Linux：2,236 件が通り、落ちたのは上と同じ 1 件だけ。
- 2 往復目（`1c238b3`、`gpt-6.2-sol` medium）：APPROVED。2 件とも解消。
- 借りた機械の `verify diff`（`066209a`、base は #52 の `61b95cc`）：Killed 763、Timeout 1、Survived 1。1 件は `src/sandbox/spec.ts:144` の、結果が変わらない書き方の部分だったので、その形をなくした。 直した所だけの `verify diff`（`adc67be`）：見逃し 0、全ゲート PASS。
