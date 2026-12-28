import { randomUUID } from "node:crypto";
import { readOnlySqlLayer } from "../run/read-sql.ts";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { canonicalJson } from "../ir/dsl.ts";
import type { DurableEvent, RunHeld } from "../schema/types.ts";
import { ReadSql } from "../store/sql.ts";
import {
  createFactoryHttpClient,
  type FactoryHttpClient,
  type SurfaceHttpError,
} from "../surface/http.ts";
import { findingsBrief, toldAt } from "../surface/findings.ts";
import { heldLines, missingCount } from "../surface/held.ts";
import { inline, unhidden } from "../surface/name.ts";
import { stopsOf } from "../surface/stops.ts";
import {
  formatGateCard,
  type GateCard,
  isGateView,
  isRecord,
  isRunHeld,
} from "../surface/types.ts";
import {
  answerOffline,
  DEFAULT_MAX_DIFF_BYTES,
  loadLocalGateCard,
  lookupGate,
  MAX_DIFF_BYTES_CAP,
  readGateMeta,
  readLog,
  toGateCard,
  untilGate,
} from "../run/gate-local.ts";
import { checkRunId, refuse } from "../spec/spec-parts.ts";

const MAX_COMMENT_BYTES = 64 * 1024;
const HEADER_TOKEN = /^[!-~]{1,256}$/;
const opt = (name: string, desc: string) =>
  Flag.String(name).pipe(Flag.withDescription(desc), Flag.optional);
const stateDirFlag = opt(
  "state-dir",
  "State directory holding control/factory.db (default .fcktory)",
);
const dbFlag = opt("db", "SQLite database path (default <state-dir>/control/factory.db)");
const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit machine-readable JSON output"),
  Flag.withDefault(false),
);
const urlFlag = opt("url", "FactoryApi base URL (uses FCK_OWNER_TOKEN from environment)");
const gateIdArg = Argument.String("gateId").pipe(Argument.withDescription("Gate ID"));

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
};

const checkNonEmpty = (value: string, label: string) =>
  value.length > 0 && !hasControlChar(value)
    ? Effect.succeed(value)
    : Effect.fail(refuse(`${label} must be a non-empty string without control characters`));

const checkGateId = (value: string) =>
  value.length > 0 && value !== "." && value !== ".." && !hasControlChar(value)
    ? Effect.succeed(value)
    : Effect.fail(
        refuse("gateId must be a non-empty identifier without '.'/'..' or control characters"),
      );

const optNonEmpty = (value: Option.Option<string>, label: string) =>
  Option.isSome(value) ? checkNonEmpty(value.value, label) : Effect.succeed(undefined);

const requireDbFile = (stateDir: Option.Option<string>, db: Option.Option<string>) => {
  const dir = Option.getOrElse(stateDir, () => ".fcktory");
  const dbPath = resolve(Option.getOrElse(db, () => join(resolve(dir), "control", "factory.db")));
  return Effect.try({
    try: () => {
      if (!statSync(dbPath).isFile()) throw new Error("not a regular file");
      return dbPath;
    },
    catch: (cause) => refuse(`database not found at ${dbPath} (pass --state-dir or --db)`, cause),
  });
};

const urlOwnerToken = Effect.suspend(() => {
  const token = process.env.FCK_OWNER_TOKEN;
  return token !== undefined && /^[!-~]{16,}$/.test(token)
    ? Effect.succeed(token)
    : Effect.fail(
        refuse(
          "--url needs FCK_OWNER_TOKEN in the environment (16+ printable ASCII chars, no spaces)",
        ),
      );
});

const httpClientFor = (
  baseUrl: string,
): Effect.Effect<FactoryHttpClient, ReturnType<typeof refuse>> =>
  Effect.gen(function* () {
    const token = yield* urlOwnerToken;
    const warnings: Array<string> = [];
    const client = yield* createFactoryHttpClient({
      baseUrl,
      token,
      onWarning: (msg) => warnings.push(msg),
    }).pipe(Effect.mapError((err) => refuse(err.message, err)));
    for (const w of warnings) yield* Console.error(w);
    return client;
  });

const mapHttpError = (err: SurfaceHttpError) =>
  refuse(`FactoryApi request failed (${err.code}): ${err.message}`, err);

/**
 * Whether `log` is the server's own up to the Gate, event by event: a database of another run
 * under the same name would put its words beside the server's Gate. A server that does not say
 * leaves it unknown, which is no.
 */
