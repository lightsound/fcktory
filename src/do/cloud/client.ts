import { spawn } from "node:child_process";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { Console, Effect, Schema } from "effect";
import type { CliError } from "effect/cli";
import { candidatesOf, messageOf, refuse } from "../../spec/spec-parts.ts";
import { inline, oneLine, unhidden } from "../../surface/name.ts";
import {
  type CloudEye,
  heldThere,
  keepAccounts,
  letGoOfStopped,
  startingThere,
} from "../accounts.ts";
import { execGit, TARGET_GIT_ENV, targetGitArgs } from "../base.ts";
import { createPlanId } from "../plan-store.ts";
import { readDoPlanRequest } from "../request.ts";
import { loadDoSettings, type ResolvedDoSettings } from "../settings.ts";
import { partOf, writeDurably } from "./durable.ts";
import {
  Answer,
  commentProblem,
  decodeOrder,
  decodeReply,
  EXIT,
  isCloudPlanId,
  MAX_ORDER_BYTES,
  MAX_REPLY_BYTES,
  orderDigest,
  type PlanOrder,
  type PlanState,
  type Port,
  Question,
  receiptOf,
  type Received,
  type Reply,
  reportDigest,
  Result,
} from "./protocol.ts";
import { branchFrom } from "./branch.ts";
import { portsOf, questionNumber, questionView, shownDiff } from "./question.ts";
import { bunHere, commitLine, toolsHere } from "./tools.ts";
import { fileDigest, MAX_PACK_BYTES, packOf } from "./pack.ts";

/*
 * The Mac's side of a plan on the cloud machine (docs/design/cloud-vm.md §3). What it knows of one is
 * in <home>/cloud/<plan id>/, written before anything is asked of the machine:
 *   order.json     what was asked for      from.json      the repository here it came from
 *   accepted.json  the machine has it      report.md      its report, compared with what was said
 *   question-<number>.json  a question that the owner was shown, and .diff the change it is about
 *   answer-<number>.json    their answer to it, and what they had been shown of protected places
 *   saved.json     all of the report is here, and the branch it made is in the repository
 *   cancelled.json the machine said that it is cancelled
 *   received.json  the machine was told so: nothing there is needed any more
 * <home>/cloud/delete.json has the number of a delete that was begun, and .delete.lock is its lock.
 */

type Asked = Effect.Effect<Reply, CliError.UserError>;

/** The machine as the Mac reaches it: scripts/cloud/fcktory-cloud.sh, or a stand-in in a test. */
interface Machine {
  /**
   * Until it is on and takes work; `fresh` for work that may take hours, so that the machine is not
   * stopped in the middle of it. Says itself what it waits for.
   */
  readonly up: (fresh?: boolean) => Effect.Effect<void, CliError.UserError>;
  /** What Google calls its state, or undefined when that cannot be told. Does not start it. */
  readonly power: Effect.Effect<string | undefined>;
  /** What accept.sh said last, or undefined and why when no answer came. */
  readonly call: (
    args: ReadonlyArray<string>,
    input?: () => Readable,
  ) => Effect.Effect<{ readonly reply: string } | { readonly lost: string }>;
  /** The same for an answer that is a file as it is, into `file`: why, when it did not come. */
  readonly fetch: (
    args: ReadonlyArray<string>,
    file: string,
  ) => Effect.Effect<string | undefined, CliError.UserError>;
  /** Deletes it with all that is on it. */
  readonly remove: Effect.Effect<void, CliError.UserError>;
}

export interface Client {
  readonly home: string;
  readonly machine: Machine;
  readonly say: (line: string) => Effect.Effect<void>;
  readonly pollMs?: number;
}

const TOOL = join(import.meta.dirname, "../../../scripts/cloud/fcktory-cloud.sh");
const FETCH_MS = 600_000;
const PLANNING = "クラウドの機械で計画を作っています";
const LAST_WORD_MS = 10_000;
const TRIES = 3;

