import { createHash, randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import { Effect, Option, Schema } from "effect";
import type { CliError } from "effect/cli";
import { messageOf, refuse } from "../spec/spec-parts.ts";
import { canonicalJson } from "../ir/dsl.ts";
import { inline, oneLine } from "../surface/name.ts";
import { LOCKFILE } from "../tools/deps/plan.ts";
import { TreeDiff, treeStoreLayer } from "../tree/store.ts";
import { execGit, TARGET_GIT_ENV, targetGitArgs } from "./base.ts";
import { collectChecks, withOwnNames, type CheckCandidate } from "./collect-checks.ts";
import { needsBun, type DoInstalls } from "./dependencies.ts";
import {
  CommandProber,
  FixProber,
  probeFixes,
  probeWorkflowCommands,
  saveRepoFindings,
} from "./find-tests.ts";
import { BUILT_IN, checksProblem, commandTestIdCollision, withChecks } from "./recipe.ts";
import {
  loadDoSettings,
  RepoFindingsSchema,
  type LoadedDoSettings,
  type RepoSettings,
} from "./settings.ts";
import { ensureDir0700NoSymlink, readRegularNoFollow, writeAtomic0600 } from "./workflow-store.ts";

/*
 * `fcktory do checks` (docs/design/do-command.md, stage 6 ⑥): each candidate is tried once in the
 * box a check has, all are listed for the owner to choose from, and what is chosen is saved.
 */

type BoxContext = Omit<Parameters<typeof probeWorkflowCommands>[0], "commands" | "toolRunner">;

const MAX_MINUTES = 5;
/** All of them together. */
const BUDGET_MS = 10 * 60_000;

interface Tried {
  readonly one: CheckCandidate;
  readonly status: "passed" | "failed" | "unrunnable" | "untried" | "lacking";
  readonly seconds?: number;
  readonly why?: string;
  /** The last line of what it printed. */
  readonly said?: string;
}

/** What `baseTreeSha` may be checked with besides what the settings have, by names of its own. */
export const candidatesIn = (
  dirs: BoxContext["dirs"],
  baseTreeSha: string,
  settings: LoadedDoSettings["settings"],
) =>
  Effect.gen(function* () {
    const diff = yield* TreeDiff;
    const paths = yield* diff.pathsOf(baseTreeSha);
    const ci = paths.filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path));
    const texts = yield* diff.filesAt(baseTreeSha, ["package.json", LOCKFILE, ...ci], {
      each: 16 << 20,
      all: 32 << 20,
    });
    const { found, left, isCut } = collectChecks({
      packageJson: texts.get("package.json"),
      lockfile: texts.get(LOCKFILE),
      paths,
      workflows: ci.flatMap((path) => texts.get(path) ?? []),
    });
    const { tests = [], checks = [], fixes = [] } = settings;
    const ids = [...tests, ...checks, ...fixes].map(({ id }) => id);
    // A check is known by `cmd_` and its id where tests are known by theirs.
    const asCommands = tests.flatMap(({ id }) =>
      id.startsWith("cmd_") ? [id.slice("cmd_".length)] : [],
    );
    const runs = new Set(
      [...tests.map(({ command }) => command), ...[...checks, ...fixes].map(({ run }) => run)].map(
        (run) => JSON.stringify(run),
      ),
    );
    const isSaved = ({ run }: CheckCandidate) => runs.has(JSON.stringify(run));
    return {
      found: withOwnNames(
        found.filter((one) => !isSaved(one)),
        [...ids, ...asCommands],
      ),
      saved: found.filter(isSaved),
      left,
      isCut,
    };
  }).pipe(
    Effect.provide(treeStoreLayer({ gitDir: dirs.trees, scratch: dirs.scratch })),
    Effect.mapError((error) => refuse(`基準の木を読めません: ${messageOf(error)}`, error)),
  );

