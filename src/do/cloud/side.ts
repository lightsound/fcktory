import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { release, type } from "node:os";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { Effect, Option, Result, Schedule } from "effect";
import type { CliError } from "effect/cli";
import { messageOf, refuse } from "../../spec/spec-parts.ts";
import { oneLine } from "../../surface/name.ts";
import { accountsOf } from "../accounts.ts";
import { releaseDoBase, TARGET_GIT_ENV, targetGitArgs } from "../base.ts";
import { resolveDoPaths } from "../home.ts";
import { readDoDelivered, readDoPlan } from "../plan-store.ts";
import {
  answerDoPlan,
  cancelDoPlan,
  dbPathOf,
  inspectRunReadOnly,
  openQuestionOf,
  resumeDoPlan,
  startDoPlan,
  statusDoPlans,
} from "../run.ts";
import { run } from "./child.ts";
import { fileDigest, RESULT_REF, takePack } from "./pack.ts";
import { checkLogin, forgetLogin, LOGIN_AGAIN } from "./login.ts";
import { toolsThere } from "./tools.ts";
import { isThere, partOf, settle, textUpTo, writeDurably } from "./durable.ts";
import {
  type Answer,
  commentProblem,
  decodeAnswer,
  decodeOrder,
  EXIT,
  isCloudPlanId,
  MAX_DIFF_BYTES,
  MAX_ORDER_BYTES,
  MAX_QUESTION_BYTES,
  MAX_REPORT_BYTES,
  MAX_TOUCHED,
  orderDigest,
  type PlanState,
  type Question,
  receiptOf,
  type Received,
  type Reply,
  reportDigest,
  type Result as Made,
} from "./protocol.ts";

/*
 * The cloud machine's side of a plan (docs/design/cloud-vm.md §3), run as fck-control by
 * scripts/cloud/vm/accept.sh, one at a time for each plan, with the version of fcktory that the plan is pinned to.
 * Everything of a plan is in a folder with its name:
 *   order.json     what was asked for      repo/        the base commit, with no history
 *   confirmed      the owner said to start run-<n>.out  what the nth service said
 *   received.json  the Mac has all of it    place         what it was run with
 *   out.bundle     the branch it made, for the Mac to take over
 *   answers/       what the owner said to each question, by the digest of its id
 */

interface Side {
  /** FCKTORY_HOME there. */
  readonly home: string;
  /** Where the folders of the plans are. */
  readonly root: string;
}

export const SAID_BYTES = 4_000;
/** Tests are tried for 5 minutes at most, after their dependencies were fetched. */
const PLAN_MS = 1_500_000;

const folderOf = (side: Side, planId: string) => join(side.root, planId);

const attempt = <A>(what: string, body: () => A): Effect.Effect<A, CliError.UserError> =>
  Effect.try({ try: body, catch: (error) => refuse(`${what}: ${messageOf(error)}`, error) });

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  run("git", targetGitArgs(cwd, args), TARGET_GIT_ENV);

/** The first line of `input`; what comes after it is left in `input`. */
const firstLine = async (input: Readable): Promise<string> => {
  const parts: Array<Buffer> = [];
  let length = 0;
  for (;;) {
    const got = input.read() as Buffer | null;
    if (got === null) {
      if (input.readableEnded) throw new Error("it ends within its first line");
      await new Promise<void>((resolve, reject) => {
        const done = (error?: unknown) => {
          input.off("readable", done).off("end", done).off("error", done);
          if (error instanceof Error) reject(error);
          else resolve();
        };
        input.on("readable", done).on("end", done).on("error", done);
      });
      continue;
    }
    const end = got.indexOf(0x0a);
    parts.push(end < 0 ? got : got.subarray(0, end));
    length += got.length;
    if (length - (end < 0 ? 0 : got.length - end) > MAX_ORDER_BYTES)
      throw new Error("its first line is too long");
    if (end >= 0) {
      input.unshift(got.subarray(end + 1));
      return Buffer.concat(parts).toString("utf8");
    }
  }
};