interface Ran {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

/** `tool` is a program that takes the words of fcktory-cloud.sh. */
export const machineOver = (tool: string = TOOL): Machine => {
  const run = (
    args: ReadonlyArray<string>,
    options: {
      readonly input?: () => Readable;
      readonly detached?: boolean;
      readonly into?: string;
      /** What it says is for the owner, and at once. */
      readonly aloud?: boolean;
    } = {},
  ) =>
    Effect.callback<Ran>((resume) => {
      const { input, detached = false, into, aloud = false } = options;
      const most = into === undefined ? MAX_REPLY_BYTES : MAX_PACK_BYTES;
      const child = spawn(tool, [...args], { stdio: ["pipe", "pipe", "pipe"], detached });
      const parts: Array<Buffer> = [];
      let [size, err] = [0, ""];
      const ends = (ran: Ran) => {
        clearTimeout(timer);
        resume(Effect.succeed(ran));
      };
      const decoder = new StringDecoder("utf8");
      let line = "";
      const tell = (text: string, last = false) => {
        const lines = (line + text).split("\n");
        line = last ? "" : (lines.pop() ?? "");
        for (const each of lines)
          if (!last || each !== "") process.stderr.write(`${unhidden(each)}\n`);
      };
      const no = (why: string) => ends({ code: null, out: "", err: why });
      // What holds the connection may outlive the program that is stopped; it is not waited for.
      const timer =
        into === undefined
          ? undefined
          : setTimeout(() => {
              child.stdout.destroy();
              child.kill("SIGTERM");
              child.unref();
              no(`${FETCH_MS / 60_000} 分で届きませんでした`);
            }, FETCH_MS);
      const small = new Writable({
        write: (chunk: Buffer, _, next) => {
          parts.push(chunk);
          next();
        },
      });
      const taken = pipeline(
        child.stdout,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > most) throw new Error(`返事が ${most} バイトを超えました`);
            if (aloud) tell(decoder.write(chunk));
            yield chunk;
          }
          if (aloud) tell(decoder.end(), true);
        },
        into === undefined ? small : createWriteStream(into, { mode: 0o600 }),
      ).then(
        () => undefined,
        (error: unknown) => messageOf(error),
      );
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        err = (err + chunk).slice(-4_000);
      });
      child.on("error", (error) => no(messageOf(error)));
      child.on("close", (code) =>
        taken.then((wrong) =>
          wrong === undefined
            ? ends({ code, out: Buffer.concat(parts).toString("utf8"), err })
            : no(wrong),
        ),
      );
      // An end that comes before all was read shows in the answer, or in there being none.
      pipeline(input?.() ?? Readable.from([]), child.stdin).catch(() => undefined);
      return Effect.callback<void>((stopped) => {
        clearTimeout(timer);
        const over = () => stopped(Effect.void);
        child.kill("SIGTERM");
        if (!aloud) return over();
        // It has a last word for the owner; but what it began may hold the pipe.
        const patience = setTimeout(over, LAST_WORD_MS);
        child.on("close", () =>
          taken.then(() => {
            clearTimeout(patience);
            over();
          }),
        );
      });
    });
  const done = (what: string, args: ReadonlyArray<string>, options: Parameters<typeof run>[1]) =>
    Effect.flatMap(run(args, options), ({ code, err }) =>
      code === 0 ? Effect.void : Effect.fail(refuse(`${what}: ${oneLine(err.trim())}`)),
    );
  // Every word of `args` is one of fcktory's own: a verb, the id of a plan, a digest.
  const on = (args: ReadonlyArray<string>) => [
    "on",
    `sudo /opt/fck-cloud/accept.sh ${args.join(" ")}`,
  ];
  const lost = ({ code, err }: Ran) => oneLine(err.trim()) || `code ${code}`;
  return {
    up: (fresh = false) =>
      done("クラウドの機械を起こせません", fresh ? ["up", "--fresh"] : ["up"], { aloud: true }),
    // What the machine itself adds to it may be missing.
    power: Effect.map(run(["status"], {}), ({ out }) => /^\S+: (\w+)$/m.exec(out)?.[1]),
    // In a group of its own, out of reach of the terminal's Ctrl-C.
    remove: done("クラウドの機械が消えたか分かりません", ["delete", "--discard"], {
      detached: true,
    }),
    call: (args, input) =>
      Effect.map(run(on(args), input === undefined ? {} : { input }), (ran) => {
        const reply = ran.out.trimEnd().split("\n").at(-1) ?? "";
        return ran.code === 0 && reply !== "" ? { reply } : { lost: lost(ran) };
      }),
    fetch: (args, file) =>
      Effect.map(run(on(args), { into: file }), (ran) => (ran.code === 0 ? undefined : lost(ran))),
  };
};

/** Says each minute that an answer is still waited for. Never ends by itself. */
const waiting = (say: Client["say"], what = "クラウドの機械の返事を待っています") =>
  Effect.gen(function* () {
    for (let minutes = 1; ; minutes += 1) {
      yield* Effect.sleep("1 minute");
      yield* say(`${what}（${minutes} 分）`);
    }
  });

/** The one of this Mac. */
export const clientHere = (home: string): Client => ({
  home,
  machine: machineOver(process.env.FCKTORY_CLOUD_TOOL || undefined),
  say: (line) => Console.error(line),
});

/**
 * Asks until there is an answer, the same each time: the machine does nothing twice. `awake` says
 * that it answered just now, so that it is not looked for first.
 */
const ask = (
  { machine, say }: Client,
  args: ReadonlyArray<string>,
  options: {
    readonly input?: () => Readable;
    readonly awake?: boolean;
    readonly fresh?: boolean;
    /** What the machine is at meanwhile, for the owner. */
    readonly while?: string;
  } = {},
): Asked =>
  Effect.gen(function* () {
    let why = "";
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      if (attempt > 0 || options.awake !== true) yield* machine.up(options.fresh);
      const said = yield* Effect.raceFirst(
        machine.call(args, options.input),
        waiting(say, options.while),
      );
      if ("lost" in said) {
        why = said.lost;
        yield* say(`クラウドの機械から返事がありません（${why}）。同じ番号でもう一度送ります`);
        continue;
      }
      const reply = yield* decodeReply(said.reply);
      if (!("refused" in reply)) return reply;
      if (reply.refused === "retired")
        return yield* refuse(
          "クラウドの機械は、消す準備に入っています。やめるなら `fcktory do cloud delete --cancel`",
        );
      if (reply.refused === "busy")
        return yield* refuse("クラウドの機械は、ほかの仕事か頼みごとの途中です");
      why = "止まるところでした";
    }
    return yield* refuse(
      `クラウドの機械から返事をもらえませんでした（${why}）。頼んだことが届いたかは分かりません。同じ命令をもう一度動かせば、二重にはなりません`,
    );
  });

const attempt = <A>(what: string, body: () => A): Effect.Effect<A, CliError.UserError> =>
  Effect.try({ try: body, catch: (error) => refuse(`${what}: ${messageOf(error)}`, error) });

const folderOf = (home: string, planId: string) => join(home, "cloud", planId);
const has = (home: string, planId: string, file: string) =>
  existsSync(join(folderOf(home, planId), file));
const read = (home: string, planId: string, file: string) =>
  attempt("Mac の記録を読めません", () => readFileSync(join(folderOf(home, planId), file), "utf8"));
const write = (home: string, planId: string, file: string, text: string) =>
  attempt("Mac の記録を書けません", () => {
    mkdirSync(folderOf(home, planId), { recursive: true, mode: 0o700 });
    writeDurably(join(folderOf(home, planId), file), text);
  });

const decodeFrom = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ worktreeRoot: Schema.String })),
);

const orderOf = (home: string, planId: string) =>
  Effect.gen(function* () {
    if (!isCloudPlanId(planId) || !has(home, planId, "order.json"))
      return yield* refuse(`クラウドに頼んだ計画 ${inline(planId)} は、この Mac にありません`);
    return yield* Effect.flatMap(read(home, planId, "order.json"), decodeOrder);
  });

