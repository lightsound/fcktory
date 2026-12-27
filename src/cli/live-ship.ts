import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Context, Effect, Layer } from "effect";
import { PartDefect, Shipper } from "../engine/services.ts";
import { runnerEnv, startRun } from "../engine/start.ts";
import { canonicalJson } from "../ir/dsl.ts";
import { isWithin } from "../sandbox/spec.ts";
import { SandboxDriver } from "../sandbox/types.ts";
import { githubShipperLayer } from "../ship/shipper.ts";
import { readRunEvents } from "../store/events.ts";
import { layer as storeLayer, WriteSql } from "../store/sql.ts";
import { inline } from "../surface/name.ts";
import { EMPTY_TREE, TreeDiff, TreeStore, treeStoreLayer } from "../tree/store.ts";
import {
  canonical,
  implicitMacBoxReads,
  lastingClis,
  type LiveConfig,
  livePartsLayer,
  noShipping,
  seenBy,
} from "./live.ts";
import { MAX_RULE_FILE_BYTES, RULE_FILES, rulesOf, withRules } from "./repo-rules.ts";
import type { RunSpecInput } from "./run-spec.ts";
import { messageOf, refuse } from "../spec/spec-parts.ts";

/*
 * What `fcktory run` has over `fcktory replay`: the parts that ship, and a run started from a
 * spec that may ship. Apart, so that a replay loads none of it (m4-council-replay.md §4).
 */

interface ShippingConfig extends LiveConfig {
  readonly ship?: RunSpecInput["ship"];
}

const shipperOf = (config: ShippingConfig) => {
  const { dirs, platform } = config;
  return config.ship !== undefined
    ? Layer.unwrap(
        Effect.gen(function* () {
          const { boxTools } = yield* SandboxDriver;
          const implicit = [
            ...(platform === "mac"
              ? implicitMacBoxReads(boxTools.node)
              : ["/opt/fck/vendors/claude"]),
            ...seenBy(lastingClis(config)),
          ];
          const keyCanon = canonical(platform, config.ship!.privateKeyFile);
          const exposed = implicit.find((dir) => isWithin(keyCanon, canonical(platform, dir)));
          if (exposed !== undefined) {
            return Layer.succeed(Shipper, {
              ship: () =>
                Effect.fail(
                  new PartDefect({
                    reason: `ship.privateKeyFile must not be inside implicit box mount ${exposed}`,
                  }),
                ),
            });
          }
          return githubShipperLayer({ ...config.ship!, gitDir: dirs.trees });
        }),
      )
    : noShipping("shipping is not part of M2's fcktory run");
};

/** Every part drive needs, the one that ships too when the spec has a `ship`. */
export const liveLayer = (config: ShippingConfig) => livePartsLayer(config, shipperOf(config));

/**
 * The base tree of a new run: the spec's directory snapshotted as it is, with a TreeStore
 * of its own that never "opens" it first (that is for the boxes' work trees: it would
 * chmod the host's repository or run as the box's user there; review #9), or its tree.
 */
const baseTreeOf = (
  base: RunSpecInput["base"],
  dirs: LiveConfig["dirs"],
  platform: LiveConfig["platform"],
) =>
  "repo" in base
    ? Effect.scoped(
        Effect.flatMap(
          Layer.build(
            treeStoreLayer({
              gitDir: dirs.trees,
              scratch: dirs.scratch,
              groupWritable: platform === "linux",
            }),
          ),
          (context) => Context.get(context, TreeStore).snapshot(base.repo, EMPTY_TREE),
        ),
      )
    : Effect.succeed(base.treeSha);

/**
 * The repository's rules as `treeSha` has them (docs/design/repo-rules.md §3). A file the folder
 * has and its tree does not was left out by .gitignore: that is said, not taken for no rules.
 */