/** The base commit and its files alone: a repository whose history begins there. */
const checkOut = (repo: string, sha: string, pack: Readable) =>
  Effect.gen(function* () {
    yield* attempt("コードの置き場", () => mkdirSync(repo, { mode: 0o700 }));
    yield* git(repo, "init", "-q", "--template=", "--object-format=sha1");
    // Before the pack, which is refused when something that it names is not there.
    yield* attempt("コードの置き場", () =>
      writeFileSync(join(repo, ".git", "shallow"), `${sha}\n`),
    );
    yield* takePack(repo, pack);
    yield* git(repo, "checkout", "-q", "--detach", sha);
  });

const lastSaid = (folder: string): string | undefined => {
  const last = attemptsOf(folder);
  if (last === 0) return undefined;
  return partOf(join(folder, `run-${last}.out`), SAID_BYTES, "end").text;
};

const attemptsOf = (folder: string): number =>
  Math.max(
    0,
    ...readdirSync(folder).flatMap((name) => {
      const found = /^run-([1-9]\d{0,5})\.out$/.exec(name);
      return found === null ? [] : [Number(found[1])];
    }),
  );

const ENDED: ReadonlySet<PlanState["status"]> = new Set(["completed", "checks_failed", "failed"]);

const savedPlan = (side: Side, planId: string) => join(side.home, "plans", planId, "plan.json");

/** The report as it goes to the Mac: never too long for that, and with what it was run with. */
const readReport = (side: Side, planId: string, more: string) =>
  attempt("報告を読めません", () => {
    const file = join(side.home, "plans", planId, "report.md");
    if (!isThere(file)) return undefined;
    const { text, size, cut } = partOf(file, MAX_REPORT_BYTES - 1_000, "start");
    const note = cut
      ? `\n\n（報告が長すぎるため、ここで切りました。全体は ${size} バイトです）`
      : "";
    const place = join(folderOf(side, planId), "place");
    return `${text.trimEnd()}${note}\n${more}${isThere(place) ? `\n${readFileSync(place, "utf8")}\n` : ""}`;
  });

/**
 * The branch that the run made in the repository here, as a git bundle, and its digest: one commit on
 * the base, which the Mac takes the files of. Once made it is never another, so it can be asked for
 * again. None when there is no record of a branch. The tree is the one that the run ended with, by
 * the same record, not read off the bundle: the Mac compares the two.
 */
export const cloudBundle = (side: Side, planId: string, baseCommitSha: string) =>
  Effect.gen(function* () {
    const delivered = yield* readDoDelivered(side.home, planId);
    if (delivered?.commitSha === undefined) return undefined;
    const file = join(folderOf(side, planId), "out.bundle");
    if (!(yield* attempt("成果の束があるか分かりません", () => isThere(file)))) {
      const repo = join(folderOf(side, planId), "repo");
      yield* git(repo, "update-ref", "--no-deref", RESULT_REF, delivered.commitSha);
      yield* git(repo, "bundle", "create", "-q", `${file}.new`, RESULT_REF, `^${baseCommitSha}`);
      yield* attempt("成果の束を保存できません", () => {
        settle(`${file}.new`);
        renameSync(`${file}.new`, file);
        settle(file);
      });
    }
    const bundleSha256 = yield* fileDigest(file);
    return { kind: "branch" as const, bundleSha256, treeSha: delivered.subjectSha };
  });

/** What a run that ended made, by its status; a branch that is not there is not passed over. */
export const resultOf = (
  json: { readonly flow?: unknown; readonly outcome?: unknown },
  bundle: Made | undefined,
): Effect.Effect<Made, CliError.UserError> => {
  if (bundle !== undefined) return Effect.succeed(bundle);
  const { kind } = (json.outcome ?? {}) as { readonly kind?: unknown };
  return json.flow === "implement" && kind === "deliver"
    ? Effect.fail(refuse("ブランチを作って終わったはずですが、その記録がありません"))
    : Effect.succeed({ kind: "none" });
};