/** The repository here that the plan came from. */
export const repositoryOf = (home: string, planId: string) =>
  read(home, planId, "from.json").pipe(
    Effect.flatMap(decodeFrom),
    Effect.mapError((error) => refuse(`Mac の記録を読めません: ${oneLine(error.message)}`)),
    Effect.map(({ worktreeRoot }) => worktreeRoot),
  );

/** Where a Mac has its own things; `/bin/sh` and `/usr/bin/env` are the same on both machines. */
const MAC_PLACE =
  /(?<![\w./*?\])}$-])(?:\/(?!(?:bin\/sh|usr\/bin\/env)(?![\w.-]))(?:Users|Applications|Library|System|Volumes|Network|private|opt|usr|bin|sbin|var|etc|home|\.[\w-]+)(?![\w.-])|(?:~|\$HOME|\$\{HOME\})(?=\/))[^\s"'`;:,|&<>()]*/;
/** A place in a word of a command that may not be there, or not be the same. */
export const foreignPath = (word: string): string | undefined => MAC_PLACE.exec(word)?.[0];

type Name = keyof ResolvedDoSettings;
/** What becomes of each setting; a new one has to be put somewhere here. */
const SETTINGS: Readonly<Record<Name, "sent" | "by version" | "refused" | "no matter">> = {
  visibility: "sent",
  tests: "sent",
  checks: "sent",
  confirm: "sent",
  agents: "sent",
  rounds: "sent",
  notes: "sent",
  quota: "sent",
  rules: "sent",
  protectedPaths: "sent",
  testFirst: "sent",
  webSearch: "sent",
  commands: "sent",
  browser: "sent",
  fixes: "sent",
  afterInstall: "sent",
  // Where they are is another matter on each machine.
  toolchain: "by version",
  bun: "by version",
  // What a plan is made with; nobody writes it.
  dependencies: "no matter",
  // Which files of this Mac claude is: for a plan that has none, no matter.
  claude: "refused",
  // The one that was asked for is looked at by itself.
  defaultFlow: "no matter",
  // Where this Mac has its AIs and its bun; the machine has its own.
  machine: "no matter",
  // A fingerprint of this Mac's tools, and a browser that the machine gets for itself.
  testsToolchainDigest: "no matter",
  browserKit: "no matter",
};

/**
 * What somebody wrote of `value`. The rest is left to the machine, which has the same standard, and
 * takes another AI for one that nobody wrote and that it has not.
 */
const written = (value: unknown, source: unknown): unknown => {
  if (value === undefined || source === "default") return undefined;
  if (typeof source !== "object" || source === null || Array.isArray(source)) return value;
  const parts = Object.entries(source).flatMap(([name, from]) => {
    const part = written((value as Readonly<Record<string, unknown>>)[name], from);
    return part === undefined ? [] : [[name, part] as const];
  });
  return parts.length === 0 ? undefined : Object.fromEntries(parts);
};

const FLOWS: ReadonlySet<string> = new Set(["implement", "investigate", "checks"]);

/** What can be done there for now is a built-in flow by Claude, with nothing of this Mac in it. */
export const orderFrom = (options: { readonly request: string; readonly repo?: string }) =>
  Effect.gen(function* () {
    const request = yield* readDoPlanRequest(options.request);
    const from = options.repo === undefined ? {} : { repoDir: options.repo };
    const { settings, sources, worktreeRoot, repoRoot, home } = yield* loadDoSettings(from);
    const { settings: all } = yield* loadDoSettings({ ...from, override: request.overrides });
    const no = (what: string) => refuse(`クラウドの機械では、まだ${what}`);
    const flow = request.flow as keyof NonNullable<typeof all.defaultFlow>;
    if (!FLOWS.has(flow) || (all.defaultFlow?.[flow] ?? flow) !== flow)
      return yield* no("内蔵の工程（implement・investigate・checks）しか動かせません");
    const names = Object.keys(SETTINGS) as ReadonlyArray<Name>;
    const own = names.filter(
      (name) =>
        SETTINGS[name] === "refused" &&
        all[name] !== undefined &&
        !(name === "claude" && flow === "checks"),
    );
    if (own.length > 0) return yield* no(`設定の ${own.join("・")} を使えません`);
    // The machine itself says of the others whether the plan uses them.
    const devin = Object.values(all.agents)
      .flat()
      .some((binding) => candidatesOf(binding).some(({ cli }) => cli === "devin"));
    if (devin && flow !== "checks")
      return yield* no(" Claude だけ使えます。設定の agents に devin があります");
    const commands = [
      ...[...(all.tests ?? []), ...(request.testCandidates ?? [])].map(({ id, command }) => ({
        what: `検査 ${inline(id)}`,
        command,
      })),
      ...(all.checks ?? []).map(({ id, run }) => ({ what: `検査 ${inline(id)}`, command: run })),
      ...(all.fixes ?? []).map(({ id, run }) => ({ what: `自動修正 ${inline(id)}`, command: run })),
      ...(all.afterInstall ?? []).map((command) => ({ what: "部品を入れた後", command })),
    ];
    for (const { what, command } of commands) {
      const word = command.find((part) => foreignPath(part) !== undefined);
      if (word !== undefined)
        return yield* refuse(
          `${what} の命令に、この Mac の場所があります: ${inline(foreignPath(word)!)}（語: ${inline(word)}）。リポの中からの相対の場所（./tools/x）か、道具の名前だけ（node）で書いてください。場所でなくただの文字なら、リポのファイルに移してください`,
        );
    }
    const head = yield* execGit(
      targetGitArgs(worktreeRoot, ["rev-parse", "--verify", "HEAD^{commit}"]),
      TARGET_GIT_ENV,
    ).pipe(
      Effect.mapError((error) => refuse(`基準コミットを読めません: ${oneLine(error.message)}`)),
    );
    const baseCommitSha = head.stdout.trim();
    const here = { home, repos: [repoRoot, worktreeRoot], settings: all };
    const bun = yield* bunHere(here, worktreeRoot, baseCommitSha);
    const tools = yield* toolsHere(here, bun);
    const order: PlanOrder = {
      version: 1,
      planId: createPlanId(),
      baseCommitSha,
      request,
      ...(tools === undefined ? {} : { tools }),
      settings: Object.fromEntries([
        ...(bun === undefined ? [] : [["bun", bun.version]]),
        ...names.flatMap((name) => {
          const value =
            SETTINGS[name] === "sent"
              ? written(settings[name], (sources as Partial<Record<Name, unknown>>)[name])
              : undefined;
          // No news to a machine set up before there were any of these to list.
          const isEmpty =
            (name === "checks" || name === "afterInstall") && settings[name]?.length === 0;
          const none = value === undefined || isEmpty;
          return none || (name === "notes" && value === "") ? [] : [[name, value]];
        }),
      ]),
    };
    // Such as the notes of both files, which are too long only together.
    yield* decodeOrder(JSON.stringify(order));
    if (Buffer.byteLength(JSON.stringify(order)) > MAX_ORDER_BYTES)
      return yield* refuse(`依頼と検査の命令が ${MAX_ORDER_BYTES} バイトを超えています`);
    return { order, worktreeRoot };
  });

/** What came from the machine, line by line, with nothing hidden in it. */
export const shownLines = (text: string): string =>
  text.split("\n").map(unhidden).join("\n").trimEnd();

/** The state the machine tells of, when it is of the plan that was asked for here. */
const stateIn = (reply: Reply, order: PlanOrder): Effect.Effect<PlanState, CliError.UserError> => {
  if ("failed" in reply) return Effect.fail(refuse(shownLines(reply.failed)));
  if ("notMade" in reply) return Effect.fail(refuse(shownLines(reply.notMade)));
  if ("notTaken" in reply) return Effect.fail(refuse(shownLines(reply.notTaken)));
  if ("unknown" in reply)
    return Effect.fail(
      refuse(
        `クラウドの機械に計画 ${order.planId} がありません。\`fcktory do cloud plan --again ${order.planId}\` で送り直せます`,
      ),
    );
  if (!("state" in reply))
    return Effect.fail(refuse("クラウドの機械の返事が、頼んだことと違います"));
  const { state } = reply;
  return state.planId === order.planId &&
    state.runId === `run-${order.planId}` &&
    state.baseCommitSha === order.baseCommitSha &&
    state.orderDigest === orderDigest(order)
    ? Effect.succeed(state)
    : Effect.fail(refuse("クラウドの機械の計画が、この Mac の記録と違います"));
};

const sendPlan = (client: Client, order: PlanOrder, worktreeRoot: string) =>
  Effect.acquireUseRelease(
    attempt("一時の置き場", () => mkdtempSync(join(tmpdir(), "fck-pack-"))),
    (dir) =>
      Effect.gen(function* () {
        const pack = join(dir, "pack");
        yield* packOf(worktreeRoot, order.baseCommitSha, pack);
        // Long before the start: a run that begins here meanwhile takes its accounts.
        if ((order.request as { readonly flow?: unknown }).flow !== "checks")
          yield* keepAccounts(client.home);
        const input = () =>
          Readable.from(
            (async function* () {
              yield Buffer.from(`${JSON.stringify(order)}\n`);
              yield* createReadStream(pack);
            })(),
          );
        const reply = yield* ask(client, ["plan", order.planId], { input, while: PLANNING });
        // Nothing of it is there, so there is nothing to look after here either.
        if ("notMade" in reply)
          yield* attempt("Mac の記録", () =>
            rmSync(folderOf(client.home, order.planId), { recursive: true, force: true }),
          );
        const state = yield* stateIn(reply, order);
        yield* write(client.home, order.planId, "accepted.json", JSON.stringify(state));
        const line = yield* commitLine(worktreeRoot, order.baseCommitSha);
        return { ...state, summary: `${line}\n\n${state.summary}` };
      }),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );

export const planOnCloud = (
  client: Client,
  options: { readonly request: string; readonly repo?: string },
) =>
  Effect.gen(function* () {
    const { order, worktreeRoot } = yield* orderFrom(options);
    const { planId } = order;
    // From here on it can be asked for again, whatever becomes of the answer.
    yield* write(client.home, planId, "from.json", JSON.stringify({ worktreeRoot }));
    yield* write(client.home, planId, "order.json", JSON.stringify(order));
    yield* client.say(
      `計画 ${planId} を送ります（途切れたら \`fcktory do cloud plan --again ${planId}\`）`,
    );
    return yield* sendPlan(client, order, worktreeRoot);
  });

export const planAgain = (client: Client, planId: string) =>
  Effect.gen(function* () {
    const order = yield* orderOf(client.home, planId);
    return yield* sendPlan(client, order, yield* repositoryOf(client.home, planId));
  });

const OFF: ReadonlySet<string> = new Set(["none", "TERMINATED", "STOPPED"]);

/** What of the machine can be told without starting it. A plan never goes on there by itself. */
export const eyeOf = ({ machine }: Client): CloudEye => ({
  isOff: Effect.map(machine.power, (power) =>
    power === undefined ? { unknown: "Google Cloud に機械の状態を聞けません" } : OFF.has(power),
  ),
  isOver: (planId) =>
    Effect.gen(function* () {
      const said = yield* machine.call(["state", planId]);
      if ("lost" in said) return { unknown: said.lost };
      const reply = yield* decodeReply(said.reply);
      if ("state" in reply && reply.state.planId === planId) return !reply.state.live;
      // That there is no record of it says nothing of its service.
      if ("unknown" in reply && reply.unknown === planId && reply.live !== undefined)
        return !reply.live;
      return { unknown: "機械が答えられません" };
    }).pipe(Effect.catch((error) => Effect.succeed({ unknown: oneLine(error.message) }))),
});

/** The accounts of a plan, as the machine told of them when it was made. */
const accountsIn = (client: Client, order: PlanOrder) =>
  Effect.gen(function* () {
    const file = join(folderOf(client.home, order.planId), "accepted.json");
    const kept = yield* attempt("Mac の記録", () =>
      existsSync(file) ? readFileSync(file, "utf8") : undefined,
    );
    // Its answer was lost on the way.
    const { accounts } =
      kept === undefined
        ? yield* stateOnCloud(client, order.planId)
        : yield* stateIn(yield* decodeReply(`{"state":${kept}}`), order);
    if (accounts !== undefined) return accounts;
    if ((order.request as { readonly flow?: unknown }).flow === "checks") return [];
    return yield* refuse(
      "クラウドの機械が、この計画の使うアカウントを言っていないので、始めませんでした。計画を作り直してください",
    );
  });

export const startOnCloud = (client: Client, planId: string, confirmed: boolean) =>
  Effect.gen(function* () {
    const order = yield* orderOf(client.home, planId);
    const args = ["start", planId, confirmed ? "yes" : "no"];
    return yield* startingThere(
      client.home,
      planId,
      yield* accountsIn(client, order),
      { eye: eyeOf(client), tell: client.say, again: `fcktory do cloud start ${planId}` },
      Effect.flatMap(ask(client, args, { fresh: true }), (reply) => stateIn(reply, order)),
    );
  });

const Asked = Schema.Struct({
  gate: Question.fields.gate,
  ports: Question.fields.ports,
  treeSha: Question.fields.treeSha,
  /** The protected places that the owner was shown with it, and whether there were `more`. */
  touched: Question.fields.touched,
  more: Question.fields.more,
});
const Answered = Schema.Struct({
  /** The first answer that the owner gave to this plan is 1. */
  nth: Schema.Number,
  gate: Answer.fields.gate,
  port: Answer.fields.port,
  treeSha: Answer.fields.treeSha,
  comment: Answer.fields.comment,
  touched: Question.fields.touched,
});

const recordOf = <A>(home: string, planId: string, file: string, schema: Schema.Codec<A>) =>
  has(home, planId, file)
    ? read(home, planId, file).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
        Effect.mapError((error) => refuse(`Mac の記録を読めません: ${oneLine(error.message)}`)),
      )
    : Effect.succeed(undefined);

/** The last that the owner said to a question of this plan, and is not known to have been in vain. */
const lastAnswer = (home: string, planId: string) =>
  Effect.gen(function* () {
    const files = yield* attempt("Mac の記録を読めません", () =>
      readdirSync(folderOf(home, planId)).filter((name) =>
        /^answer-[0-9a-f]{16}\.json$/.test(name),
      ),
    );
    const answers = yield* Effect.forEach(files, (file) => recordOf(home, planId, file, Answered));
    return answers
      .flatMap((answer) => answer ?? [])
      .toSorted((one, other) => one.nth - other.nth)
      .at(-1);
  });

/**
 * What a plan that stands still asks, for the owner to see; `shown` is for when they have. Undefined
 * when the machine does not tell, as an older fcktory does not.
 */
export const questionOnCloud = (client: Client, state: PlanState) =>
  Effect.gen(function* () {
    if (state.status !== "waiting_human" || state.live) return undefined;
    const { home } = client;
    const { planId } = state;
    const order = yield* orderOf(home, planId);
    const reply = yield* ask(client, ["report", planId], { awake: true });
    yield* stateIn(reply, order);
    const question = "state" in reply ? reply.question : undefined;
    if (question === undefined) return undefined;
    const number = questionNumber(question);
    const file = `question-${number}.diff`;
    const diff = shownDiff(question);
    if (diff !== undefined) yield* write(home, planId, file, diff.text);
    const sent = yield* recordOf(home, planId, `answer-${number}.json`, Answered);
    const { gate, ports, treeSha, touched, more } = question;
    return {
      ...questionView(
        planId,
        question,
        diff && { path: join(folderOf(home, planId), file), cut: diff.cut },
        sent?.port,
      ),
      number,
      shown: write(
        home,
        planId,
        `question-${number}.json`,
        JSON.stringify({ gate, ports, treeSha, touched, more }),
      ),
    };
  });
export type OpenQuestion = NonNullable<Effect.Success<ReturnType<typeof questionOnCloud>>>;

/**
 * Sends the owner's answer to the question of this number, which they were shown. It is on record here
 * before it goes, and is the only one to that question: the same again does nothing twice. When the
 * plan stands at another question by now, that one comes back, and nothing was sent.
 */
export const answerOnCloud = (
  client: Client,
  planId: string,
  options: {
    readonly question: string;
    readonly port: Port;
    readonly tree: string;
    readonly comment?: string;
  },
): Effect.Effect<
  { readonly instead: OpenQuestion; readonly state: PlanState } | undefined,
  CliError.UserError
> =>
  Effect.gen(function* () {
    const { home } = client;
    const { question: number, port, comment } = options;
    const order = yield* orderOf(home, planId);
    if (has(home, planId, "saved.json"))
      return yield* refuse(
        `この計画はもう終わっています。報告は \`fcktory do cloud show ${planId}\``,
      );
    const look = `\`fcktory do cloud status ${planId}\` でもう一度見てください`;
    const asked = /^[0-9a-f]{16}$/.test(number)
      ? yield* recordOf(home, planId, `question-${number}.json`, Asked)
      : undefined;
    if (asked === undefined)
      return yield* refuse(`この番号の質問を、この Mac で見せていません。${look}`);
    const { gate, treeSha, touched } = asked;
    const tree = options.tree.toLowerCase();
    if (!/^[0-9a-f]{12,64}$/.test(tree) || !treeSha.startsWith(tree))
      return yield* refuse(
        `--tree が、見せた質問のもの（${treeSha.slice(0, 12)}）と違います。${look}`,
      );
    const ports = portsOf(asked);
    if (!ports.includes(port))
      return yield* refuse(
        `この質問への答えは ${ports.join(" / ")} のどれかです${asked.more ? "（守る場所への変更が多すぎて全部を見せられないので、承認はできません）" : ""}`,
      );
    const isExit = gate === EXIT;
    const wrong = commentProblem(port, comment, isExit);
    if (wrong !== undefined) return yield* refuse(wrong);
    const file = `answer-${number}.json`;
    const send = Effect.gen(function* () {
      const before = yield* recordOf(home, planId, file, Answered);
      // First, for an answer that is on record as well: its question may be long past.
      const state = yield* stateOnCloud(client, planId);
      const now = yield* questionOnCloud(client, state);
      if (now !== undefined && now.number !== number) return { instead: now, state };
      if (before === undefined && now === undefined)
        return yield* refuse(`計画は今、答えを待っていません（${oneLine(state.detail)}）。${look}`);
      if (before !== undefined && (before.port !== port || before.comment !== comment))
        return yield* refuse(
          `この質問には、もう別の答え（${before.port}）を送っています。続きは \`fcktory do cloud start ${planId}\` で動きます`,
        );
      const said = { gate, port, treeSha, ...(comment === undefined ? {} : { comment }) };
      const answer: Answer = { version: 1, planId, ...said };
      const nth = before?.nth ?? ((yield* lastAnswer(home, planId))?.nth ?? 0) + 1;
      const record = JSON.stringify({ nth, ...said, touched });
      // After the run no AI has anything left to do.
      const accounts = isExit ? [] : yield* accountsIn(client, order);
      yield* startingThere(
        home,
        planId,
        accounts,
        { eye: eyeOf(client), tell: client.say, again: "fcktory do cloud answer …" },
        Effect.gen(function* () {
          yield* write(home, planId, file, record);
          const reply = yield* ask(client, ["answer", planId], {
            input: () => Readable.from([`${JSON.stringify(answer)}\n`]),
            fresh: true,
          });
          // It is not there, so the owner may say something else; but only this answer is undone.
          if ("notTaken" in reply && (yield* read(home, planId, file)) === record)
            yield* attempt("Mac の記録", () => rmSync(join(folderOf(home, planId), file)));
          return yield* stateIn(reply, order);
        }),
      );
      return undefined;
    });
    // What waits for an account or the machine holds it: another terminal is told at once.
    return yield* locked(
      join(folderOf(home, planId), ".answer.lock"),
      "この計画には、別の端末で答えています",
      send,
    );
  });

/** Its accounts are free for this Mac again. Should that fail, the next who needs one sees to it. */
const letGoOfAccounts = (client: Client, planId: string) =>
  Effect.gen(function* () {
    if ((yield* heldThere(client.home, planId)).length > 0)
      yield* letGoOfStopped(client.home, [planId], eyeOf(client));
  }).pipe(Effect.ignore);

export const stateOnCloud = (client: Client, planId: string, awake = false) =>
  Effect.gen(function* () {
    const order = yield* orderOf(client.home, planId);
    return yield* stateIn(yield* ask(client, ["state", planId], { awake }), order);
  });

const decodeSaved = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literals(["completed", "checks_failed", "failed"]),
      reportSha256: Schema.String,
      result: Schema.optional(Result),
      branch: Schema.optional(Schema.String),
      commitSha: Schema.optional(Schema.String),
    }),
  ),
);