const isSameLog = (
  client: FactoryHttpClient,
  runId: string,
  gateId: string,
  asOfSeq: number,
  log: ReadonlyArray<DurableEvent>,
) => {
  const end = log.findIndex((e) => e.type === "gate.opened" && e.data.gateId === gateId) + 1;
  // One longer than the server's is another, and the server would never send the rest.
  if (end === 0 || end > asOfSeq) return Effect.succeed(false);
  return client.fetchLog(runId, end).pipe(
    Effect.map((theirs) => canonicalJson(theirs) === canonicalJson(log.slice(0, end))),
    Effect.timeout("20 seconds"),
    Effect.orElseSucceed(() => false),
  );
};

const listCommand = Command.make(
  "list",
  {
    stateDir: stateDirFlag,
    db: dbFlag,
    runId: opt("run-id", "Filter gates to one Run ID"),
    all: Flag.Boolean("all").pipe(
      Flag.withDescription("Include resolved, cancelled, and superseded gates"),
      Flag.withDefault(false),
    ),
    json: jsonFlag,
  },
  ({ stateDir, db, runId, all, json }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const filterRunId = Option.isSome(runId)
          ? yield* checkRunId(runId.value, "--run-id")
          : undefined;
        const dbPath = yield* requireDbFile(stateDir, db);
        const rows = yield* ReadSql.use((sql) =>
          filterRunId === undefined
            ? sql<{ state: string }>`SELECT reduced_state_json AS state FROM runs ORDER BY run_id`
            : sql<{ state: string }>`
                SELECT reduced_state_json AS state FROM runs WHERE run_id = ${filterRunId}`,
        ).pipe(
          Effect.provide(readOnlySqlLayer(dbPath)),
          Effect.mapError((err) => refuse(`failed to read gates from ${dbPath}`, err)),
        );
        const { gates, held } = yield* Effect.try({
          try: () => {
            const held: Array<{ readonly runId: string } & RunHeld> = [];
            const gates = rows.flatMap((row) => {
              const parsed: unknown = JSON.parse(row.state);
              if (!isRecord(parsed) || typeof parsed.runId !== "string" || !isRecord(parsed.gates))
                throw new Error("malformed run snapshot");
              // Nothing here is for a human to do: a replay takes no answer (m4-council-replay.md §4).
              if (parsed.replay !== undefined) return [];
              const runIdVal = parsed.runId;
              if (parsed.held !== undefined) {
                if (!isRunHeld(parsed.held)) throw new Error("malformed held parts");
                held.push({ runId: runIdVal, ...parsed.held });
              }
              return Object.entries(parsed.gates).flatMap(([gateId, g]) => {
                if (!isGateView(g)) throw new Error(`malformed gate '${gateId}'`);
                if (!all && g.status !== "open") return [];
                return [
                  {
                    runId: runIdVal,
                    gateId,
                    nodeId: g.nodeId,
                    status: g.status,
                    sharedVendors: g.sharedVendors ?? [],
                    ...(g.missing === undefined ? {} : { missing: g.missing }),
                    ...(g.findings === undefined ? {} : { findings: g.findings }),
                    riskTier: g.risk?.tier ?? null,
                    sourceTreeSha: g.sourceTreeSha ?? null,
                    previousApprovedTreeSha: g.previousApprovedTreeSha ?? null,
                    port: g.port,
                    selectedKey: g.selectedKey,
                  },
                ];
              });
            });
            return { gates, held };
          },
          catch: (err) => refuse(`failed to parse gates from ${dbPath}`, err),
        });
        if (json)
          return yield* Console.log(
            JSON.stringify({ gates, ...(held.length === 0 ? {} : { held }) }, null, 2),
          );
        if (gates.length === 0) yield* Console.log(all ? "No gates found." : "No open gates.");
        for (const g of gates) {
          yield* Console.log(
            [
              `run=${g.runId}`,
              `gate=${inline(g.gateId)}`,
              `node=${g.nodeId === null ? "-" : inline(g.nodeId)}`,
              `status=${g.status}`,
              ...(g.sharedVendors.length > 0 ? [`sharedVendors=${g.sharedVendors.join(",")}`] : []),
              ...(g.missing === undefined ? [] : [`missing=${missingCount(g.missing)}`]),
              ...(g.findings === undefined ? [] : [`findings=[${findingsBrief(g.findings)}]`]),
              ...(g.riskTier !== null ? [`risk=${g.riskTier}`] : []),
              ...(g.sourceTreeSha !== null ? [`tree=${g.sourceTreeSha.slice(0, 12)}`] : []),
              ...(g.previousApprovedTreeSha !== null
                ? [`prev=${g.previousApprovedTreeSha.slice(0, 12)}`]
                : []),
              ...(g.port !== null ? [`port=${inline(g.port)}`] : []),
            ].join(" "),
          );
        }
        for (const { runId, ...rest } of held)
          for (const line of heldLines(
            runId,
            rest,
            Option.getOrUndefined(Option.map(stateDir, (dir) => resolve(dir))),
          ))
            yield* Console.log(line);
      }),
    ).pipe(Effect.withSpan("fcktory.cli.gate.list")),
).pipe(Command.withDescription("List Human Gates stored in SQLite"));