/** Whether a role ended because the login did. */
const lostLogin = (side: Side, planId: string) =>
  Effect.map(
    Effect.suspend(() => inspectRunReadOnly(dbPathOf(side.home), `run-${planId}`, true)),
    (ran) =>
      ran?.log?.some(
        ({ type, data }) => type === "node.failed" && data.failure === "auth_required",
      ) === true,
  );

const orderOf = (side: Side, planId: string) =>
  attempt("依頼を読めません", () =>
    readFileSync(join(folderOf(side, planId), "order.json"), "utf8"),
  ).pipe(Effect.flatMap(decodeOrder));

const stateOf = (
  side: Side,
  planId: string,
  live: boolean,
): Effect.Effect<{ readonly state: PlanState; readonly report?: string }, CliError.UserError> =>
  Effect.gen(function* () {
    const folder = folderOf(side, planId);
    const order = yield* orderOf(side, planId);
    const plan = yield* readDoPlan(side.home, planId);
    // A service that just began may still be making the tables that are read here.
    const { json } = yield* statusDoPlans({ home: side.home, planId }).pipe(
      Effect.retry({ times: live ? 40 : 0, schedule: Schedule.spaced("250 millis") }),
    );
    const status = json.status as PlanState["status"];
    // While it is driven, the report may be one that is still to be written anew.
    const hint =
      status === "failed" && (yield* lostLogin(side, planId)) ? `\n${LOGIN_AGAIN}\n` : "";
    const report = ENDED.has(status) && !live ? yield* readReport(side, planId, hint) : undefined;
    const result =
      report === undefined
        ? undefined
        : yield* resultOf(json, yield* cloudBundle(side, planId, plan.baseCommitSha));
    const said = report === undefined && !live ? lastSaid(folder) : undefined;
    return {
      state: {
        planId,
        runId: plan.runId,
        baseCommitSha: plan.baseCommitSha,
        orderDigest: orderDigest(order),
        status,
        detail: String(json.detail),
        summary: plan.summary,
        askBeforeStart: plan.askBeforeStart,
        accounts: accountsOf(plan.spec.cast),
        live,
        ...(report === undefined ? {} : { reportSha256: reportDigest(report) }),
        ...(result === undefined ? {} : { result }),
        received: isThere(join(folder, "received.json")),
        ...(said === undefined ? {} : { said }),
      },
      ...(report === undefined ? {} : { report }),
    };
  });

/** Whether the plan was made. From then on nothing of it is taken away, unless it `isBroken`. */
const known = (side: Side, planId: string) =>
  attempt(
    "計画があるか分かりません",
    () => isThere(join(folderOf(side, planId), "order.json")) && isThere(savedPlan(side, planId)),
  );

/** For a plan that is not `known`, or is broken: what an earlier try left, which would stand in the way. */
const clear = (side: Side, planId: string) =>
  Effect.gen(function* () {
    yield* releaseDoBase(join(side.home, "state/control/trees.git"), planId);
    yield* attempt("途中までの計画を片付けられません", () => {
      // The order last: a plan without one could not be answered for.
      rmSync(dirname(savedPlan(side, planId)), { recursive: true, force: true });
      rmSync(folderOf(side, planId), { recursive: true, force: true });
    });
  });

const BEGUN = /^(?:confirmed|place|run-.*)$/;

/**
 * Whether the plan's file is there and is no plan, cut short as it was written. One that was begun is
 * refused, with what is wrong: its run may have something to show. So is one that cannot be read.
 */
