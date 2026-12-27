import { Console, Effect, FileSystem, Layer, Option, Path } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import {
  referenceCast,
  referencePipeline,
  referenceRepoPolicy,
  simulatePipeline,
} from "../engine/simulate.ts";
import { doctor } from "../ir/doctor.ts";
import { compileGraph } from "../ir/dsl.ts";
import type { RepoPolicy } from "../ir/types.ts";
import { bellsLayer } from "../store/events.ts";
import { layer as storeLayer } from "../store/sql.ts";
import { captureCommand } from "./capture.ts";
import { doCommand } from "./do.ts";
import { replayCommand } from "./replay.ts";
import { gateCommand } from "./gate.ts";
import { runCommand } from "./run.ts";
import { uiCommand } from "./ui.ts";

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit machine-readable JSON output"),
  Flag.withDefault(false),
);

const publicFlag = Flag.Boolean("public").pipe(
  Flag.withDescription("Check Cast against a public repository policy"),
  Flag.withDefault(false),
);

const dbFlag = Flag.String("db").pipe(
  Flag.withDescription("Path to SQLite database file (defaults to a temporary file)"),
  Flag.optional,
);

const runIdFlag = Flag.String("run-id").pipe(
  Flag.withDescription("Explicit Run ID for the simulation (defaults to a unique ULID)"),
  Flag.optional,
);

const planCommand = Command.make("plan", { json: jsonFlag }, ({ json }) =>
  Effect.gen(function* () {
    const ir = yield* Effect.orDie(compileGraph(referencePipeline));
    if (json) {
      yield* Console.log(JSON.stringify(ir, null, 2));
      return;
    }
    yield* Console.log(
      [
        `entry: ${ir.entryNodeIds.join(", ")}`,
        `nodes: ${Object.keys(ir.nodes).length}`,
        `edges: ${ir.edges.length}`,
        `loops: ${Object.keys(ir.loops).length}`,
        `pars: ${Object.keys(ir.pars).length}`,
        `maps: ${Object.keys(ir.maps).length}`,
        `digest: ${ir.graphDigest}`,
      ].join("\n"),
    );
  }).pipe(Effect.withSpan("fcktory.cli.plan")),
).pipe(Command.withDescription("Compile the pipeline DSL into pure JSON GraphIR"));

const doctorCommand = Command.make(
  "doctor",
  { json: jsonFlag, isPublic: publicFlag },
  ({ json, isPublic }) =>
    Effect.gen(function* () {
      const ir = yield* Effect.orDie(compileGraph(referencePipeline));
      const policy: RepoPolicy = isPublic ? { visibility: "public" } : referenceRepoPolicy;
      const diagnostics = doctor(ir, referenceCast, policy);
      const ok = diagnostics.length === 0;
      if (json) {
        yield* Console.log(JSON.stringify({ ok, diagnostics }, null, 2));
      } else if (ok) {
        yield* Console.log(`doctor: OK (${Object.keys(ir.nodes).length} nodes, 0 diagnostics)`);
      } else {
        yield* Console.error(diagnostics.map((d) => `[${d.code}] ${d.message}`).join("\n"));
      }
      return diagnostics;
    }).pipe(
      Effect.flatMap((diagnostics) =>
        diagnostics.length === 0
          ? Effect.void
          : Effect.fail(
              new CliError.UserError({
                cause: diagnostics,
                userMessage: `doctor found ${diagnostics.length} diagnostic(s)`,
              }),
            ),
      ),
      Effect.withSpan("fcktory.cli.doctor"),
    ),
).pipe(Command.withDescription("Statically analyze GraphIR, Cast, and RepoPolicy"));

const simulateCommand = Command.make(
  "simulate",
  { json: jsonFlag, db: dbFlag, runId: runIdFlag },
  ({ json, db, runId }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const dbPath = yield* Option.match(db, {
          onSome: (file) => Effect.succeed(file),
          onNone: () =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const dir = yield* fs.makeTempDirectoryScoped();
              return path.join(dir, "factory.db");
            }),
        });
        const report = yield* simulatePipeline(
          Option.isSome(runId) ? { runId: runId.value } : {},
        ).pipe(
          Effect.provide(Layer.merge(storeLayer(dbPath), bellsLayer)),
          Effect.mapError((err) => new CliError.UserError({ cause: err })),
        );
        if (json) {
          yield* Console.log(JSON.stringify(report, null, 2));
        } else {
          yield* Console.log(
            [
              `runId: ${report.runId}`,
              `status: ${report.finalStatus}`,
              `shipPort: ${report.shipPort}`,
              `asOfSeq: ${report.asOfSeq}`,
              `sseMatchesSnapshot: ${report.sseMatchesSnapshot}`,
              `supersededNodes: ${report.supersededNodeCount}`,
              `supersededGates: ${report.supersededGateCount}`,
              `attestations: ${report.attestations.length}`,
            ].join("\n"),
          );
        }
      }),
    ).pipe(Effect.withSpan("fcktory.cli.simulate")),
).pipe(
  Command.withDescription("Run deterministic zero-token pipeline simulation over SQLite & SSE"),
);

const fcktoryCommand = Command.make("fcktory").pipe(
  Command.withDescription("Next-generation custom pipeline & headless software factory"),
  Command.withSubcommands([
    planCommand,
    doctorCommand,
    simulateCommand,
    runCommand,
    gateCommand,
    captureCommand,
    replayCommand,
    doCommand,
    uiCommand,
  ]),
);

/** Executes the `fcktory` CLI with explicit argument tokens. */
export const runCli = (args: ReadonlyArray<string>) =>
  Command.runWith(fcktoryCommand, { version: "0.0.0" })(args);
