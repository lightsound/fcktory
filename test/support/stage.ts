import { Context, Effect, Fiber, Layer, Queue } from "effect";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  PartDefect,
  ReviewedFiles,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { nodeKey } from "../../src/reducer/reduce-run.ts";
import type {
  ArtifactRef,
  DurableEvent,
  GateContext,
  FailureKind,
  QuotaObservation,
  Seg,
} from "../../src/schema/types.ts";
import { append, readRunEvents } from "../../src/store/events.ts";
import { seal, type Submission } from "../../src/store/executions.ts";
import { ENV } from "./hand-log.ts";
import type { Store } from "./harness.ts";
import { ReadSql } from "../../src/store/sql.ts";

/*
 * Parts for the real driver that do nothing until the test says so: each AI and check waits
 * for commands, so a test picks the order in which parts under way submit and end. A part
 * holds a "Box" for as long as it runs, so what is left open can be seen.
 */

type Command =
  | { readonly t: "submit"; readonly port: string; readonly output?: unknown }
  /** The report is a check's. */
  | { readonly t: "end"; readonly port: string; readonly report?: ArtifactRef }
  | { readonly t: "fail"; readonly failure: FailureKind; readonly detail?: string }
  | { readonly t: "activity" }
  /** Its CLI reports a window of its own account. */
  | {
      readonly t: "quota";
      readonly seen: Omit<QuotaObservation, "vendor" | "accountId" | "window">;
      /** "w", unless said. */
      readonly window?: string;
    }
  | { readonly t: "defect"; readonly detail?: string };

export interface Held {
  /** The node's id, with the keys of the map items around it: `m@k1`. */
  readonly name: string;
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
  readonly attempt: number;
  readonly execId: string | undefined;
  submitted: boolean;
}

const nameOf = (nodeId: string, scope: ReadonlyArray<Seg>) =>
  [nodeId, ...scope.flatMap((s) => (s.kind === "map" ? [s.key] : []))].join("@");

/** Lets everything that can go on without the clock or a command go on. */
export const settle = Effect.promise(async () => {
  for (let i = 0; i < 25; i += 1) await new Promise<void>((done) => setImmediate(done));
});

export const logOf = (runId = "r") =>
  Effect.gen(function* () {
    const all: Array<DurableEvent> = [];
    for (;;) {
      const page = yield* Effect.orDie(readRunEvents(runId, all.at(-1)?.seq ?? 0));
      if (page.length === 0) return all;
      all.push(...page);
    }
  });

