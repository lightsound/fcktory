import { Console, Effect, Option } from "effect";
import { Argument, type CliError, Command, Flag } from "effect/cli";
import {
  answerOnCloud,
  cancelDelete,
  cancelOnCloud,
  clientHere as clientOf,
  type Client,
  deleteCloud,
  lookAtDelete,
  type OpenQuestion,
  planAgain,
  planOnCloud,
  questionOnCloud,
  receiveFromCloud,
  repositoryOf,
  savedReport,
  shownLines,
  startOnCloud,
  stateOnCloud,
  type Taken,
} from "../do/cloud/client.ts";
import { heldThere, letGo } from "../do/accounts.ts";
import { isCloudPlanId, type PlanState } from "../do/cloud/protocol.ts";
import {
  cloudAnswer,
  cloudBegin,
  cloudCancel,
  cloudLeft,
  cloudPlan,
  cloudReceived,
  cloudReport,
  cloudRun,
  cloudState,
  SAID_BYTES,
} from "../do/cloud/side.ts";
import { resolveDoHome } from "../do/home.ts";
import { shellArg } from "../do/report.ts";
import { DoChecksFailed, DoRunFailed, DoWaitingHuman, formatResumeTime } from "../do/run.ts";
import { oneLine, shownJson } from "../surface/name.ts";
import { RunSuspended } from "../run/quota.ts";
import { messageOf, refuse } from "../spec/spec-parts.ts";

/*
 * `fcktory do cloud`: a plan that runs on the machine in Google Cloud (docs/design/cloud-vm.md §3),
 * and `do cloud-side`, which that machine runs to answer.
 */

/** Of what a run says of itself, for one try. */
const MAX_SAID_BYTES = 2 ** 20;

const planIdArg = Argument.String("planId").pipe(Argument.withDescription("Saved plan identifier"));
const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit machine-readable JSON output"),
  Flag.withDefault(false),
);
const flag = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false));

const clientHere = Effect.map(resolveDoHome(), clientOf);

/** As the machine writes a time, by its own clock. */
const THERE = /回復予定 (\d{4}-\d\d-\d\d) (\d\d:\d\d) ([+-]\d\d:\d\d)/g;

interface Shown extends PlanState {
  readonly resumeAt?: string;
  readonly nextCommand?: string;
}

const isEvent = (line: string): boolean => {
  try {
    return typeof JSON.parse(line).event === "string";
  } catch {
    return false;
  }
};
/** A member of an object that begins nowhere in the line. */
const REST_OF_EVENT = /^[^{]*,"\w+":.*\}$/;

/**
 * A state as it is shown here: the commands are those that go here and, of a plan that waits for
 * quota, the times are by the clock of this Mac. They are read off the text, which every fcktory
 * there writes; it has no seconds, so `resumeAt` is a minute later, and never too soon.
 */
const asHere = ({ said = "", ...state }: PlanState): Shown => {
  const go = `fcktory do cloud start ${state.planId}`;
  const ours = (text: string) =>
    text
      .replaceAll(`fcktory do resume ${state.planId}`, go)
      .replaceAll(`fcktory do status ${state.planId}`, `fcktory do cloud status ${state.planId}`);
  const isHeld = state.status === "suspended";
  const times: Array<number> = [];
  const hereAt = (its: string, day: string, time: string, zone: string) => {
    const at = Date.parse(`${day}T${time}${zone}`);
    if (!Number.isFinite(at)) return its;
    times.push(at + 60_000);
    return formatResumeTime(at);
  };
  const waits = isHeld || state.detail.startsWith("利用枠の回復を待機中（");
  const detail = waits ? state.detail.replace(THERE, hereAt) : state.detail;
  const isCut = Buffer.byteLength(said) >= SAID_BYTES - 3;
  const isShown = (line: string, nth: number) =>
    !isHeld || !(isEvent(line) || (isCut && nth === 0 && REST_OF_EVENT.test(line)));
  const left = ours(said.split("\n").filter(isShown).join("\n")).trim();
  return {
    ...state,
    detail: ours(detail),
    ...(times.length === 0 ? {} : { resumeAt: new Date(Math.min(...times)).toISOString() }),
    ...(isHeld ? { nextCommand: go } : {}),
    ...(left === "" ? {} : { said: left }),
  };
};