/** Tries each of `found` once, one after another, for `budgetMs` in all. */
export const tryChecks = (
  found: ReadonlyArray<CheckCandidate>,
  ctx: BoxContext,
  installs: DoInstalls,
  budgetMs = BUDGET_MS,
): Effect.Effect<ReadonlyArray<Tried>> =>
  Effect.gen(function* () {
    const commands = Option.getOrUndefined(yield* Effect.serviceOption(CommandProber));
    const fixer = Option.getOrUndefined(yield* Effect.serviceOption(FixProber));
    const end = performance.now() + budgetMs;
    const out: Array<Tried> = [];
    for (const one of found) {
      const { id, label, run, why, failCodes } = one;
      if (why !== undefined) {
        out.push({ one, status: "unrunnable", why });
        continue;
      }
      if (run === undefined && installs.kind === "bun") {
        out.push({ one, status: "unrunnable", why: "bun.lock の依存の中に、この道具がありません" });
        continue;
      }
      if (run === undefined || (installs.kind !== "bun" && needsBun(run, ctx.toolchain))) {
        out.push({ one, status: "lacking" });
        continue;
      }
      const started = performance.now();
      const left = end - started;
      // A box ends after a whole second at the soonest.
      if (left < 1_000) {
        out.push({ one, status: "untried" });
        continue;
      }
      const seconds = Math.min(MAX_MINUTES * 60, Math.ceil(left / 1000));
      const given = { id, label, run, minutes: seconds / 60 };
      const [tried] =
        one.kind === "fix"
          ? yield* (fixer?.probe ?? probeFixes)({ ...ctx, fixes: [given] })
          : yield* (commands?.probe ?? probeWorkflowCommands)({
              ...ctx,
              commands: [
                { step: "command", ...given, ...(failCodes === undefined ? {} : { failCodes }) },
              ],
            });
      const { status, reason, outputTail } = tried!;
      if (seconds < MAX_MINUTES * 60 && reason?.startsWith("時間切れ") === true) {
        out.push({ one, status: "untried" });
        continue;
      }
      const said = outputTail?.split("\n").findLast((line) => line.trim() !== "");
      out.push({
        one,
        status,
        seconds: Math.round((performance.now() - started) / 1000),
        ...(reason === undefined
          ? {}
          : {
              why: reason.includes("failCodes")
                ? "合格でも不合格でもない終了コードで終わりました"
                : reason,
            }),
        ...(said === undefined ? {} : { said }),
      });
    }
    return out;
  });

const MAX_SHOWN = 160;
const MAX_LEFT = 60;
/** Words of the repository's, for a line of the list and as they are. */
const plain = (text: string) => {
  const line = oneLine(text).replaceAll("`", "'").trim();
  return line.length > MAX_SHOWN ? `${line.slice(0, MAX_SHOWN)}…（途中まで）` : line;
};
const shownOf = ({ shown }: CheckCandidate) => `\`${plain(shown)}\``;
const LAST = "出力の最後の行";

const rangesOf = (numbers: ReadonlyArray<number>): string => {
  const runs: Array<[number, number]> = [];
  for (const n of numbers) {
    const last = runs.at(-1);
    if (last !== undefined && last[1] === n - 1) last[1] = n;
    else runs.push([n, n]);
  }
  return runs.map(([from, to]) => (from === to ? `${from}` : `${from}〜${to}`)).join(" と ");
};

