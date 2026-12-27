import { SqliteClient } from "@effect/sql-sqlite-node";
import { Console, Effect, FileSystem, Layer, Option, Path } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Reactivity } from "effect/reactivity";
import { captureRunToDirectory, type CaptureError, verifyCaptureFile } from "../capture/capture.ts";
import { oneLine, shownJson, unhidden } from "../surface/name.ts";
import { ReadSql } from "../store/sql.ts";
import { checkRunId, refuse } from "../spec/spec-parts.ts";

const opt = (name: string, desc: string) =>
  Flag.String(name).pipe(Flag.withDescription(desc), Flag.optional);
const bool = (name: string, desc: string, def: boolean) =>
  Flag.Boolean(name).pipe(Flag.withDescription(desc), Flag.withDefault(def));
const jsonFlag = bool("json", "Emit machine-readable JSON output", false);

export const readOnlySqlLayer = (filename: string) =>
  Layer.effect(
    ReadSql,
    Effect.gen(function* () {
      const read = yield* SqliteClient.make({ filename, readonly: true });
      yield* read.unsafe("PRAGMA busy_timeout = 5000");
      return read;
    }),
  ).pipe(Layer.provide(Reactivity.layer));

export const requireDbFile = (stateDir: string, db: Option.Option<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.resolve(
      Option.getOrElse(db, () => path.join(path.resolve(stateDir), "control", "factory.db")),
    );
    const stat = yield* fs
      .stat(dbPath)
      .pipe(
        Effect.mapError((c) =>
          refuse(`database not found at ${dbPath} (pass --state-dir or --db)`, c),
        ),
      );
    if (stat.type !== "File")
      return yield* refuse(`database path is not a regular file: ${dbPath}`);
    return dbPath;
  });

export const checkExplicitCaseId = (id: string, flag = "--case-id") =>
  id.length >= 1 &&
  id.length <= 200 &&
  id !== "." &&
  id !== ".." &&
  !id.includes("/") &&
  !id.includes("\\") &&
  Array.from(id, (ch) => ch.charCodeAt(0)).every((c) => c >= 0x20 && c !== 0x7f)
    ? Effect.succeed(id)
    : Effect.fail(
        refuse(
          `${flag}: invalid case id '${id}' (1-200 chars, no path separators or control chars)`,
        ),
      );

export const mapCaptureError = (err: CaptureError) =>
  refuse(oneLine(`${err.kind}: ${err.message}`), err);
const printKv = (obj: Readonly<Record<string, unknown>>, json: boolean) =>
  Console.log(
    json
      ? shownJson(obj, 2)
      : Object.entries(obj)
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.length : unhidden(String(v))}`)
          .join("\n"),
  );

const verifyCommand = Command.make(
  "verify",
  {
    caseJsonPath: Argument.String("caseJsonPath").pipe(
      Argument.withDescription("Path to a captured case.json file"),
    ),
    json: jsonFlag,
  },
  ({ caseJsonPath, json }) =>
    Effect.gen(function* () {
      yield* printKv(
        yield* verifyCaptureFile(caseJsonPath).pipe(Effect.mapError(mapCaptureError)),
        json,
      );
    }).pipe(Effect.withSpan("fcktory.cli.capture.verify")),
).pipe(Command.withDescription("Verify integrity of a captured case.json and its trees.bundle"));

export const captureCommand = Command.make(
  "capture",
  {
    runId: Argument.String("runId").pipe(Argument.withDescription("Run ID to capture")),
    stateDir: opt(
      "state-dir",
      "State directory holding control/factory.db and control/trees.git (default .fcktory)",
    ),
    db: opt("db", "SQLite database path (default <state-dir>/control/factory.db)"),
    treesDir: opt(
      "trees-dir",
      "Bare Git tree store path (default <state-dir>/control/trees.git, or next to --db)",
    ),
    out: opt("out", "Output directory for case.json (default <state-dir>/captures/<caseId>)"),
    caseId: opt("case-id", "Explicit regression case ID (default case-<runId>)"),
    bundle: bool(
      "bundle",
      "Export a portable git bundle when trees.git has baseTreeSha (--no-bundle to skip)",
      true,
    ),
    allowRaw: bool(
      "allow-raw",
      "Keep unredacted instructions and comments instead of redacting secrets",
      false,
    ),
    gitTimeoutMs: Flag.Int("git-timeout-ms").pipe(
      Flag.withDescription("Timeout in ms for git bundle creation (default 120000)"),
      Flag.withDefault(120_000),
    ),
    json: jsonFlag,
  },
  (f) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const runId = yield* checkRunId(f.runId, "runId");
        const caseId = Option.isSome(f.caseId)
          ? yield* checkExplicitCaseId(f.caseId.value)
          : `case-${runId}`;
        if (!Number.isSafeInteger(f.gitTimeoutMs) || f.gitTimeoutMs < 1_000) {
          return yield* refuse(
            `--git-timeout-ms must be an integer >= 1000, not ${f.gitTimeoutMs}`,
          );
        }
        const stateDir = Option.getOrElse(f.stateDir, () => ".fcktory");
        const dbPath = yield* requireDbFile(stateDir, f.db);
        const stateTrees = path.join(path.resolve(stateDir), "control", "trees.git");
        const treesDir = yield* Option.match(f.treesDir, {
          onSome: (dir) => Effect.succeed(dir),
          onNone: () =>
            Option.isSome(f.stateDir) || Option.isNone(f.db)
              ? Effect.succeed(stateTrees)
              : Effect.gen(function* () {
                  const sibling = path.join(path.dirname(dbPath), "trees.git");
                  if (yield* fs.exists(sibling).pipe(Effect.catch(() => Effect.succeed(false)))) {
                    return sibling;
                  }
                  if (
                    yield* fs.exists(stateTrees).pipe(Effect.catch(() => Effect.succeed(false)))
                  ) {
                    return stateTrees;
                  }
                  return sibling;
                }),
        });
        const result = yield* captureRunToDirectory({
          runId,
          outDir: Option.getOrElse(f.out, () =>
            path.join(path.resolve(stateDir), "captures", caseId),
          ),
          treesDir,
          treesDirExplicit: Option.isSome(f.treesDir),
          caseId,
          bundle: f.bundle,
          allowRaw: f.allowRaw,
          gitTimeoutMs: f.gitTimeoutMs,
        }).pipe(
          Effect.provide(readOnlySqlLayer(dbPath)),
          Effect.mapError((err) =>
            err._tag === "CaptureError"
              ? mapCaptureError(err)
              : refuse(`failed to read run '${runId}' from ${dbPath}`, err),
          ),
        );
        for (const w of result.warnings) yield* Console.error(`warning: ${w}`);
        yield* printKv(
          {
            caseId: result.captureCase.caseId,
            sourceRunId: result.captureCase.sourceRunId,
            classification: result.captureCase.classification,
            redacted: result.captureCase.redacted,
            caseFile: result.caseFile,
            ...(result.bundlePath !== undefined ? { bundlePath: result.bundlePath } : {}),
            pinRefs: result.captureCase.pinRefs,
            ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
            integritySha256: result.captureCase.integritySha256,
          },
          f.json,
        );
      }),
    ).pipe(Effect.withSpan("fcktory.cli.capture")),
).pipe(
  Command.withDescription(
    "Capture a failed or human-overruled Run into a portable regression fixture",
  ),
  Command.withSubcommands([verifyCommand]),
);
