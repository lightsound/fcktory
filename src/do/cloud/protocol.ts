import { createHash } from "node:crypto";
import { Effect, Schema, Struct } from "effect";
import type { CliError } from "effect/cli";
import { BUN_VERSION, refuse } from "../../spec/spec-parts.ts";
import { canonicalJson } from "../../ir/dsl.ts";
import { unhidden } from "../../surface/name.ts";
import { RepoSettingsSchema } from "../settings.ts";

/*
 * What the Mac and the cloud machine say to each other about a plan (docs/design/cloud-vm.md §3).
 * The Mac names the plan before it sends anything, so whatever is asked again names the same plan:
 * asked twice, the machine answers with what is already there.
 */

/** As `createPlanId` makes them: none is the beginning of another, for the names of the services. */
export const isCloudPlanId = (id: string): boolean => /^p-[0-9a-z]{1,16}-[0-9a-f]{6}$/.test(id);

/** What goes over at most: a request with its settings, and a report. */
export const MAX_ORDER_BYTES = 2 * 2 ** 20;
export const MAX_REPORT_BYTES = 4 * 2 ** 20;
/** One byte of a text is six in JSON at worst; a reply has a report and the summary of a plan. */
export const MAX_REPLY_BYTES = 6 * (MAX_REPORT_BYTES + 2 * MAX_ORDER_BYTES);

const PlanId = Schema.String.check(
  Schema.makeFilter((id) => (isCloudPlanId(id) ? undefined : "not the id of a plan")),
);
const Sha1 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

const ToolVersion = Schema.String.check(Schema.isPattern(BUN_VERSION));

/** The first line of what is sent for a plan; the base commit as a git pack comes after it. */
const PlanOrder = Schema.Struct({
  version: Schema.Literal(1),
  planId: PlanId,
  baseCommitSha: Sha1,
  /** The request as `do plan` reads it. */
  request: Schema.Unknown,
  /** What the owner set, for all repositories or this one, that means the same on both machines. */
  settings: Schema.Struct(
    Struct.omit(RepoSettingsSchema.fields, [
      "claude",
      "toolchain",
      "defaultFlow",
      "testsToolchainDigest",
    ]),
  ),
  /** What the owner's own table of tools is on this machine: the only ones a check may name. */
  tools: Schema.optional(
    Schema.Struct({
      node: Schema.optional(ToolVersion),
      bun: Schema.optional(ToolVersion),
      /** Those of them that what a check starts finds by name, too. */
      byName: Schema.Array(Schema.Literals(["node", "bun"])),
    }),
  ),
});
export type PlanOrder = typeof PlanOrder.Type;

/** Whether the run made a branch is said, and never left to be missed. */
export const Result = Schema.Union([
  /** `accept.sh bundle` sends the bundle; `treeSha` is what the run as a whole says it handed in. */
  Schema.Struct({ kind: Schema.Literal("branch"), bundleSha256: Sha256, treeSha: Sha1 }),
  Schema.Struct({ kind: Schema.Literal("none") }),
]);
export type Result = typeof Result.Type;

/** It becomes the name of a file here. */
const AccountName = Schema.String.check(Schema.isPattern(/^[\w.@+-]{1,80}$/));

const PlanState = Schema.Struct({
  planId: PlanId,
  runId: Schema.String,
  baseCommitSha: Sha1,
  /** What was asked for, as `orderDigest` has it: another order under the same id is refused. */
  orderDigest: Sha256,
  status: Schema.Literals([
    "planned",
    "running",
    "waiting_human",
    "suspended",
    "completed",
    "checks_failed",
    "failed",
  ]),
  detail: Schema.String,
  summary: Schema.String,
  askBeforeStart: Schema.Boolean,
  /** What its AIs may use; an older fcktory says nothing of it. */
  accounts: Schema.optional(Schema.Array(AccountName)),
  /** Whether a service on the machine drives it now. */
  live: Schema.Boolean,
  /** Its report, once there is nothing more to come. */
  reportSha256: Schema.optional(Sha256),
  /** What it made, once there is a report; an older fcktory says nothing of it. */
  result: Schema.optional(Result),
  received: Schema.Boolean,
  /** The end of what the last try said, when it ended without coming to an end of the run. */
  said: Schema.optional(Schema.String),
});
export type PlanState = typeof PlanState.Type;

/** What the owner is shown at most of a question, and of the change that it is about. */
export const MAX_QUESTION_BYTES = 128 * 2 ** 10;
export const MAX_DIFF_BYTES = 2 ** 20;
export const MAX_TOUCHED = 500;