const isBroken = (side: Side, planId: string, live: boolean) =>
  Effect.gen(function* () {
    const plan = yield* Effect.result(readDoPlan(side.home, planId));
    if (Result.isSuccess(plan)) return false;
    yield* attempt("計画を読めないので、残しました", () => readFileSync(savedPlan(side, planId)));
    const signs = yield* attempt("始めた跡があるか分からないので、残しました", () =>
      readdirSync(folderOf(side, planId)).filter((name) => BEGUN.test(name)),
    );
    if (live) signs.push("動いているサービス");
    const ran = yield* inspectRunReadOnly(dbPathOf(side.home), `run-${planId}`);
    if (ran !== undefined) signs.push("実行の記録");
    if (signs.length === 0) return true;
    return yield* refuse(
      `計画の記録が壊れていますが、始めた跡（${signs.join("、")}）があるので残しました: ${plan.failure.userMessage ?? plan.failure.message}`,
    );
  });

export const cloudState = (
  side: Side,
  planId: string,
  live: boolean,
): Effect.Effect<Reply, CliError.UserError> =>
  Effect.map(cloudReport(side, planId, live), (reply) =>
    "state" in reply ? { state: reply.state } : reply,
  );

export const cloudReport = (
  side: Side,
  planId: string,
  live: boolean,
): Effect.Effect<Reply, CliError.UserError> =>
  Effect.gen(function* () {
    if (!(yield* known(side, planId))) return { unknown: planId, live };
    const said = yield* stateOf(side, planId, live);
    return live || said.state.status !== "waiting_human"
      ? said
      : { ...said, question: yield* questionOf(side, planId) };
  });

/** What a plan that waits for the owner, and that nothing drives, asks. */
const questionOf = (side: Side, planId: string): Effect.Effect<Question, CliError.UserError> =>
  Effect.gen(function* () {
    // Of a run that stands at a question, this only tells of it.
    const { question } = yield* resumeDoPlan({
      home: side.home,
      planId,
      say: () => Effect.void,
    });
    if (question === undefined) return yield* refuse("計画が、もう何も聞いていません");
    const { gate, ports, treeSha, body, touched, diffPath, diffTruncated } = question;
    const text = Buffer.from(body);
    const cut = text.length > MAX_QUESTION_BYTES;
    const diff =
      diffPath === undefined
        ? undefined
        : yield* attempt("差分を読めません", () => partOf(diffPath, MAX_DIFF_BYTES, "start"));
    return {
      gate,
      ports,
      treeSha,
      text: cut
        ? `${textUpTo(text, MAX_QUESTION_BYTES)}\n（長すぎるため、ここで切りました。全体は ${text.length} バイトです）`
        : body,
      touched: touched.slice(0, MAX_TOUCHED),
      more: touched.length > MAX_TOUCHED,
      ...(diff === undefined
        ? {}
        : { diff: { text: diff.text, cut: diff.cut || diffTruncated === true } }),
    };
  });

const answerFile = (side: Side, planId: string, gate: string) =>
  join(
    folderOf(side, planId),
    "answers",
    `${createHash("sha256").update(gate).digest("hex").slice(0, 32)}.json`,
  );

const answerTo = (side: Side, planId: string, gate: string) =>
  Effect.gen(function* () {
    const file = answerFile(side, planId, gate);
    const text = yield* attempt("答えを読めません", () =>
      isThere(file) ? readFileSync(file, "utf8") : undefined,
    );
    return text === undefined ? undefined : yield* decodeAnswer(text);
  });

/** The owner's answer to the very question that the plan stands at, when it was not given to the run. */
const waitingAnswer = (side: Side, planId: string) =>
  Effect.flatMap(openQuestionOf(side.home, planId), (gate) => answerTo(side, planId, gate));

/**
 * Makes the plan that is asked for, once: asked again, it says what became of it. One that was cut
 * off before its plan was saved, all of it, is made anew.
 */