const showCommand = Command.make(
  "show",
  {
    gateId: gateIdArg,
    runId: Flag.String("run-id").pipe(Flag.withDescription("Run ID owning the Gate")),
    stateDir: stateDirFlag,
    db: dbFlag,
    url: urlFlag,
    maxDiffBytes: Flag.Int("max-diff-bytes").pipe(
      Flag.withDescription("Maximum bytes to preview from a local diffArtifact"),
      Flag.withDefault(DEFAULT_MAX_DIFF_BYTES),
    ),
    json: jsonFlag,
  },
  ({ gateId, runId, stateDir, db, url, maxDiffBytes, json }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cleanGateId = yield* checkGateId(gateId);
        const cleanRunId = yield* checkRunId(runId, "--run-id");
        if (
          !Number.isSafeInteger(maxDiffBytes) ||
          maxDiffBytes < 0 ||
          maxDiffBytes > MAX_DIFF_BYTES_CAP
        ) {
          return yield* refuse(`--max-diff-bytes must be between 0 and ${MAX_DIFF_BYTES_CAP}`);
        }
        let card: GateCard;
        if (Option.isSome(url)) {
          const client = yield* httpClientFor(url.value);
          const snapshot = yield* client
            .fetchSnapshot(cleanRunId)
            .pipe(Effect.mapError(mapHttpError));
          let policyDigest: string | undefined;
          let options: ReadonlyArray<string> | undefined;
          if (Option.isSome(db) || Option.isSome(stateDir)) {
            const dbPath = yield* requireDbFile(stateDir, db);
            ({ policyDigest, options } = yield* readGateMeta(cleanRunId, cleanGateId).pipe(
              Effect.provide(readOnlySqlLayer(dbPath)),
              Effect.mapError((err) => refuse(`failed to read metadata from ${dbPath}`, err)),
            ));
          }
          const gate = yield* lookupGate(snapshot.state, cleanGateId, cleanRunId);
          // Beside a server's Gate it is read only for findings, for it has to be compared first.
          const log =
            gate.findings === undefined || (Option.isNone(db) && Option.isNone(stateDir))
              ? undefined
              : yield* readLog(cleanRunId).pipe(
                  Effect.provide(readOnlySqlLayer(yield* requireDbFile(stateDir, db))),
                  Effect.mapError((err) =>
                    refuse(`failed to read the reviews of '${cleanRunId}'`, err),
                  ),
                );
          const isLogDoubtful =
            log !== undefined &&
            !(yield* isSameLog(client, cleanRunId, cleanGateId, snapshot.asOfSeq, log));
          if (isLogDoubtful) [options, policyDigest] = [undefined, undefined];
          card = toGateCard(cleanRunId, cleanGateId, gate, {
            options,
            policyDigest,
            maxDiffBytes,
            allowLocalDiff: false,
            isReplay: snapshot.state.replay !== undefined,
            ...(log === undefined || isLogDoubtful
              ? {}
              : { told: toldAt(log, cleanGateId), stops: stopsOf(untilGate(log, cleanGateId)) }),
            ...(isLogDoubtful ? { isLogDoubtful } : {}),
          });
        } else {
          const dbPath = yield* requireDbFile(stateDir, db);
          card = yield* loadLocalGateCard(dbPath, cleanRunId, cleanGateId, maxDiffBytes);
        }
        yield* Console.log(
          json
            ? JSON.stringify(card, null, 2).split("\n").map(unhidden).join("\n")
            : formatGateCard(card, {
                url: Option.getOrUndefined(url),
                db: Option.getOrUndefined(db),
                stateDir: Option.getOrUndefined(stateDir),
              }),
        );
      }),
    ).pipe(Effect.withSpan("fcktory.cli.gate.show")),
).pipe(Command.withDescription("Show full details and diff preview for one Human Gate"));