/** The report of a plan when all of it is here, without asking the machine. */
export const savedReport = (home: string, planId: string) =>
  Effect.gen(function* () {
    yield* orderOf(home, planId);
    if (!has(home, planId, "saved.json")) return undefined;
    const saved = yield* read(home, planId, "saved.json").pipe(
      Effect.flatMap(decodeSaved),
      Effect.mapError((error) => refuse(`Mac の記録を読めません: ${oneLine(error.message)}`)),
    );
    const report = yield* read(home, planId, "report.md");
    const { branch, commitSha } = saved;
    return {
      ...saved,
      report,
      received: has(home, planId, "received.json"),
      ...(branch === undefined
        ? {}
        : { branchNow: yield* branchNow(home, planId, branch, commitSha) }),
    };
  });

/** The owner may have done away with the branch, or gone on with it: it is told of, not made again. */
const branchNow = (home: string, planId: string, branch: string, commitSha?: string) =>
  Effect.gen(function* (): Effect.fn.Return<NonNullable<Taken["branchNow"]>, unknown> {
    const root = yield* repositoryOf(home, planId);
    const ref = `refs/heads/${branch}`;
    const args = ["for-each-ref", "--format=%(refname) %(objectname)", ref];
    const { stdout } = yield* execGit(targetGitArgs(root, args), TARGET_GIT_ENV);
    // Those below its name are told of too, and are others.
    const now = stdout.split("\n").find((line) => line.startsWith(`${ref} `));
    if (now === undefined) return "gone";
    return now === `${ref} ${commitSha}` ? "there" : "moved";
  }).pipe(Effect.catch(() => Effect.succeed("unknown" as const)));