export const cloudPlan = (
  side: Side,
  planId: string,
  live: boolean,
  input: Readable,
  makePlan: (at: {
    readonly planId: string;
    readonly repo: string;
    readonly request: string;
  }) => Effect.Effect<unknown, CliError.UserError> = (at) =>
    run(
      process.execPath,
      [
        join(import.meta.dirname, "../../../bin/fcktory.ts"),
        "do",
        "plan",
        "--json",
        "--plan-id",
        at.planId,
        "--repo",
        at.repo,
        "--request",
        at.request,
      ],
      { ...process.env, FCKTORY_HOME: side.home },
      { limit: PLAN_MS },
    ),
): Effect.Effect<Reply, CliError.UserError> =>
  Effect.gen(function* () {
    const line = yield* Effect.tryPromise({
      try: () => firstLine(input),
      catch: (error) => refuse(`計画の依頼を読めません: ${messageOf(error)}`, error),
    });
    const order = yield* decodeOrder(line);
    if (order.planId !== planId) return yield* refuse("計画の番号が依頼と違います");
    const folder = folderOf(side, planId);
    if (yield* known(side, planId)) {
      if (orderDigest(yield* orderOf(side, planId)) !== orderDigest(order))
        return { failed: "同じ番号の、中身の違う計画がもうあります" };
      if (!(yield* isBroken(side, planId, live)))
        return { state: (yield* stateOf(side, planId, live)).state };
    }
    yield* clear(side, planId);
    yield* attempt("計画の置き場", () => mkdirSync(folder, { recursive: true, mode: 0o700 }));
    const repo = join(folder, "repo");
    const request = join(folder, "request.json");
    const made = yield* Effect.result(
      Effect.gen(function* () {
        yield* checkOut(repo, order.baseCommitSha, input);
        const { repoSettingsPath } = yield* resolveDoPaths({
          repoDir: repo,
          env: { FCKTORY_HOME: side.home },
        });
        const settings = { ...order.settings, ...(yield* toolsThere(order)) };
        yield* attempt("設定の置き場", () => {
          mkdirSync(dirname(repoSettingsPath), { recursive: true, mode: 0o700 });
          writeFileSync(repoSettingsPath, JSON.stringify(settings), { mode: 0o600 });
          writeFileSync(request, JSON.stringify(order.request), { mode: 0o600 });
          // Before the plan: a plan there without its order could not be answered for.
          writeDurably(join(folder, "order.json"), JSON.stringify(order));
        });
        yield* makePlan({ planId, repo, request });
      }),
    );
    if (yield* known(side, planId)) {
      yield* attempt("計画を保存できません", () => settle(savedPlan(side, planId)));
      const { state } = yield* stateOf(side, planId, live);
      return { state };
    }
    // Nothing is left of what was refused: it is no work to look after.
    yield* clear(side, planId);
    return {
      notMade: Result.isFailure(made)
        ? (made.failure.userMessage ?? made.failure.message)
        : "計画が保存されませんでした",
    };
  });

/**
 * What a `start` comes to: the number of the try to begin, or the state as it is when there is
 * nothing to do. A run that was cut off goes on; one that is driven is left alone. That it never
 * starts twice is the engine's own doing: a run has one id and one lease.
 */
export const cloudBegin = (
  side: Side,
  planId: string,
  live: boolean,
  confirmed: boolean,
): Effect.Effect<Reply | { readonly begin: number }, CliError.UserError> =>
  Effect.gen(function* () {
    if (!(yield* known(side, planId))) return { unknown: planId, live };
    const { state } = yield* stateOf(side, planId, live);
    if (state.live || state.reportSha256 !== undefined) return { state };
    const answer =
      state.status === "waiting_human" ? yield* waitingAnswer(side, planId) : undefined;
    if (state.status === "waiting_human" && answer === undefined) return { state };
    const folder = folderOf(side, planId);
    const mark = join(folder, "confirmed");
    if (state.askBeforeStart && !confirmed && !isThere(mark))
      return { failed: "始める前に持ち主の確認が必要です。--confirmed を付けてください" };
    if (answer?.gate !== EXIT) yield* loginOf(side, planId);
    if (confirmed)
      yield* attempt("仕事を始められません", () => writeDurably(join(folder, "confirmed"), ""));
    return yield* nextTry(folder);
  });