const stateText = (state: Shown): string =>
  [
    `プラン ID: ${state.planId}`,
    `状態: ${state.status}${state.detail === "" ? "" : `（${oneLine(state.detail)}）`}${state.live ? " 動いています" : ""}`,
    ...(state.nextCommand === undefined
      ? []
      : [`利用枠が回復した後に、続きから動かす: ${state.nextCommand}（時刻はこの Mac の時刻）`]),
    ...(state.said === undefined ? [] : ["", shownLines(state.said)]),
  ].join("\n");

/** Fails when nobody was there to take it, or not all of it. */
const print = (text: string): Effect.Effect<void, CliError.UserError> =>
  Effect.callback((resume) => {
    const no = (error: unknown) =>
      resume(Effect.fail(refuse(`質問を出力できませんでした: ${messageOf(error)}`, error)));
    process.stdout.write(`${text}\n`, (error) =>
      error === null || error === undefined ? resume(Effect.void) : no(error),
    );
  });

const showQuestion = (state: PlanState, asked: OpenQuestion, json: boolean) => {
  // What the last try said is the question again, for the machine's own commands.
  const { said: _, ...rest } = state;
  return Effect.andThen(
    print(json ? shownJson({ ...rest, ...asked.json }, 2) : asked.text),
    asked.shown,
  );
};

/** How a plan stands that has no report: with what it asks, as the owner answers it here. */
const showState = (client: Client, state: PlanState, json: boolean) =>
  Effect.gen(function* () {
    const asked = yield* questionOnCloud(client, state).pipe(
      Effect.catch((error) =>
        Effect.as(
          client.say(`質問を受け取れませんでした: ${error.userMessage ?? error.message}`),
          undefined,
        ),
      ),
    );
    if (asked === undefined) {
      const shown = asHere(state);
      return yield* Console.log(json ? shownJson(shown, 2) : stateText(shown));
    }
    yield* showQuestion(state, asked, json);
  });

const planCommand = Command.make(
  "plan",
  {
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Target repository directory (defaults to current working directory)"),
      Flag.optional,
    ),
    request: Flag.String("request").pipe(
      Flag.withDescription("Path to the structured JSON request file"),
      Flag.optional,
    ),
    again: Flag.String("again").pipe(
      Flag.withDescription("Send a plan again whose answer was lost, by its identifier"),
      Flag.optional,
    ),
    json: jsonFlag,
  },
  ({ repo, request, again, json }) =>
    Effect.gen(function* () {
      const client = yield* clientHere;
      if (Option.isSome(again) === Option.isSome(request))
        return yield* refuse("--request か --again の、どちらか 1 つを付けてください");
      const state = Option.isSome(again)
        ? yield* planAgain(client, again.value)
        : yield* planOnCloud(client, {
            request: Option.getOrThrow(request),
            ...(Option.isSome(repo) ? { repo: repo.value } : {}),
          });
      yield* Console.log(json ? shownJson(state, 2) : shownLines(state.summary));
    }).pipe(Effect.withSpan("fcktory.cli.do.cloud.plan")),
).pipe(
  Command.withDescription(
    "Make a plan on the cloud machine (a built-in workflow, with Claude alone)",
  ),
);

/** What became of the branch since, when that is not what the line on it says. */
const NOW = {
  gone: "このブランチは今ありません",
  moved: "このブランチは今、別のコミットを指しています",
  unknown: "このブランチが今どうなっているかは、リポを開けないので分かりません",
} as const;

