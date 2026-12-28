import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { Console, Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { executeLiveRun } from "../run/execute.ts";
import { RunSuspended } from "../run/quota.ts";
import { ownerToken, parseListen, readRunSpec, type RunSpecInput } from "../run/run-spec.ts";
import { checkLease, checkReserve, checkRunId, refuse } from "../spec/spec-parts.ts";
import { sayText } from "../surface/held.ts";
import { DEFAULT_STATE_DIR, machineFlags, optional } from "./machine.ts";

/*
 * `fcktory run` (docs/design/m2-contract.md §18): starts a run from a spec file, or takes
 * one back with --resume, and drives it on the real parts; with --listen it serves the
 * run's SSE, snapshot, cancel and Gate answers on the same store meanwhile, and waits at an
 * open Gate for its answer. A --resume may take the spec too: only its toolchain, lockfile
 * and claude options are used then (the run's record decides the rest). SIGINT and SIGTERM close the scope: server, sweeper, boxes and
 * the lease. It exits with 75 when a quota stopped the run, which --resume takes on. Every line
 * it prints is one JSON object with --json.
 */

const flags = {
  ...machineFlags,
  spec: optional(
    "spec",
    "The run's spec file (JSON: flow, cast, policy, repo or baseTreeSha, instructions)",
  ),
  review: optional(
    "review",
    "A file of review settings (JSON: reviewers, verify, stopWhenUnchanged, preexisting), for a spec without any",
  ),
  resume: optional(
    "resume",
    "Take back the unfinished run with this id (with --spec: its toolchain, claude and ship)",
  ),
  runId: optional("run-id", "The new run's id (default run-<time>-<random>)"),
  listen: optional("listen", "Serve the HTTP/SSE API on host:port (token from FCK_OWNER_TOKEN)"),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print one JSON object per line"),
    Flag.withDefault(false),
  ),
};

type Flags = {
  readonly [K in keyof typeof flags]: (typeof flags)[K] extends Flag.Flag<infer A> ? A : never;
};

const handler = (f: Flags) =>
  Effect.gen(function* () {
    if (Option.isNone(f.spec) && Option.isNone(f.resume)) {
      return yield* refuse("fcktory run needs --spec or --resume");
    }
    if (Option.isSome(f.runId) && Option.isSome(f.resume)) {
      return yield* refuse("--run-id names a new run and --resume an existing one: not both");
    }
    if (Option.isSome(f.review) && Option.isNone(f.spec)) {
      return yield* refuse("--review goes with the --spec whose flow it is for");
    }
    yield* checkReserve(f.reserve);
    yield* checkLease(f.leaseMs);
    const runId = yield* checkRunId(
      Option.isSome(f.resume)
        ? f.resume.value
        : Option.getOrElse(
            f.runId,
            () => `run-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
          ),
      Option.isSome(f.resume) ? "--resume" : "--run-id",
    );
    const listen = Option.isSome(f.listen)
      ? { ...(yield* parseListen(f.listen.value)), token: yield* ownerToken }
      : undefined;
    const spec: RunSpecInput | undefined = Option.isSome(f.spec)
      ? yield* readRunSpec(f.spec.value, Option.getOrUndefined(f.review))
      : undefined;
    const stateDir = f.stateDir === DEFAULT_STATE_DIR ? undefined : resolve(f.stateDir);
    const say = (line: Record<string, unknown>) => {
      const text = f.json ? JSON.stringify(line) : sayText(line, stateDir);
      return text === "" ? Effect.void : Console.log(text);
    };
    const { status } = yield* executeLiveRun({
      machine: f,
      runId,
      ...(spec === undefined ? {} : { spec }),
      resume: Option.isSome(f.resume),
      ...(listen === undefined ? {} : { listen }),
      say,
    });
    if (status === "failed") return yield* refuse(`run ${runId} failed`);
    if (status === "suspended") return yield* new RunSuspended({ runId });
  }).pipe(Effect.withSpan("fcktory.cli.run"));

export const runCommand = Command.make("run", flags, handler).pipe(
  Command.withDescription(
    "Run a spec live (claude, codex or agy in a sandbox), or --resume one, with optional SSE; exits 75 when a quota stopped it and --resume can go on",
  ),
);