const loginOf = (side: Side, planId: string) =>
  Effect.gen(function* () {
    const plan = yield* readDoPlan(side.home, planId);
    if (accountsOf(plan.spec.cast).includes("anthropic"))
      yield* checkLogin(side.home, plan.settings.machine);
  });

const nextTry = (folder: string) =>
  attempt("仕事を始められません", () => {
    const begin = attemptsOf(folder) + 1;
    writeFileSync(join(folder, `run-${begin}.out`), "", { mode: 0o600, flag: "wx" });
    return { begin };
  });

/**
 * What an answer comes to, as `cloudBegin` has it. It is kept before anything is begun, one for each
 * question: the same again only sees to it that the run goes on, and another one is not taken.
 */
export const cloudAnswer = (
  side: Side,
  planId: string,
  live: boolean,
  input: Readable,
): Effect.Effect<Reply | { readonly begin: number }, CliError.UserError> =>
  Effect.gen(function* () {
    const answer = yield* decodeAnswer(
      yield* Effect.tryPromise({
        try: () => firstLine(input),
        catch: (error) => refuse(`答えを読めません: ${messageOf(error)}`, error),
      }),
    );
    if (answer.planId !== planId) return { notTaken: "計画の番号が答えと違います" };
    if (!(yield* known(side, planId))) return { unknown: planId, live };
    const kept = yield* answerTo(side, planId, answer.gate);
    if (kept !== undefined)
      return isSame(kept, answer)
        ? yield* cloudBegin(side, planId, live, false)
        : { notTaken: "この質問には、もう別の答えが届いています" };
    const { state } = yield* stateOf(side, planId, live);
    if (live || state.status !== "waiting_human")
      return { notTaken: `計画は今、答えを待っていません（${state.status}）` };
    const asked = yield* questionOf(side, planId);
    if (asked.gate !== answer.gate || asked.treeSha !== answer.treeSha)
      return {
        notTaken:
          "質問が、見せたときのものと違います。`fcktory do cloud status` でもう一度見てください",
      };
    if (!asked.ports.includes(answer.port))
      return { notTaken: `この質問への答えは ${asked.ports.join(" / ")} のどれかです` };
    const wrong = commentProblem(answer.port, answer.comment, answer.gate === EXIT);
    if (wrong !== undefined) return { notTaken: wrong };
    const login = answer.gate === EXIT ? undefined : yield* Effect.result(loginOf(side, planId));
    if (login !== undefined && Result.isFailure(login))
      return { notTaken: login.failure.userMessage ?? login.failure.message };
    yield* attempt("答えを書けません", () => {
      const file = answerFile(side, planId, answer.gate);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeDurably(file, JSON.stringify(answer));
    });
    return yield* nextTry(folderOf(side, planId));
  });

const isSame = (one: Answer, other: Answer) =>
  one.port === other.port && one.treeSha === other.treeSha && one.comment === other.comment;

/**
 * Ends a plan however it stands. While a service drives it this is only the word for that to stop, if
 * it did not come to its end first: accept.sh waits and asks again, with `isAgain` when that word
 * was new, and then there is the report, which says so.
 */
export const cloudCancel = (
  side: Side,
  planId: string,
  live: boolean,
  isAgain = false,
): Effect.Effect<Reply, CliError.UserError> =>
  Effect.gen(function* () {
    if (!(yield* known(side, planId))) return { unknown: planId, live };
    const { isCancelled, isOld } = yield* cancelDoPlan({ home: side.home, planId, driven: live });
    const { state } = yield* stateOf(side, planId, live);
    return { state, cancelled: isCancelled, already: isOld && !isAgain };
  });