const reportText = (
  { report, branch, commitSha, branchNow }: Taken,
  root: string | undefined,
): string =>
  [
    shownLines(report),
    ...(branch === undefined
      ? []
      : [
          "",
          `この Mac に作ったブランチ: ${oneLine(branch)}（コミット: ${commitSha?.slice(0, 12)}）。上の報告にあるコミットと場所は、クラウドの機械の中のものです`,
          // By the commit: the branch may be gone or have gone on.
          ...(root === undefined || commitSha === undefined
            ? []
            : [
                `この Mac で差分を見る: git -C ${shellArg(root)} diff ${commitSha.slice(0, 12)}~ ${commitSha.slice(0, 12)}`,
              ]),
          ...(branchNow === undefined || branchNow === "there"
            ? []
            : [`${NOW[branchNow]}。作ったコミットは ${commitSha} です`]),
        ]),
  ].join("\n");

const showReport = (home: string, planId: string, came: Taken, json: boolean) =>
  Effect.gen(function* () {
    const root = yield* repositoryOf(home, planId).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    yield* Console.log(json ? shownJson({ planId, ...came }, 2) : reportText(came, root));
    if (came.status === "checks_failed") return yield* new DoChecksFailed({ planId });
    if (came.status !== "completed") return yield* new DoRunFailed({ planId });
  });

const receive = (client: Client, planId: string, json: boolean) =>
  Effect.flatMap(receiveFromCloud(client, planId), (came) => showCame(client, planId, came, json));

const showCame = (
  client: Client,
  planId: string,
  came: Effect.Success<ReturnType<typeof receiveFromCloud>>,
  json: boolean,
) =>
  Effect.gen(function* () {
    if ("stands" in came) {
      const { stands } = came;
      yield* showState(client, stands, json);
      if (stands.status === "waiting_human") return yield* new DoWaitingHuman({ planId });
      if (stands.status === "suspended") return yield* new RunSuspended({ runId: stands.runId });
      if (stands.status !== "planned")
        yield* Console.error(
          `途中で止まっています。\`fcktory do cloud start ${planId}\` で続きから動きます`,
        );
      return yield* new DoRunFailed({ planId });
    }
    yield* showReport(client.home, planId, came, json);
  });

const showCommand = Command.make(
  "show",
  { planId: planIdArg, json: jsonFlag },
  ({ planId, json }) =>
    Effect.gen(function* () {
      const home = yield* resolveDoHome();
      const came = yield* savedReport(home, planId);
      if (came === undefined)
        return yield* refuse(
          `報告はまだこの Mac にありません。\`fcktory do cloud receive ${planId}\` で受け取れます`,
        );
      yield* showReport(home, planId, came, json);
    }).pipe(Effect.withSpan("fcktory.cli.do.cloud.show")),
).pipe(Command.withDescription("Show a report that is on this Mac, without the cloud machine"));

const startCommand = Command.make(
  "start",
  {
    planId: planIdArg,
    confirmed: flag("confirmed", "Confirm start when the plan has askBeforeStart=true"),
    json: jsonFlag,
  },
  ({ planId, confirmed, json }) =>
    Effect.gen(function* () {
      const client = yield* clientHere;
      if ((yield* savedReport(client.home, planId)) === undefined) {
        yield* startOnCloud(client, planId, confirmed);
        yield* client.say(
          `受け付けました。Mac を閉じても進みます。報告は \`fcktory do cloud receive ${planId}\` でも受け取れます`,
        );
      }
      yield* receive(client, planId, json);
    }).pipe(Effect.withSpan("fcktory.cli.do.cloud.start")),
).pipe(
  Command.withDescription(
    "Start a plan on the cloud machine or go on with it, and wait for its report",
  ),
);