export const makeStage = (
  options: {
    readonly keys?: ReadonlyArray<string>;
    /** The tree an AI leaves; the one it was given, unless said. */
    readonly tree?: (held: Held, input: string) => string;
    /** What finding a map's keys waits for. */
    readonly expanding?: Effect.Effect<void>;
    /** Which AIs run one at a time; none, unless said. */
    readonly lane?: AiExecutor["Service"]["lane"];
    /** How the run was started; simulated, unless said. */
    readonly mode?: "simulate" | "live";
    /**
     * The files of each tree, by path, for what reads them there; nothing reads any, unless said.
     * undefined: this time they cannot be read.
     */
    readonly files?: (treeSha: string) => Readonly<Record<string, string>> | undefined;
    /** The files that differ between two trees; nothing tells, unless said. */
    readonly changed?: (from: string, to: string) => ReadonlyArray<string>;
    /** How the Gates are answered, in turn; approved, unless said. */
    readonly gates?: ReadonlyArray<string>;
    /** What taking up a submission again waits for. */
    readonly sealing?: Effect.Effect<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const store = yield* Effect.context<Store>();
    const open = new Map<Held, Queue.Queue<Command>>();
    /** Every part called, in order; and what each submission was answered. */
    const called: Array<string> = [];
    const answers: Array<Submission> = [];
    /** What each AI was last started with. */
    const asked = new Map<string, Parameters<AiExecutor["Service"]["run"]>[0]>();
    const faults: Array<string> = [];
    /** The files that were read, of which tree. */
    const read: Array<{ readonly treeSha: string; readonly paths: ReadonlyArray<string> }> = [];
    /** What each Gate was told is missing, as it was shown. */
    const shown: Array<GateContext["missing"]> = [];
    /** What each Gate was told the councils found, as it was shown. */
    const shownFindings: Array<GateContext["findings"]> = [];
    /** What each seal taken up again was asked. */
    const sealed: Array<Parameters<AiExecutor["Service"]["seal"]>[0]> = [];
    /** What the maps' source was asked. */
    const expanded: Array<Parameters<MapSource["Service"]["keys"]>[0]> = [];

    const box = (
      req: {
        readonly node: { readonly id: string };
        readonly scope: ReadonlyArray<Seg>;
        readonly state: {
          readonly run: {
            readonly nodes: Readonly<Record<string, { readonly attempt: number | null }>>;
          };
        };
      },
      execId?: string,
    ) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          const held: Held = {
            name: nameOf(req.node.id, req.scope),
            nodeId: req.node.id,
            scope: req.scope,
            attempt: req.state.run.nodes[nodeKey(req.scope, req.node.id)]?.attempt ?? 1,
            execId,
            submitted: false,
          };
          const commands = yield* Queue.unbounded<Command>();
          if ([...open.keys()].some((h) => h.name === held.name)) {
            faults.push(`two Boxes of ${held.name}`);
          }
          open.set(held, commands);
          called.push(held.name);
          return { held, commands };
        }),
        ({ held }) => Effect.sync(() => open.delete(held)),
      );

    const parts = Layer.mergeAll(
      Layer.succeed(AiExecutor, {
        ...(options.lane === undefined ? {} : { lane: options.lane }),
        run: (req) =>
          Effect.scoped(
            Effect.gen(function* () {
              const { held, commands } = yield* box(req, req.execId);
              asked.set(held.name, req);
              for (;;) {
                const c = yield* Queue.take(commands);
                if (c.t === "defect") {
                  const { detail } = c;
                  return yield* new PartDefect({
                    reason: "broken",
                    ...(detail === undefined ? {} : { detail }),
                  });
                }
                if (c.t === "activity") yield* req.observe({ _tag: "activity", toolKind: "read" });
                if (c.t === "quota") {
                  const { vendor, accountId } = req.binding;
                  const observation = { vendor, accountId, window: c.window ?? "w", ...c.seen };
                  yield* req.observe({ _tag: "quota", observation });
                }
                if (c.t === "submit") {
                  held.submitted = true;
                  answers.push(yield* Effect.orDie(seal(req.execId, c.port, c.output ?? {})));
                }
                if (c.t === "end") {
                  const treeSha = options.tree?.(held, req.inputTreeSha) ?? req.inputTreeSha;
                  return { _tag: "submitted" as const, treeSha, tokens: 1, costUsd: 0 };
                }
                if (c.t === "fail") {
                  const { failure, detail } = c;
                  return {
                    _tag: "failed" as const,
                    failure,
                    ...(detail === undefined ? {} : { detail }),
                    tokens: 1,
                    costUsd: 0,
                  };
                }
              }
            }),
          ).pipe(Effect.provide(store)),
        // A submission a restart found: its tree is the one the AI would have left.
        seal: (req) =>
          Effect.sync(() => {
            sealed.push(req);
            called.push(`seal:${nameOf(req.node.id, req.scope)}`);
            const { attempt } = req.state.run.nodes[nodeKey(req.scope, req.node.id)]!;
            const held: Held = {
              name: "",
              nodeId: req.node.id,
              scope: req.scope,
              attempt: attempt!,
              execId: req.execId,
              submitted: true,
            };
            const treeSha = options.tree?.(held, req.inputTreeSha) ?? req.inputTreeSha;
            return { treeSha, tokens: 0, costUsd: 0 };
          }).pipe(Effect.tap(() => options.sealing ?? Effect.void)),
      }),
      Layer.succeed(ToolRunner, {
        fingerprint: Effect.succeed({
          toolchainDigest: ENV.toolchainDigest,
          depsDigest: ENV.depsDigest,
        }),
        check: (req) =>
          Effect.scoped(
            Effect.gen(function* () {
              const { commands } = yield* box(req);
              for (;;) {
                const c = yield* Queue.take(commands);
                if (c.t === "defect") {
                  const { detail } = c;
                  return yield* new PartDefect({
                    reason: "broken",
                    ...(detail === undefined ? {} : { detail }),
                  });
                }
                if (c.t === "end") {
                  const report = c.report === undefined ? {} : { report: c.report };
                  return { _tag: "exited" as const, port: c.port, ...report };
                }
                if (c.t === "fail") return { _tag: "failed" as const, failure: c.failure };
              }
            }),
          ),
      }),
      Layer.succeed(GateDesk, {
        present: ({ gateId, sourceTreeSha, policyDigest, state, missing, findings }) =>
          Effect.suspend(() => {
            shown.push(missing);
            shownFindings.push(findings);
            if (open.size > 0) faults.push("a Gate opened over open Boxes");
            const port = options.gates?.[shown.length - 1] ?? "approve";
            return append(state.run.runId, [
              {
                type: "gate.resolved",
                scope: state.run.gates[gateId]!.scope,
                nodeId: state.run.gates[gateId]!.nodeId!,
                data: {
                  gateId,
                  port,
                  ...(port === "approve"
                    ? {
                        attestation: {
                          kind: "human_approval",
                          gateId,
                          port,
                          sourceTreeSha,
                          policyDigest,
                        },
                      }
                    : {}),
                },
              } as Parameters<typeof append>[1][number],
            ]);
          }).pipe(Effect.orDie, Effect.asVoid, Effect.provide(store)),
      }),
      Layer.succeed(Shipper, { ship: () => Effect.succeed({ port: "shipped" as const }) }),
      Layer.succeed(MapSource, {
        keys: (req) => {
          expanded.push(req);
          return Effect.as(options.expanding ?? Effect.void, options.keys ?? ["k1", "k2"]);
        },
      }),
      options.files === undefined
        ? Layer.empty
        : Layer.succeed(ReviewedFiles, {
            ...(options.changed === undefined
              ? {}
              : {
                  changed: (from: string, to: string) =>
                    Effect.succeed(
                      options.changed!(from, to).map((path) => ({
                        path,
                        status: "modified" as const,
                      })),
                    ),
                }),
            read: (treeSha, paths) =>
              Effect.suspend(() => {
                read.push({ treeSha, paths });
                const files = options.files!(treeSha);
                if (files === undefined)
                  return Effect.fail(
                    new PartDefect({ reason: "no tree now", detail: "no tree now" }),
                  );
                return Effect.succeed(
                  new Map(
                    paths.flatMap((path): ReadonlyArray<[string, string]> =>
                      files[path] === undefined ? [] : [[path, files[path]]],
                    ),
                  ),
                );
              }),
          }),
      Layer.succeed(BrokerHost, {
        open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
      }),
      Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
    );

    /** A drive reads its record through WebCrypto, off the event loop, before it takes the lease. */
    const underWay = Effect.gen(function* () {
      const sql = yield* ReadSql;
      for (let i = 0; i < 2000; i += 1) {
        const rows = yield* Effect.orDie(sql`SELECT 1 FROM drive_leases WHERE expires_at > 0`);
        if (rows.length > 0) return;
        yield* Effect.promise(() => new Promise<void>((done) => setTimeout(done, 1)));
      }
    }).pipe(Effect.provide(store));

    const tell = (name: string, ...commands: ReadonlyArray<Command>) => {
      const found = [...open].find(([h]) => h.name === name);
      if (found === undefined) throw new Error(`${name} is not under way: ${names().join()}`);
      for (const c of commands) Queue.offerUnsafe(found[1], c);
    };
    const names = () => [...open.keys()].map((h) => h.name).toSorted();

    return {
      parts,
      open,
      names,
      called,
      answers,
      asked,
      faults,
      read,
      shown,
      shownFindings,
      sealed,
      expanded,
      tell,
      /** Ends a part on `port`; an AI submits it first, with `output` ({}, unless said). */
      end: (name: string, port?: string, output?: unknown) => {
        const held = [...open.keys()].find((h) => h.name === name);
        const ai = held?.execId !== undefined;
        const p = port ?? (ai ? "done" : "pass");
        const submits = ai && !held.submitted;
        tell(name, ...(submits ? [{ t: "submit", port: p, output } as const] : []), {
          t: "end",
          port: p,
        });
      },
      /** Drives run `runId` in a fiber of its own, and lets it get as far as it can. */
      drive: (moves?: "all" | "head", context: Context.Context<never> = Context.empty()) =>
        Effect.tap(
          Effect.forkChild(
            drive("r", options.mode ?? "simulate", moves).pipe(
              Effect.provide(parts),
              Effect.provide(context),
              Effect.provide(store),
              Effect.exit,
            ),
          ),
          // One that is over at once holds the lease no more.
          (fiber) => Effect.raceFirst(underWay, Fiber.await(fiber)).pipe(Effect.andThen(settle)),
        ),
    };
  });

/** The fiber's result, or "stuck" when it does not end without the clock or a command. */
export const ended = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    yield* settle;
    const exit = fiber.pollUnsafe();
    return exit === undefined ? ("stuck" as const) : yield* exit;
  });