const answerCommand = Command.make(
  "answer",
  {
    gateId: gateIdArg,
    runId: Flag.String("run-id").pipe(Flag.withDescription("Run ID owning the Gate")),
    port: Flag.String("port").pipe(Flag.withDescription("Gate port (approve, pushback, amend)")),
    selectedKey: opt("selected-key", "Selected choice key for N-way gates"),
    comment: opt("comment", "Human feedback comment (UTF-8 up to 64 KiB)"),
    sourceTreeSha: opt("source-tree-sha", "Expected sealed source tree SHA"),
    policyDigest: opt("policy-digest", "Policy digest for human_approval attestation"),
    artifactDigest: opt("artifact-digest", "Approved artifact SHA-256 digest"),
    idempotencyKey: opt("idempotency-key", "Idempotency key (defaults to a random UUID)"),
    url: urlFlag,
    stateDir: stateDirFlag,
    db: dbFlag,
    json: jsonFlag,
  },
  (f) =>
    Effect.scoped(
      Effect.gen(function* () {
        const gateId = yield* checkGateId(f.gateId);
        const runId = yield* checkRunId(f.runId, "--run-id");
        const port = yield* checkNonEmpty(f.port, "--port");
        const selectedKey = yield* optNonEmpty(f.selectedKey, "--selected-key");
        const comment = Option.getOrUndefined(f.comment);
        if (
          comment !== undefined &&
          new TextEncoder().encode(comment).byteLength > MAX_COMMENT_BYTES
        )
          return yield* refuse(`--comment exceeds ${MAX_COMMENT_BYTES} bytes in UTF-8`);
        let sourceTreeSha = yield* optNonEmpty(f.sourceTreeSha, "--source-tree-sha");
        let policyDigest = yield* optNonEmpty(f.policyDigest, "--policy-digest");
        const artifactDigest = yield* optNonEmpty(f.artifactDigest, "--artifact-digest");
        const idempotencyKey = Option.isSome(f.idempotencyKey)
          ? HEADER_TOKEN.test(f.idempotencyKey.value)
            ? f.idempotencyKey.value
            : yield* refuse("--idempotency-key must be 1-256 printable ASCII without whitespace")
          : randomUUID();

        let accepted: { readonly runId: string; readonly seq: number };
        if (Option.isSome(f.url)) {
          const client = yield* httpClientFor(f.url.value);
          if (port === "approve") {
            if (sourceTreeSha === undefined && artifactDigest === undefined) {
              const snap = yield* client.fetchSnapshot(runId).pipe(Effect.mapError(mapHttpError));
              const gate = yield* lookupGate(snap.state, gateId, runId);
              sourceTreeSha = gate.sourceTreeSha;
              if (sourceTreeSha === undefined)
                return yield* refuse(
                  "--port approve requires --source-tree-sha or --artifact-digest",
                );
            }
            if (policyDigest === undefined && (Option.isSome(f.db) || Option.isSome(f.stateDir))) {
              const dbPath = yield* requireDbFile(f.stateDir, f.db);
              policyDigest = (yield* readGateMeta(runId).pipe(
                Effect.provide(readOnlySqlLayer(dbPath)),
                Effect.mapError((err) => refuse(`failed to read policyDigest from ${dbPath}`, err)),
              )).policyDigest;
            }
            if (policyDigest === undefined) {
              return yield* refuse(
                "--port approve over --url requires --policy-digest (HTTP snapshot lacks policyDigest; pass --policy-digest, --db, or --state-dir)",
              );
            }
          }
          accepted = yield* client
            .submitGateAnswer({
              runId,
              gateId,
              port,
              selectedKey,
              comment,
              sourceTreeSha,
              artifactDigest,
              policyDigest,
              idempotencyKey,
            })
            .pipe(Effect.mapError(mapHttpError));
        } else {
          const dbPath = yield* requireDbFile(f.stateDir, f.db);
          accepted = yield* answerOffline(dbPath, {
            runId,
            gateId,
            port,
            selectedKey,
            comment,
            sourceTreeSha,
            artifactDigest,
            policyDigest,
            idempotencyKey,
          });
        }
        const out = { runId: accepted.runId, seq: accepted.seq, gateId, port };
        yield* Console.log(
          f.json
            ? JSON.stringify(out, null, 2)
            : `runId: ${out.runId}\nseq: ${out.seq}\ngateId: ${out.gateId}\nport: ${out.port}`,
        );
      }),
    ).pipe(Effect.withSpan("fcktory.cli.gate.answer")),
).pipe(Command.withDescription("Submit an idempotent answer to a Human Gate (SQLite or HTTP)"));

export const gateCommand = Command.make("gate").pipe(
  Command.withDescription("Inspect and answer Human Gates (offline SQLite or HTTP API)"),
  Command.withSubcommands([listCommand, showCommand, answerCommand]),
);