const answerCommand = Command.make(
  "answer",
  {
    planId: planIdArg,
    question: Flag.String("question").pipe(
      Flag.withDescription("The number of the question that was shown"),
    ),
    port: Flag.Literals("port", ["approve", "pushback", "discard"]).pipe(
      Flag.withDescription("The owner's answer to the question that was shown"),
    ),
    tree: Flag.String("tree").pipe(
      Flag.withDescription("What was shown: 12 or more characters of its SHA"),
    ),
    comment: Flag.String("comment").pipe(
      Flag.withDescription("What to change (required for pushback)"),
      Flag.optional,
    ),
    json: jsonFlag,
  },
  ({ planId, question, port, tree, comment, json }) =>
    Effect.gen(function* () {
      const client = yield* clientHere;
      const other = yield* answerOnCloud(client, planId, {
        question,
        port,
        tree,
        ...(Option.isSome(comment) ? { comment: comment.value } : {}),
      });
      if (other !== undefined) {
        yield* client.say("計画は今、別の質問で止まっています。答えは送っていません。今の質問:");
        yield* showQuestion(other.state, other.instead, json);
        return yield* new DoWaitingHuman({ planId });
      }
      yield* client.say("答えを受け付けました。Mac を閉じても進みます");
      yield* receive(client, planId, json);
    }).pipe(Effect.withSpan("fcktory.cli.do.cloud.answer")),
).pipe(
  Command.withDescription(
    "Answer the question a plan on the cloud machine waits with, and wait on",
  ),
);

const cancelCommand = Command.make(
  "cancel",
  { planId: planIdArg, json: jsonFlag },
  ({ planId, json }) =>
    Effect.gen(function* () {
      const client = yield* clientHere;
      const { isCancelled, isOld, came } = yield* cancelOnCloud(client, planId);
      if (isCancelled && "report" in came) {
        yield* client.say(
          isOld
            ? "もう取り消し（破棄）されていました。ブランチはありません"
            : "取り消しました。ブランチは作っていません",
        );
        yield* Console.log(
          json
            ? shownJson({ planId, cancelled: true, already: isOld, ...came }, 2)
            : shownLines(came.report),
        );
        return;
      }
      yield* client.say(
        "stands" in came && came.stands.status === "waiting_human"
          ? `まだ取り消していません。計画は答えを待っています。取り消すなら、もう一度 \`fcktory do cloud cancel ${planId}\``
          : "取り消していません。その前に終わっていました",
      );
      yield* showCame(client, planId, came, json);
      return yield* new DoRunFailed({ planId });
    }).pipe(Effect.withSpan("fcktory.cli.do.cloud.cancel")),
).pipe(
  Command.withDescription(
    "Cancel a plan on the cloud machine, running or not (exit code 0 only when nothing of it goes on and no branch comes of it)",
  ),
);

const receiveCommand = Command.make(
  "receive",
  { planId: planIdArg, json: jsonFlag },
  ({ planId, json }) =>
    Effect.flatMap(clientHere, (client) => receive(client, planId, json)).pipe(
      Effect.withSpan("fcktory.cli.do.cloud.receive"),
    ),
).pipe(Command.withDescription("Wait for the report of a started plan and take it over"));

const statusCommand = Command.make(
  "status",
  { planId: planIdArg, json: jsonFlag },
  ({ planId, json }) =>
    Effect.gen(function* () {
      const client = yield* clientHere;
      const already = yield* savedReport(client.home, planId);
      if (already !== undefined) {
        const { status, received } = already;
        yield* Console.log(
          json
            ? shownJson({ planId, status, received }, 2)
            : `プラン ID: ${planId}\n状態: ${oneLine(status)}（${received ? "報告は受け取り済み" : "報告は保存済み。機械にはまだ伝わっていないので、もう一度 receive を"}）`,
        );
        return;
      }
      yield* showState(client, yield* stateOnCloud(client, planId), json);
    }).pipe(Effect.withSpan("fcktory.cli.do.cloud.status")),
).pipe(Command.withDescription("Show how a plan on the cloud machine stands"));

const freeCommand = Command.make(
  "free",
  {
    planId: planIdArg,
    confirmed: flag("confirmed", "Let go of them though the plan may still be going on"),
  },
  ({ planId, confirmed }) =>
    Effect.gen(function* () {
      if (!isCloudPlanId(planId)) return yield* refuse("計画の番号ではありません");
      const home = yield* resolveDoHome();
      const held = yield* heldThere(home, planId);
      if (held.length === 0) {
        yield* Console.log(`計画 ${planId} がクラウドの機械で使っているアカウントはありません`);
        return;
      }
      if (!confirmed)
        return yield* refuse(
          `計画 ${planId} が、クラウドの機械で ${held.map(oneLine).join("、")} を使っている記録があります。まだ動いているのに放すと、同じアカウントを両方で同時に使うことになります。\`fcktory do cloud status ${planId}\` か Google Cloud の画面で、動いていないことを確かめてから、--confirmed を付けてください`,
        );
      yield* letGo(home, planId);
      yield* Console.log(`放しました: ${held.map(oneLine).join("、")}`);
    }).pipe(Effect.withSpan("fcktory.cli.do.cloud.free")),
).pipe(
  Command.withDescription(
    "Let go of the accounts that a plan on the cloud machine is on record to use",
  ),
);

