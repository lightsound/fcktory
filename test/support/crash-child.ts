import { Effect, Fiber, Layer } from "effect";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drive } from "../../src/engine/drive.ts";
import { Controller, MapSource, Secrets } from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { readRunEvents } from "../../src/store/events.ts";
import { WriteSql } from "../../src/store/sql.ts";
import { compileGraph, map, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as sqlLayer } from "../../src/store/sql.ts";
import { instrument } from "./harness.ts";
import { scriptedParts } from "./scripted.ts";
import { customAi, customTool, NON_ANTHROPIC_CAST, STRICT_OBJ } from "./sim-plans.ts";

/*
 * A control process the crash test (test/engine/crash.test.ts) starts and kills: it opens
 * the run's SQLite file, starts the run through the one entry if it has no log, and drives
 * it with the simulator's script parts. With a kill count it sends itself SIGKILL at that
 * cut (see main), so the next process finds the log cut where a write ended. Every AI that
 * really starts is noted in `<db>.launches`, with its execId. Run as
 * `node crash-child.ts <db> <runId> <killAfter|-1> [pipeline]`.
 */

export const CRASH_CHILD = fileURLToPath(import.meta.url);

/** The default length: a slow, instrumented process still renews in time. */
const CRASH_LEASE_MS = 30_000;

type AiDef = Extract<StepDef, { readonly kind: "ai" }>;

const gate = step({
  kind: "gate",
  id: "review",
  label: "review",
  station: "control_tower",
  portJsonSchemas: { approve: STRICT_OBJ },
});
const ship = step({
  kind: "ship",
  id: "ship",
  label: "ship",
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: ["chk"],
  portJsonSchemas: { shipped: STRICT_OBJ, conflict: STRICT_OBJ, blocked: STRICT_OBJ },
});
const once = { retry: { max: 1, on: ["lease_lost"] } } as const;
const ai = (id: string, more: Partial<AiDef> = {}) =>
  step({ ...(customAi(id, "@codex_dev") as AiDef), workspace: "readonly", ...more });

/** An AI that writes (and may be cut off, retried once), a check, a Gate and a ship. */
const LINE: Flow = seq(
  step({
    ...(customAi("impl", "@codex_dev") as AiDef),
    retry: { max: 1, on: ["lease_lost"] },
  }),
  step(customTool("check", "chk")),
  gate,
  ship,
);

/**
 * Branches side by side (M4-1b-3). In `any`, w wins over l, which never ends by itself, and
 * the run's end stops the shadow t; in `all`, a and b2 are retried once and c is not.
 */
const PIPELINES: Readonly<
  Record<string, { readonly flow: Flow; readonly lingers?: ReadonlyArray<string> }>
> = {
  line: { flow: LINE },
  any: {
    flow: seq(
      par({ w: ai("w", once), l: ai("l"), s: shadow(ai("s")) }, { id: "P", join: "any" }),
      gate,
      par({ y: ai("y", once), t: shadow(ai("t")) }, { id: "Q", join: "all" }),
    ),
    lingers: ["l", "t"],
  },
  all: {
    flow: seq(
      par(
        {
          a: ai("a", { ...once, workspace: "write_exclusive" }),
          b: seq(step(customTool("b1", "chk-b")), ai("b2", once)),
          c: ai("c"),
        },
        { id: "P", join: "all" },
      ),
      step(customTool("check", "chk")),
      gate,
      ship,
    ),
  },
  map: {
    flow: seq(
      map({ sourceId: "changed_files" }, seq(ai("m", once), step(customTool("each", "chk-m"))), {
        id: "M",
        keySelectorId: "path",
        maxItems: 3,
        maxConcurrent: 2,
      }),
      step(customTool("check", "chk")),
      gate,
      ship,
    ),
  },
};

const main = (filename: string, runId: string, killAfter: number, pipeline: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      // A cut is one of two points, both reached in this fiber so the kill is exact:
      // - an append about to commit (its last statement updates the runs row), so the log
      //   holds every earlier commit and none of this one; a check's result, proof and
      //   completion are one transaction of three appends, so three cuts share a point;
      // - an execution's row about to be written (the AI is claimed, its row not yet there);
      // - an execution's row just opened (no event marks it): the run's Secrets are asked
      //   right after it, while the AI's row is running.
      let cuts = 0;
      const cut = Effect.sync(() => {
        cuts += 1;
        if (killAfter >= 0 && cuts >= killAfter) process.kill(process.pid, "SIGKILL");
      });
      const { context: counted } = instrument(WriteSql, yield* WriteSql, (sql) =>
        sql.startsWith("UPDATE runs SET last_seq") || sql.startsWith("INSERT INTO executions")
          ? cut
          : Effect.void,
      );
      return yield* run(filename, runId, cut, pipeline).pipe(Effect.provide(counted));
    }),
  ).pipe(Effect.provide(Layer.merge(sqlLayer(filename), bellsLayer)));

const run = (filename: string, runId: string, cut: Effect.Effect<void>, pipeline: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { flow, lingers = [] } = PIPELINES[pipeline]!;
      const ir = yield* Effect.orDie(compileGraph(flow));
      const policy = { visibility: "private" as const };
      const script = yield* scriptedParts(runId, ir, policy, {
        lingers,
        launched: (nodeId, execId) =>
          appendFileSync(`${filename}.launches`, `${nodeId} ${execId}\n`),
      });
      // Each process is a controller of its own, with a random id as in production (lease
      // audit N1). The test lets a killed one's lease expire before the next starts.
      const parts = Layer.mergeAll(
        Layer.succeed(Controller, { id: `ctl-${randomUUID()}`, leaseMs: CRASH_LEASE_MS }),
        script,
        // Another process would find other files: only the log says what the items are.
        Layer.succeed(MapSource, {
          keys: () =>
            Effect.sync(() => {
              appendFileSync(`${filename}.asked`, `${process.pid}\n`);
              return ["c", "a", "b"].map((name) => `${name}-${process.pid}`);
            }),
        }),
        Layer.succeed(Secrets, {
          capability: (execId) => cut.pipe(Effect.as(`cap-${execId.length}`)),
        }),
      );
      const [first] = yield* Effect.orDie(readRunEvents(runId, 0));
      if (first === undefined) {
        yield* startRun({
          runId,
          graph: ir,
          cast: NON_ANTHROPIC_CAST,
          policy,
          mode: "simulate",
          env: { baseTreeSha: "base-tree-0", toolchainDigest: "vp-1.10.0", depsDigest: "deps-v1" },
        });
      }
      const end = yield* drive(runId, "simulate").pipe(Effect.provide(parts));
      return end.run.status;
    }),
  );

if (process.argv[1] === CRASH_CHILD) {
  const [filename, runId, killAfter, pipeline = "line"] = process.argv.slice(2);
  const fiber = Effect.runFork(main(filename!, runId!, Number(killAfter), pipeline));
  Effect.runPromise(Fiber.join(fiber)).then(
    (status) => {
      process.stdout.write(`${status}\n`);
    },
    (error: unknown) => {
      process.stderr.write(`${String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