/** The list as the owner sees it, and what each of its numbers stands for. */
export const listOf = (
  repo: string,
  tried: ReadonlyArray<Tried>,
  { left, saved, isCut }: Omit<Effect.Success<ReturnType<typeof candidatesIn>>, "found">,
  installs: DoInstalls,
): {
  readonly text: string;
  readonly picks: ReadonlyArray<CheckCandidate>;
  /** All of them in full, where a line of the list has a part. */
  readonly items: ReadonlyArray<object>;
} => {
  const name = plain(repo);
  const of = (status: Tried["status"], isFix = false) =>
    tried.filter((t) => t.status === status && (t.one.kind === "fix") === isFix);
  const [good, bad] = [of("passed"), of("failed")];
  const fixes = [...of("passed", true), ...of("failed", true)];
  const picks = [...good, ...bad, ...fixes];
  const numberOf = (t: Tried) => picks.indexOf(t) + 1;
  const lacking = tried.filter(({ status }) => status === "lacking");
  const byLabel = Map.groupBy(lacking, ({ one }) =>
    one.kind === "fix" ? "自動で直すもの" : one.label,
  );
  const lacks =
    installs.kind === "unusable" ? installs.why : "依存（bun.lock）の無いリポでは使えません";
  const part = (title: string, lines: ReadonlyArray<string>) =>
    lines.length === 0 ? [] : [[title, ...lines].join("\n")];
  const unusable = [
    ...tried
      .filter(({ status }) => status === "unrunnable")
      .map(({ one, why, said }) => {
        const last = said === undefined ? "" : `。${LAST}：${plain(said)}`;
        return `- ${shownOf(one)}：${plain(why ?? "動かせませんでした")}${last}`;
      }),
    ...tried
      .filter(({ status }) => status === "untried")
      .map(
        ({ one }) =>
          `- ${shownOf(one)}：時間の上限（合わせて ${BUDGET_MS / 60_000} 分）までに試し切れませんでした`,
      ),
  ];
  const lackingLines = [...byLabel].map(
    ([label, some]) => `- ${plain(label)} … ${some.map(({ one }) => shownOf(one)).join("、")}`,
  );
  const recommended = [...good, ...of("passed", true)].map(numberOf);
  const noneYet = tried.some(({ status }) => status === "untried")
    ? "時間の上限までに、使えるものは見つかりませんでした"
    : isCut
      ? "見た範囲では、使えるものは見つかりませんでした"
      : saved.length === 0
        ? "いまは 1 つも使えません"
        : "新しく使えるものはありません";
  const count = tried.filter(({ seconds }) => seconds !== undefined).length;
  const text = [
    picks.length === 0
      ? `**${name} の検査を探しましたが、${noneYet}**`
      : `**${name} の検査を探しました**（${count} 個を 1 回ずつ試しました）`,
    ...part(
      "**使える検査**（選ぶと、これからの仕事で毎周動きます）",
      good.map((t) => {
        const ci = t.one.inCi ? "・CI にもある" : "";
        return `${numberOf(t)}. ✅ ${plain(t.one.label)} … ${shownOf(t.one)}（${t.seconds} 秒${ci}）`;
      }),
    ),
    ...part(
      "**前から落ちているもの**（選ばないのがおすすめ。入れると、AI が頼んでいない所まで直そうとします）",
      bad.map((t) => {
        const last = t.said === undefined ? "出力はありません" : `${LAST}：${plain(t.said)}`;
        return `${numberOf(t)}. ❌ ${plain(t.one.label)} … ${shownOf(t.one)}：${last}`;
      }),
    ),
    ...part("**使えないもの**", unusable),
    ...(lacking.length === 0
      ? []
      : [
          `部品（node_modules）か Bun が要るので、動かしていないもの：${plain(lacks)}\n${lackingLines.join("\n")}`,
        ]),
    ...part(
      "**自動で直すもの**（検査ではなく、AI が書いた後に毎周かける整形）",
      fixes.map((t) => {
        const last = t.said === undefined ? "" : `。${LAST}：${plain(t.said)}`;
        const why = t.status === "passed" ? "" : `：試しでは 0 以外で終わりました${last}`;
        return `${numberOf(t)}. 🔧 ${plain(t.one.label)} … ${shownOf(t.one)}${why}`;
      }),
    ),
    ...(saved.length === 0
      ? []
      : [`もう保存してあるので、試さなかったもの：${saved.map(shownOf).join("、")}`]),
    ...(left.length === 0
      ? []
      : [
          `検査ではないか、知らない道具なので外したもの：${left.slice(0, MAX_LEFT).map(plain).join("、")}${left.length > MAX_LEFT ? `、ほか ${left.length - MAX_LEFT} 個` : ""}`,
        ]),
    ...(isCut ? ["script が多すぎるか、長すぎるか、深すぎて、全部は見切れませんでした。"] : []),
    picks.length === 0
      ? "保存するものはありません。"
      : recommended.length === 0
        ? "おすすめはありません。保存するものがあれば、番号で選んでください。"
        : `おすすめは **${rangesOf(recommended)}** です。これで保存しますか？（番号で足し引きできます）`,
  ].join("\n\n");
  const items = tried.map((t) => {
    const { one, ...how } = t;
    return { ...(picks.includes(t) ? { number: numberOf(t) } : {}), ...one, ...how };
  });
  return { text, picks: picks.map(({ one }) => one), items };
};