/** Brings the bundle over, until it is the one that the machine told of. */
const takeBundle = (client: Client, planId: string, digest: string, file: string) =>
  Effect.gen(function* () {
    let why = "";
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      if (attempt > 0) {
        yield* client.say(`成果の束が届きません（${why}）。もう一度受け取ります`);
        yield* client.machine.up();
      }
      const lost = yield* client.machine.fetch(["bundle", planId], file);
      if (lost === undefined && (yield* fileDigest(file)) === digest) return;
      const said = lost ?? partOf(file, 300, "start").text;
      why = lost ?? (said.startsWith("{") ? oneLine(said) : "クラウドの機械の言うものと違います");
    }
    return yield* refuse(
      `成果の束を受け取れませんでした（${why}）。成果は機械に残っています。もう一度 \`fcktory do cloud receive ${planId}\` を動かしてください`,
    );
  });

/** The branch of the run, made here from what the machine has, when this plan was to make one. */
const takeBranch = (client: Client, order: PlanOrder, state: PlanState) =>
  Effect.gen(function* () {
    const { result, status } = state;
    const { flow } = order.request as { readonly flow?: unknown };
    if (result === undefined && flow !== "checks")
      return yield* refuse(
        "クラウドの機械が、成果があるかを言っていないので、受け取りませんでした",
      );
    if (result?.kind !== "branch") return { result };
    const { bundleSha256, treeSha } = result;
    if (flow !== "implement" || status !== "completed")
      return yield* refuse("頼んでいない成果がクラウドの機械にあるので、受け取りませんでした");
    const worktreeRoot = yield* repositoryOf(client.home, order.planId);
    const { settings } = yield* loadDoSettings({
      repoDir: worktreeRoot,
      env: { ...process.env, FCKTORY_HOME: client.home },
    });
    const answer = yield* lastAnswer(client.home, order.planId);
    const { branch, commitSha } = yield* Effect.acquireUseRelease(
      attempt("一時の置き場", () => mkdtempSync(join(tmpdir(), "fck-result-"))),
      (dir) =>
        Effect.gen(function* () {
          const bundle = join(dir, "out.bundle");
          yield* takeBundle(client, order.planId, bundleSha256, bundle);
          return yield* branchFrom({
            dir,
            bundle,
            worktreeRoot,
            runId: `run-${order.planId}`,
            baseCommitSha: order.baseCommitSha,
            treeSha,
            protectedPaths: settings.protectedPaths ?? [],
            ...(answer?.port === "approve" ? { approved: answer } : {}),
          });
        }),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
    return { result, branch, commitSha };
  });

/**
 * Takes over the report, compared with what the machine says it is, and the branch. Cut off before
 * the last line, all of it is done again, and comes to the same branch.
 */
const takeResult = (client: Client, planId: string) =>
  Effect.gen(function* () {
    const { home } = client;
    const order = yield* orderOf(home, planId);
    const reply = yield* ask(client, ["report", planId], { awake: true });
    const state = yield* stateIn(reply, order);
    const { reportSha256, status } = state;
    const report = "state" in reply ? reply.report : undefined;
    if (report === undefined || reportSha256 === undefined || reportDigest(report) !== reportSha256)
      return yield* refuse("受け取った報告が、クラウドの機械の言うものと違います");
    const saved = { status, reportSha256, ...(yield* takeBranch(client, order, state)) };
    yield* write(home, planId, "report.md", report);
    yield* write(home, planId, "saved.json", JSON.stringify(saved));
    return { ...saved, report };
  });

/** Tells the machine that all of it is here. Until it knows, the machine is not deleted. */
const tellReceived = (client: Client, planId: string, saved: Received, awake: boolean) =>
  Effect.gen(function* () {
    const order = yield* orderOf(client.home, planId);
    const receipt = receiptOf(saved);
    const told = yield* stateIn(
      yield* ask(client, ["received", planId, receipt], { awake }),
      order,
    );
    if (!told.received) return yield* refuse("受け取ったことが、クラウドの機械に残りませんでした");
    yield* write(client.home, planId, "received.json", "{}");
  }).pipe(
    Effect.catch((error) =>
      client.say(
        `報告と成果は Mac に保存しました。受け取ったことを機械に伝えられていないので、後でもう一度 \`fcktory do cloud receive ${planId}\` を動かしてください: ${oneLine(error.userMessage ?? error.message)}`,
      ),
    ),
  );

/** What came of a plan: its report, and the branch that it made here. */
export interface Taken {
  readonly status: PlanState["status"];
  readonly report: string;
  readonly branch?: string | undefined;
  readonly commitSha?: string | undefined;
  /** Of one that was made earlier. */
  readonly branchNow?: "there" | "gone" | "moved" | "unknown";
}

/** Waits for what comes of the plan. Without a report when it stands still until somebody acts. */
export const receiveFromCloud = (
  client: Client,
  planId: string,
): Effect.Effect<Taken | { readonly stands: PlanState }, CliError.UserError> =>
  Effect.gen(function* () {
    const already = yield* savedReport(client.home, planId);
    if (already !== undefined) {
      if (!already.received) yield* tellReceived(client, planId, already, false);
      return already;
    }
    let told = "";
    for (let awake = false; ; awake = true) {
      const state = yield* stateOnCloud(client, planId, awake);
      if (state.reportSha256 !== undefined) {
        yield* letGoOfAccounts(client, planId);
        const taken = yield* takeResult(client, planId);
        yield* tellReceived(client, planId, taken, true);
        return taken;
      }
      if (!state.live) {
        yield* letGoOfAccounts(client, planId);
        return { stands: state };
      }
      const now = oneLine(state.detail);
      if (now !== told && now !== "") yield* client.say(now);
      told = now;
      yield* Effect.sleep(client.pollMs ?? 3_000);
    }
  });

const CANCELLED = "cancelled.json";
/**
 * Cancels a plan there, which is over when this returns, and takes over its report. It may have ended
 * before: `isCancelled` is false then, and what came of it is received as ever.
 */
export const cancelOnCloud = (client: Client, planId: string) =>
  Effect.gen(function* () {
    const order = yield* orderOf(client.home, planId);
    if (has(client.home, planId, "saved.json")) {
      const isOver =
        has(client.home, planId, CANCELLED) ||
        (yield* lastAnswer(client.home, planId))?.port === "discard";
      if (isOver)
        return { isCancelled: true, isOld: true, came: yield* receiveFromCloud(client, planId) };
      return yield* refuse(
        `この計画はもう終わっています。報告は \`fcktory do cloud show ${planId}\`${has(client.home, planId, "received.json") ? "" : `。受け取ったことが機械に伝わっていないので、\`fcktory do cloud receive ${planId}\` を動かしてください`}`,
      );
    }
    const reply = yield* ask(client, ["cancel", planId], {
      while: "取り消して、止まるのを待っています",
    });
    if ("unknown" in reply)
      return yield* refuse("クラウドの機械にこの計画がないので、取り消すものはありません");
    yield* stateIn(reply, order);
    const isCancelled = "state" in reply && reply.cancelled === true;
    const isOld = "state" in reply && reply.already === true;
    if (isCancelled) yield* write(client.home, planId, CANCELLED, "{}");
    return { isCancelled, isOld, came: yield* receiveFromCloud(client, planId) };
  });

/** The plans the machine has and the Mac did not receive, by either's records. */
const notReceived = (home: string) =>
  attempt("Mac の記録を読めません", () => {
    const root = join(home, "cloud");
    return (existsSync(root) ? readdirSync(root) : []).filter(
      (name) => has(home, name, "accepted.json") && !has(home, name, "received.json"),
    );
  });

const DELETE = "delete.json";
const decodeDelete = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ number: Schema.String.check(Schema.isPattern(/^d-[0-9a-f]{12}$/)) }),
  ),
);

/** The number of the delete that this Mac began and did not end. */
const begunDelete = (home: string) => {
  const file = join(home, "cloud", DELETE);
  return existsSync(file)
    ? attempt("Mac の記録を読めません", () => readFileSync(file, "utf8")).pipe(
        Effect.flatMap(decodeDelete),
        Effect.mapError((error) => refuse(`Mac の記録を読めません: ${oneLine(error.message)}`)),
        Effect.map(({ number }) => number),
      )
    : Effect.succeed(undefined);
};

const endDelete = (home: string) =>
  attempt("Mac の記録", () => rmSync(join(home, "cloud", DELETE), { force: true }));

/** One at a time: the system drops the lock with who holds it. */
const locked = <A>(file: string, busy: string, body: Effect.Effect<A, CliError.UserError>) =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const db = new DatabaseSync(file);
        try {
          db.exec("BEGIN EXCLUSIVE");
        } catch (error) {
          db.close();
          throw error;
        }
        return db;
      },
      catch: (error) => refuse(`${busy}: ${messageOf(error)}`, error),
    }),
    () => body,
    (db) => Effect.sync(() => db.close()),
  );

/** One delete, or taking it back, at a time. */
const alone = <A>(home: string, body: Effect.Effect<A, CliError.UserError>) =>
  locked(
    join(home, "cloud", ".delete.lock"),
    "ほかの `fcktory do cloud delete` が動いています",
    body,
  );

const nothingLeftHere = (home: string) =>
  Effect.gen(function* () {
    const mine = yield* notReceived(home);
    if (mine.length > 0)
      return yield* refuse(
        `消しません。まだ受け取っていない計画があります: ${mine.map(inline).join(", ")}`,
      );
  });

/** Refuses when the machine has anything that is waited for; `reopened` when it said so. */
const nothingLeftThere = (
  client: Client,
  args: ReadonlyArray<string>,
  reopened: Effect.Effect<void, CliError.UserError> = Effect.void,
) =>
  Effect.gen(function* () {
    const reply = yield* ask(client, args);
    if (!("left" in reply))
      return yield* refuse(
        `消しません。クラウドの機械に残っているものを調べられません${"failed" in reply ? `: ${oneLine(reply.failed)}` : ""}`,
      );
    if (reply.left.length > 0) {
      yield* reopened;
      return yield* refuse(
        `消しません。クラウドの機械に、受け取っていない計画があります:\n${reply.left
          .map(({ planId, status }) => `- ${inline(planId)}（${inline(status)}）`)
          .join("\n")}`,
      );
    }
  });

/** Whether the machine could be deleted now. Nothing is written, on either side. */
export const lookAtDelete = (client: Client) =>
  Effect.andThen(nothingLeftHere(client.home), nothingLeftThere(client, ["left"]));

/** Goes on to its end when the terminal is closed or interrupts. */
const toItsEnd = <A>(body: Effect.Effect<A, CliError.UserError>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const stay = () => undefined;
      process.on("SIGHUP", stay);
      return stay;
    }),
    () => Effect.uninterruptible(body),
    (stay) => Effect.sync(() => process.off("SIGHUP", stay)),
  );

/**
 * Deletes the machine, with its logins, when nothing on it is waited for. The machine takes nothing
 * more before it is looked at, and stays so until it is gone: its mark has the number of this delete,
 * and only who knows the number takes it back, which on this Mac waits for the lock.
 */
export const deleteCloud = (client: Client) =>
  alone(
    client.home,
    Effect.gen(function* () {
      const { home } = client;
      yield* nothingLeftHere(home);
      const number = (yield* begunDelete(home)) ?? `d-${randomBytes(6).toString("hex")}`;
      yield* attempt("Mac の記録を書けません", () =>
        writeDurably(join(home, "cloud", DELETE), JSON.stringify({ number })),
      );
      // With something left, the machine took the mark with this number away again.
      yield* nothingLeftThere(client, ["retire", number], endDelete(home));
      yield* toItsEnd(
        Effect.andThen(client.machine.remove, endDelete(home)).pipe(
          Effect.mapError((error) =>
            refuse(
              `${error.userMessage ?? error.message}\n機械は仕事を受け付けないままにしてあります。もう一度消すなら \`fcktory do cloud delete --confirmed\`、やめるなら \`fcktory do cloud delete --cancel\``,
              error,
            ),
          ),
        ),
      );
    }),
  );

export const cancelDelete = (client: Client) =>
  alone(
    client.home,
    Effect.gen(function* () {
      const number = yield* begunDelete(client.home);
      if (number === undefined) return yield* refuse("この Mac で始めた削除はありません");
      const reply = yield* ask(client, ["unretire", number]);
      if (!("left" in reply))
        return yield* refuse(
          `消す準備を取り消せませんでした${"failed" in reply ? `: ${oneLine(reply.failed)}` : ""}`,
        );
      yield* endDelete(client.home);
    }),
  );