const deleteCommand = Command.make(
  "delete",
  {
    confirmed: flag("confirmed", "Really delete the machine, with its logins"),
    cancel: flag("cancel", "Let the machine take work again after a delete that was cut off"),
  },
  ({ confirmed, cancel }) =>
    Effect.gen(function* () {
      const client = yield* clientHere;
      if (confirmed && cancel) return yield* refuse("--confirmed と --cancel は一緒に使えません");
      yield* cancel ? cancelDelete(client) : confirmed ? deleteCloud(client) : lookAtDelete(client);
      yield* Console.log(
        cancel
          ? "クラウドの機械は、また仕事を受け付けます"
          : confirmed
            ? "クラウドの機械を消しました"
            : "受け取っていない計画はありません。機械をログインごと消すには --confirmed を付けてください",
      );
    }).pipe(Effect.withSpan("fcktory.cli.do.cloud.delete")),
).pipe(
  Command.withDescription("Delete the cloud machine, unless a plan on it was not received yet"),
);

export const cloudCommand = Command.make("cloud").pipe(
  Command.withDescription("Run a plan on the cloud machine"),
  Command.withSubcommands([
    planCommand,
    startCommand,
    answerCommand,
    cancelCommand,
    statusCommand,
    receiveCommand,
    showCommand,
    freeCommand,
    deleteCommand,
  ]),
);

const ANSWERS = [
  "plan",
  "begin",
  "answer",
  "cancel",
  "run",
  "state",
  "report",
  "received",
  "left",
] as const;

/** Says one line of JSON whatever happens, for accept.sh to pass on; `run` says how it goes. */
export const cloudSideCommand = Command.make(
  "cloud-side",
  {
    what: Argument.Literals("what", ANSWERS),
    planId: Argument.String("planId").pipe(Argument.withDefault("")),
    live: Argument.String("live").pipe(Argument.withDefault("no")),
    detail: Argument.String("detail").pipe(Argument.withDefault("")),
  },
  ({ what, planId, live: driven, detail }) =>
    Effect.gen(function* () {
      const root = process.env.FCKTORY_CLOUD_DIR;
      if (root === undefined || root === "") return yield* refuse("this is not the cloud machine");
      const side = { home: yield* resolveDoHome(), root };
      const live = driven === "yes";
      if (what === "run") {
        let said = 0;
        return yield* cloudRun(side, planId, (line) => {
          const text = shownJson(line);
          said += Buffer.byteLength(text);
          return said > MAX_SAID_BYTES ? Effect.void : Console.log(text);
        });
      }
      const answer = {
        plan: () => cloudPlan(side, planId, live, process.stdin),
        begin: () => cloudBegin(side, planId, live, detail === "yes"),
        answer: () => cloudAnswer(side, planId, live, process.stdin),
        cancel: () => cloudCancel(side, planId, live, detail === "again"),
        state: () => cloudState(side, planId, live),
        report: () => cloudReport(side, planId, live),
        received: () => cloudReceived(side, planId, live, detail),
        left: () => cloudLeft(side),
      }[what]();
      const reply = yield* answer.pipe(
        Effect.catch((error) => Effect.succeed({ failed: error.userMessage ?? error.message })),
      );
      yield* Console.log(JSON.stringify(reply));
    }).pipe(Effect.withSpan("fcktory.cli.do.cloud-side")),
).pipe(
  Command.withDescription("What the cloud machine runs to answer `do cloud` (not for people)"),
);