/** Within the service: starts the run or goes on with it. */
export const cloudRun = (
  side: Side,
  planId: string,
  say: (line: Record<string, unknown>) => Effect.Effect<void>,
  driveLive?: Parameters<typeof resumeDoPlan>[0]["driveLive"],
) =>
  Effect.gen(function* () {
    const by = driveLive === undefined ? {} : { driveLive };
    const { json } = yield* statusDoPlans({ home: side.home, planId });
    yield* attempt("動かす場所を書けません", () =>
      writeDurably(
        join(folderOf(side, planId), "place"),
        `動かした場所: クラウドの機械（${type()} ${release()}、Node ${process.version}）`,
      ),
    );
    const answer = json.status === "waiting_human" ? yield* waitingAnswer(side, planId) : undefined;
    const drive =
      answer !== undefined
        ? answerDoPlan({
            home: side.home,
            planId,
            port: answer.port,
            tree: answer.treeSha,
            ...(answer.comment === undefined ? {} : { comment: answer.comment }),
            say,
            ...by,
          })
        : json.status === "planned"
          ? startDoPlan({
              home: side.home,
              planId,
              confirmed: isThere(join(folderOf(side, planId), "confirmed")),
              say,
              warn: (line) => say({ warning: line }),
              ...by,
            })
          : resumeDoPlan({ home: side.home, planId, say, ...by });
    const forget = Effect.flatMap(lostLogin(side, planId), (lost) =>
      lost ? forgetLogin(side.home) : Effect.void,
    );
    return yield* Effect.ensuring(drive, Effect.ignore(forget));
  });

/** The Mac has kept this very report, and has the branch of this very bundle. */
export const cloudReceived = (
  side: Side,
  planId: string,
  live: boolean,
  receipt: string,
): Effect.Effect<Reply, CliError.UserError> =>
  Effect.gen(function* () {
    if (!(yield* known(side, planId))) return { unknown: planId, live };
    const { state } = yield* stateOf(side, planId, live);
    const file = join(folderOf(side, planId), "received.json");
    // What was received stays so, whatever another version of fcktory makes of the report now.
    const theirs = state.received
      ? yield* attempt(
          "受け取りの印を読めません",
          () => JSON.parse(readFileSync(file, "utf8")) as Received,
        )
      : state;
    if (receiptOf(theirs) !== receipt)
      return { failed: "受け取った報告か成果が、機械にあるものと違います" };
    if (!state.received)
      yield* attempt("受け取りの印を書けません", () =>
        writeDurably(
          file,
          JSON.stringify({
            reportSha256: state.reportSha256,
            result: state.result,
            at: new Date().toISOString(),
          }),
        ),
      );
    return { state: { ...state, received: true } };
  });

/** What would be lost with the machine: every plan the Mac has not received, in whatever state. */
export const cloudLeft = (side: Side): Effect.Effect<Reply, CliError.UserError> =>
  Effect.gen(function* () {
    const unreceived = yield* attempt("計画の一覧を読めません", () => {
      const names = [side.root, join(side.home, "plans")].flatMap((at) =>
        isThere(at) ? readdirSync(at) : [],
      );
      return [...new Set(names)]
        .filter((name) => !isThere(join(side.root, name, "received.json")))
        .toSorted();
    });
    const left: Array<{ readonly planId: string; readonly status: string }> = [];
    for (const name of unreceived) {
      // Its status alone: this holds no plan's lock, and what makes the bundle has to.
      const found =
        isCloudPlanId(name) && (yield* Effect.orElseSucceed(known(side, name), () => false))
          ? yield* Effect.option(statusDoPlans({ home: side.home, planId: name }))
          : Option.none();
      left.push({
        planId: oneLine(name),
        status: Option.isSome(found) ? String(found.value.json.status) : "読めません",
      });
    }
    return { left };
  });