const baseRulesOf = (
  { base, ruleFiles }: Pick<RunSpecInput, "base" | "ruleFiles">,
  treeSha: string,
  dirs: Pick<LiveConfig["dirs"], "trees" | "scratch">,
) =>
  Effect.gen(function* () {
    const paths = ruleFiles ?? RULE_FILES;
    if (paths.length === 0) return { files: [], notes: [] };
    const entries = yield* Effect.scoped(
      Effect.flatMap(
        Layer.build(treeStoreLayer({ gitDir: dirs.trees, scratch: dirs.scratch })),
        (context) => Context.get(context, TreeDiff).entriesAt(treeSha, paths, MAX_RULE_FILE_BYTES),
      ),
    );
    if (ruleFiles === undefined && "repo" in base) {
      // Letter for letter: a Mac would find agents.md by the name AGENTS.md.
      const names = yield* Effect.try({
        try: () => readdirSync(base.repo),
        catch: (error) => refuse(`cannot read ${base.repo}: ${messageOf(error)}`, error),
      });
      const left = RULE_FILES.find((path) => names.includes(path) && !entries.has(path));
      if (left !== undefined)
        return yield* refuse(
          `${left} is in the repository but not in the run's base tree (.gitignore names it), so no AI would be told of it; take it out of .gitignore, or say in rules.files which files hold the rules ([] for none)`,
        );
    }
    const rules = rulesOf(entries, ruleFiles);
    return typeof rules === "string" ? yield* refuse(rules) : rules;
  });

/** What every AI of a run on `treeSha` is told: the spec's instructions, with the rules behind each. */
export const instructionsWithRules = (
  spec: Pick<RunSpecInput, "base" | "ruleFiles" | "graph" | "instructions">,
  treeSha: string,
  dirs: Pick<LiveConfig["dirs"], "trees" | "scratch">,
) =>
  Effect.gen(function* () {
    const executors = [
      ...new Set(
        Object.values(spec.graph.nodes).flatMap((node) =>
          node.kind === "ai" ? [node.executorId] : [],
        ),
      ),
    ];
    if (executors.length === 0) {
      return {
        instructions: spec.instructions,
        rules: { files: [], executors: 0, notes: [] },
      };
    }
    const { files, notes } = yield* baseRulesOf(spec, treeSha, dirs);
    return {
      instructions: withRules(spec.instructions, executors, files),
      rules: {
        files: files.map(({ path, text }) => ({ path, bytes: Buffer.byteLength(text) })),
        executors: executors.length,
        notes,
      },
    };
  });

/** Recorded `ship` nodes (id and action) from `run.created`, for pre-drive `--resume` checks. */
const recordedShipNodes = (runId: string) =>
  Effect.map(Effect.orDie(readRunEvents(runId, 0)), ([first]) => {
    if (first?.type !== "run.created") return [];
    const graph = first.data.graph as {
      readonly nodes?: Record<
        string,
        { readonly id?: string; readonly kind?: string; readonly action?: string }
      >;
    };
    return Object.values(graph.nodes ?? []).flatMap((node) =>
      node.kind === "ship" && typeof node.id === "string" && typeof node.action === "string"
        ? [{ id: node.id, action: node.action }]
        : [],
    );
  });

const shipTargetDigest = (ship: NonNullable<RunSpecInput["ship"]>): string =>
  createHash("sha256")
    .update(
      canonicalJson({
        owner: ship.owner,
        repo: ship.repo,
        baseBranch: ship.baseBranch,
        remoteUrl: ship.remoteUrl,
        apiBaseUrl: ship.apiBaseUrl ?? "https://api.github.com",
        graphqlUrl: ship.graphqlUrl ?? null,
        author:
          ship.author === undefined
            ? null
            : {
                name: ship.author.name,
                email: ship.author.email,
                timestampSec: ship.author.timestampSec ?? 0,
              },
      }),
    )
    .digest("hex");

/** Hash runId so case-insensitive filesystems (macOS APFS) never collide on case-variant runIds. */
const shipTargetFile = (dbPath: string, runId: string) =>
  join(
    dirname(dbPath),
    "ship-targets",
    `${createHash("sha256").update(runId).digest("hex")}.sha256`,
  );

const writeTarget = (file: string, ship: NonNullable<RunSpecInput["ship"]>) =>
  Effect.try({
    try: () => {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      chmodSync(dirname(file), 0o700);
      const temp = `${file}.${randomUUID()}`;
      try {
        writeFileSync(temp, `${shipTargetDigest(ship)}\n`, {
          mode: 0o600,
          flag: "wx",
          flush: true,
        });
        renameSync(temp, file);
      } finally {
        rmSync(temp, { force: true });
      }
      return file;
    },
    catch: (error) => refuse(`cannot record ship target digest: ${String(error)}`, error),
  });

/** Call inside a write transaction. Taking the writer lock before reading also
 * excludes another starter while this process is replacing a crash remnant. */
const claimShipTarget = (dbPath: string, runId: string, ship: NonNullable<RunSpecInput["ship"]>) =>
  Effect.gen(function* () {
    const sql = yield* WriteSql;
    yield* sql`UPDATE runs SET last_seq = last_seq WHERE 0`;
    const rows = yield* sql`SELECT 1 FROM runs WHERE run_id = ${runId}`;
    if (rows.length !== 0) return yield* refuse(`run '${runId}' exists`);
    return yield* writeTarget(shipTargetFile(dbPath, runId), ship);
  });