const FIND_ID_RE = /^find-[a-z0-9]{1,16}-[0-9a-f]{6}$/;
export const createFindId = (): string =>
  `find-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

const FindRecord = Schema.Struct({
  version: Schema.Literal(1),
  worktreeRoot: Schema.String,
  /** What was tried. */
  baseTreeSha: Schema.String,
  /** Of the settings that held there, those of every repository included. */
  settingsDigest: Schema.String,
  /** By number, from one on; each is one setting. */
  picks: Schema.Array(RepoFindingsSchema),
});
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(FindRecord), {
  onExcessProperty: "error",
});
const digestOf = ({ settings, repoSnapshot }: LoadedDoSettings): string =>
  createHash("sha256")
    .update(canonicalJson([settings, repoSnapshot.exists ? repoSnapshot.sha256 : null]))
    .digest("hex");

/** `one` as the settings write it. */
const asSetting = ({
  kind,
  id,
  label,
  run,
  failCodes,
}: CheckCandidate): typeof RepoFindingsSchema.Type => {
  if (kind === "test") return { tests: [{ id, command: run! }] };
  if (kind === "fix") return { fixes: [{ id, label, run: run! }] };
  return { checks: [{ id, label, run: run!, ...(failCodes === undefined ? {} : { failCodes }) }] };
};

export const saveFind = (
  loaded: LoadedDoSettings,
  findId: string,
  baseTreeSha: string,
  picks: ReadonlyArray<CheckCandidate>,
): Effect.Effect<void, CliError.UserError> =>
  Effect.try({
    try: () => {
      const dir = join(loaded.home, "checks");
      ensureDir0700NoSymlink(dir);
      const record: typeof FindRecord.Type = {
        version: 1,
        worktreeRoot: loaded.worktreeRoot,
        baseTreeSha,
        settingsDigest: digestOf(loaded),
        picks: picks.map(asSetting),
      };
      writeAtomic0600(join(dir, `${findId}.json`), `${JSON.stringify(record, null, 2)}\n`);
    },
    catch: (error) => refuse(`探した結果を残せません: ${messageOf(error)}`, error),
  });

/** Adds what `numbers` stand for in the list `findId` to the repository's settings. */
export const savePicked = (
  home: string,
  findId: string,
  numbers: ReadonlyArray<number>,
): Effect.Effect<string, CliError.UserError> =>
  Effect.gen(function* () {
    if (!FIND_ID_RE.test(findId)) return yield* refuse(`不正な findId です: ${inline(findId)}`);
    const unread = (error: unknown) =>
      refuse(`${findId} の一覧を読めません: ${oneLine(messageOf(error))}`, error);
    const text = yield* Effect.try({
      try: () => readRegularNoFollow(join(home, "checks", `${findId}.json`)),
      catch: unread,
    });
    const record = yield* Effect.mapError(decodeRecord(text), unread);
    if (record.picks.length === 0) return yield* refuse("この一覧には、保存できるものがありません");
    const strange = numbers.filter((n) => record.picks[n - 1] === undefined);
    if (numbers.length === 0 || strange.length > 0)
      return yield* refuse(
        `一覧に無い番号です: ${strange.join(", ")}（選べるのは 1〜${record.picks.length}）`,
      );
    const loaded = yield* loadDoSettings({ repoDir: record.worktreeRoot });
    const head = yield* execGit(
      targetGitArgs(loaded.worktreeRoot, ["rev-parse", "--verify", "HEAD^{tree}"]),
      TARGET_GIT_ENV,
    ).pipe(Effect.mapError((error) => refuse(`HEAD の木を読めません: ${oneLine(error.message)}`)));
    const changed =
      head.stdout.trim() !== record.baseTreeSha
        ? "リポの中身"
        : digestOf(loaded) !== record.settingsDigest
          ? "設定"
          : undefined;
    if (changed !== undefined)
      return yield* refuse(
        `探した後に${changed}が変わっています。もう一度 \`fcktory do checks find\` で探してください`,
      );
    const { settings } = loaded;
    const chosen = [...new Set(numbers)].map((n) => record.picks[n - 1]!);
    const [tests, checks, fixes] = [
      added(
        settings.tests,
        chosen.flatMap((one) => one.tests ?? []),
        ({ command }) => command,
      ),
      added(
        settings.checks,
        chosen.flatMap((one) => one.checks ?? []),
        ({ run }) => run,
      ),
      // With those of every repository, which this setting stands in the place of from now on.
      added(
        settings.fixes,
        chosen.flatMap((one) => one.fixes ?? []),
        ({ run }) => run,
      ),
    ];
    const found: Pick<RepoSettings, "tests" | "checks" | "fixes"> = {
      ...(tests.count === 0 ? {} : { tests: tests.all }),
      ...(checks.count === 0 ? {} : { checks: checks.all }),
      ...(fixes.count === 0 ? {} : { fixes: fixes.all }),
    };
    const repo = plain(basename(loaded.repoRoot));
    const parts = [
      [tests.count, "テスト"],
      [checks.count, "検査"],
      [fixes.count, "自動修正"],
    ].flatMap(([count, what]) => (count === 0 ? [] : [`${what} ${count} 個`]));
    if (parts.length === 0) return `${repo} には、選んだものがもう全部保存してあります。`;
    // As a plan would refuse it: a list made by hand is looked at too.
    const after = { ...settings, ...found };
    const clash = [BUILT_IN.implement, BUILT_IN.checks].flatMap(
      (recipe) =>
        checksProblem(recipe, after) ??
        commandTestIdCollision(withChecks(recipe, after), after) ??
        [],
    )[0];
    if (clash !== undefined) return yield* refuse(clash);
    yield* saveRepoFindings(loaded.files.repo.path, found, loaded.repoSnapshot);
    const [first] = [...checks.news, ...fixes.news, ...tests.news.map(({ id }) => ({ label: id }))];
    return `${repo} に${parts.join("と")}を保存しました。次の仕事から毎周動きます。やめたいときは「${repo} の検査から ${plain(first!.label)} を外して」と言ってください。`;
  });

/** `before` with those of `more` it does not run yet, and how many they are. */
const added = <T>(
  before: ReadonlyArray<T> | undefined,
  more: ReadonlyArray<T>,
  runOf: (one: T) => ReadonlyArray<string>,
) => {
  const runs = new Set((before ?? []).map((one) => JSON.stringify(runOf(one))));
  const news = more.filter((one) => !runs.has(JSON.stringify(runOf(one))));
  return { all: [...(before ?? []), ...news], news, count: news.length };
};