const Port = Schema.Literals(["approve", "pushback", "discard"]);
export type Port = typeof Port.Type;
/** The question that comes after the run, of which there is one. */
export const EXIT = "exit";
const MAX_COMMENT_BYTES = 64 * 1024;
const MAX_EXIT_COMMENT_CHARS = 4_000;
/** What is wrong with the comment of an answer; after the run there is less room for it. */
export const commentProblem = (
  port: Port,
  comment: string | undefined,
  isExit: boolean,
): string | undefined => {
  if (port === "pushback" && (comment === undefined || comment.trim() === ""))
    return "--port pushback には --comment で修正内容を指定してください";
  if (comment === undefined) return undefined;
  if (new TextEncoder().encode(comment).byteLength > MAX_COMMENT_BYTES)
    return `--comment が長すぎます（UTF-8 で ${MAX_COMMENT_BYTES} バイト以内）`;
  if (isExit && comment.length > MAX_EXIT_COMMENT_CHARS)
    return `--comment は ${MAX_EXIT_COMMENT_CHARS} 文字以内にしてください`;
  return undefined;
};

const GateId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000));
/** Of a tree, or of the report of an investigation. */
const Subject = Schema.Union([Sha1, Sha256]);

/** What a run waits for the owner to say. AIs wrote much of it: it is shown, and never run. */
export const Question = Schema.Struct({
  /** No two questions of a plan have the same, so that an answer is to one of them. */
  gate: GateId,
  ports: Schema.Array(Port).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  treeSha: Subject,
  text: Schema.String,
  /** The places of `protectedPaths` that it touches: `more` when these are not all. */
  touched: Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_TOUCHED)),
  more: Schema.Boolean,
  diff: Schema.optional(Schema.Struct({ text: Schema.String, cut: Schema.Boolean })),
});
export type Question = typeof Question.Type;

export const Answer = Schema.Struct({
  version: Schema.Literal(1),
  planId: PlanId,
  gate: GateId,
  port: Port,
  treeSha: Subject,
  comment: Schema.optional(Schema.String),
});
export type Answer = typeof Answer.Type;

/** `closing` and `retired`: the machine takes nothing now; the same is to be asked again. */
const Reply = Schema.Union([
  Schema.Struct({ refused: Schema.Literals(["closing", "retired", "busy"]) }),
  Schema.Struct({ failed: Schema.String }),
  /** No plan came of what was asked, and nothing of it is left on the machine. */
  Schema.Struct({ notMade: Schema.String }),
  /** The answer to a question is not on the machine, and does nothing there. */
  Schema.Struct({ notTaken: Schema.String }),
  /** `live` as in the state of a plan: a service may drive what has no record that can be read. */
  Schema.Struct({ unknown: PlanId, live: Schema.optional(Schema.Boolean) }),
  Schema.Struct({
    state: PlanState,
    report: Schema.optional(Schema.String),
    /** Of a plan that waits for the owner; an older fcktory says nothing of it. */
    question: Schema.optional(Question),
    /** Of a plan that was to be cancelled: false when it had come to its own end before. */
    cancelled: Schema.optional(Schema.Boolean),
    /** It was cancelled, or discarded, before this was asked. */
    already: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    left: Schema.Array(Schema.Struct({ planId: Schema.String, status: Schema.String })),
  }),
]);
export type Reply = typeof Reply.Type;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
export const reportDigest = sha256;
export type Received = Pick<PlanState, "reportSha256" | "result">;
/** What the Mac says that it has, in one word. */
export const receiptOf = ({ reportSha256, result }: Received): string =>
  `${reportSha256}${result?.kind === "branch" ? `-${result.bundleSha256}` : ""}`;
export const orderDigest = (order: PlanOrder): string => sha256(canonicalJson(order));

const decoded = <A>(schema: Schema.Codec<A>, text: string, what: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => refuse(`${what}が JSON ではありません`),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })),
    Effect.mapError((error) =>
      "userMessage" in error
        ? error
        : refuse(`${what}の形が違います: ${error.message.split("\n").map(unhidden).join("\n")}`),
    ),
  );

export const decodeOrder = (text: string): Effect.Effect<PlanOrder, CliError.UserError> =>
  decoded(PlanOrder, text, "計画の依頼");
export const decodeAnswer = (text: string): Effect.Effect<Answer, CliError.UserError> =>
  decoded(Answer, text, "答え");
export const decodeReply = (text: string): Effect.Effect<Reply, CliError.UserError> =>
  decoded(Reply, text, "クラウドの機械の返事");