/** Standalone recording for an initialized or new store, without starting a Run. */
export const recordShipTarget = (
  dbPath: string,
  runId: string,
  ship: NonNullable<RunSpecInput["ship"]>,
) =>
  Effect.flatMap(WriteSql, (sql) => sql.withTransaction(claimShipTarget(dbPath, runId, ship))).pipe(
    Effect.provide(storeLayer(dbPath)),
  );

/** Hold the writer lock through startRun. Snapshotting and runner discovery
 * happen before acquiring it. A crashed writer releases the lock automatically. */
export const withShipTarget = <A, E, R>(
  dbPath: string,
  runId: string,
  ship: NonNullable<RunSpecInput["ship"]>,
  start: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const sql = yield* WriteSql;
    return yield* sql.withTransaction(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const file = yield* claimShipTarget(dbPath, runId, ship);
          return yield* restore(start).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                // A failed transaction will roll back even if start reached its INSERT.
                if (exit._tag === "Success") {
                  const rows = yield* Effect.orDie(sql`SELECT 1 FROM runs WHERE run_id = ${runId}`);
                  if (rows.length !== 0) return;
                }
                rmSync(file, { force: true });
              }),
            ),
          );
        }),
      ),
    );
  });

/** Fail-closed verification that `--resume`'s `ship` destination matches what the run originally recorded. */
export const verifyShipTarget = (
  dbPath: string,
  runId: string,
  ship: NonNullable<RunSpecInput["ship"]>,
) =>
  Effect.try({
    try: () => {
      const file = shipTargetFile(dbPath, runId);
      if (!existsSync(file)) {
        throw `run '${runId}' is missing its recorded ship target digest; refusing to resume without target verification`;
      }
      const expected = readFileSync(file, "utf8").trim();
      const actual = shipTargetDigest(ship);
      if (expected !== actual) {
        throw `run '${runId}' ship target (owner/repo/remoteUrl/baseBranch/author) does not match its recorded ship target`;
      }
    },
    catch: (error) =>
      refuse(
        typeof error === "string" ? error : `cannot verify ship target: ${String(error)}`,
        error,
      ),
  });

/** Refuses to take back a run that ships, unless this one's `ship` is as the run recorded it. */
export const checkRecordedShip = (
  runId: string,
  { dirs, ship }: Pick<ShippingConfig, "dirs" | "ship">,
) =>
  Effect.gen(function* () {
    const shipNodes = yield* recordedShipNodes(runId);
    if (shipNodes.length === 0) return;
    if (ship === undefined) {
      return yield* refuse(
        `run '${runId}' contains a ship node; pass --spec with its ship configuration when resuming`,
      );
    }
    if (ship.enqueue !== undefined) {
      const mismatch = shipNodes.find((node) => (node.action === "enqueue_merge") !== ship.enqueue);
      if (mismatch !== undefined) {
        return yield* refuse(
          `run '${runId}' ship node '${inline(mismatch.id)}' action '${mismatch.action}' conflicts with ship.enqueue=${String(ship.enqueue)}`,
        );
      }
    }
    yield* verifyShipTarget(dirs.db, runId, ship);
  });

/**
 * Starts the run as the spec says, with the env of the runner that will drive it, and every AI
 * told of the repository's rules. Returns what the owner is told of those, too.
 */
export const startFromSpec = (
  runId: string,
  spec: RunSpecInput,
  config: Pick<LiveConfig, "dirs" | "platform">,
) =>
  Effect.gen(function* () {
    const baseTreeSha = yield* baseTreeOf(spec.base, config.dirs, config.platform);
    const { instructions, rules } = yield* instructionsWithRules(spec, baseTreeSha, config.dirs);
    // REPORT 3b-3: the env is the runner's, taken before the run starts.
    const env = yield* runnerEnv(baseTreeSha);
    const start = startRun({
      runId,
      graph: spec.graph,
      cast: spec.cast,
      policy: spec.policy,
      mode: "live",
      env,
      instructions,
      quota: spec.quota,
      ...(spec.review === undefined ? {} : { review: spec.review }),
    });
    yield* spec.ship === undefined
      ? start
      : withShipTarget(config.dirs.db, runId, spec.ship, start);
    return { baseTreeSha, rules };
  });
