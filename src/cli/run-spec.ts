import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Effect, Schema } from "effect";
import type { CliError } from "effect/cli";
import { LIVE_MAP, preparePlan } from "../engine/plan.ts";
import { doctor } from "../ir/doctor.ts";
import { compileGraph } from "../ir/dsl.ts";
import type { ReviewSettings } from "../ir/expand-review.ts";
import type { Cast, Flow, GraphIR, RepoPolicy } from "../ir/types.ts";
import type { QuotaSettings } from "../quota/choose.ts";
import { readsWork } from "../sandbox/ai/adapter.ts";
import { canonicalizeWithMissingTail } from "../sandbox/paths.ts";
import { isWithin } from "../sandbox/spec.ts";
import { isValidBaseBranch } from "../ship/github-api.ts";
import {
  isValidGitHubSegment,
  parsePositiveNumericId,
  validateGitHubApiUrl,
  validatePrivateKeyFile,
} from "../ship/github-app.ts";
import { isValidGitAuthor, parseRemoteUrl } from "../ship/shipper.ts";
import { inline, oneLine } from "../surface/name.ts";
import { comesThrough } from "./comes-through.ts";
import { badRulePath } from "./repo-rules.ts";
import { QuotaSpec, settingsOf } from "./quota.ts";
import { decodeReview, reviewByHand, withReview } from "./review.ts";
import { bunMount } from "./runner-options.ts";
import {
  BoxPath,
  CastField,
  castProblem,
  HostPath,
  MachineFields,
  type MachineInput,
  machineOf,
  messageOf,
  parseSpec,
  portProblem,
  ProtectedPaths,
  refuse,
  resendingStep,
  Text,
  VENDORS,
} from "../spec/spec-parts.ts";

/*
 * What `fcktory run` reads before it makes anything (docs/design/m2-contract.md §18): the
 * flags and the run's spec file, checked so a mistake is a UserError and never a half-made
 * run. The words of a refusal name the flag or field, never a secret's value.
 */

/** A git tree name (SHA-1 or SHA-256), lower-case hex. */
const TreeSha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));

const Policy = Schema.Struct({
  visibility: Schema.Literals(["private", "public"]),
  protectedPaths: Schema.optional(ProtectedPaths),
  requireZdr: Schema.optional(Schema.Boolean),
  disallowVendors: Schema.optional(Schema.Array(Schema.Literals(VENDORS))),
  reviewIndependence: Schema.optional(Schema.Literals(["vendor", "context"])),
  startedBy: Schema.optional(Schema.Literal("owner")),
});

const PositiveNumericId = Schema.Union([
  Schema.Number.check(
    Schema.makeFilter((v: number) => Number.isSafeInteger(v) && v >= 1, {
      expected: "a positive safe integer",
    }),
  ),
  Schema.String.check(
    Schema.makeFilter((v: string) => parsePositiveNumericId(v) !== undefined, {
      expected: "a positive integer or numeric string",
    }),
  ),
]);

const GitHubSegment = Schema.String.check(
  Schema.makeFilter(isValidGitHubSegment, { expected: "a valid GitHub owner or repository name" }),
);

const BaseBranch = Schema.String.check(
  Schema.makeFilter(isValidBaseBranch, { expected: "a valid Git base branch name" }),
);

const ShipAuthor = Schema.Struct({
  name: Text,
  email: Text,
  timestampSec: Schema.optional(
    Schema.Number.check(
      Schema.makeFilter((v: number) => Number.isSafeInteger(v) && v >= 0, {
        expected: "a non-negative safe integer timestamp",
      }),
    ),
  ),
}).check(
  Schema.makeFilter(isValidGitAuthor, {
    expected:
      "a valid Git author name and email without angle brackets, control chars, or edge crud",
  }),
);

const ShipSpec = Schema.Struct({
  owner: GitHubSegment,
  repo: GitHubSegment,
  baseBranch: BaseBranch,
  remoteUrl: Text,
  apiBaseUrl: Schema.optional(Text),
  graphqlUrl: Schema.optional(Text),
  appId: PositiveNumericId,
  installationId: PositiveNumericId,
  privateKeyFile: HostPath,
  enqueue: Schema.optional(Schema.Boolean),
  allowLocalRemote: Schema.optional(Schema.Boolean),
  timeoutMs: Schema.optional(
    Schema.Number.check(
      Schema.makeFilter((v: number) => Number.isSafeInteger(v) && v >= 1_000 && v <= 1_800_000, {
        expected: "an integer timeout between 1000 and 1800000 ms",
      }),
    ),
  ),
  author: Schema.optional(ShipAuthor),
});

/** The spec file: the flow (the DSL's data), the cast, the policy and the base. */
const SpecFile = Schema.Struct({
  flow: Schema.Record(Schema.String, Schema.Unknown),
  cast: CastField,
  policy: Policy,
  /** A directory snapshotted as the base tree, or a tree already in trees.git. */
  repo: Schema.optional(Schema.String),
  baseTreeSha: Schema.optional(TreeSha),
  /** executorId -> its instruction template (its digest is computed here). */
  instructions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  ...MachineFields,
  ship: Schema.optional(ShipSpec),
  /** What to do when a quota runs out (m4-quota-switch.md §2). */
  quota: Schema.optional(QuotaSpec),
  /** Which files hold the repository's rules (repo-rules.md §3); decoded by itself. */
  rules: Schema.optional(Schema.Unknown),
  /** What puts the work of a step in order before it is sealed (do-command.md); decoded by itself. */
  fixes: Schema.optional(Schema.Unknown),
  /** The executors whose AIs may run commands on their work (do-command.md, stage 6 ②). */
  commands: Schema.optional(
    Schema.Array(Text).check(
      Schema.makeFilter((ids) => new Set(ids).size === ids.length, { expected: "no two the same" }),
    ),
  ),
  /** The browser those commands have: its folder (tools/browser-kit.ts; stage 6 ③). */
  browser: Schema.optional(BoxPath),
  /** Who reviews, at what, and who checks it (m4-council-replay.md §7); decoded by itself. */
  review: Schema.optional(Schema.Unknown),
});

type SpecFile = typeof SpecFile.Type;

/** Which files hold the repository's rules, each by its path from the top. */
export const RulesSpec = Schema.Struct({
  files: Schema.Array(
    Schema.String.check(
      Schema.makeFilter((path) => !badRulePath(path), {
        expected: "a plain path from the repository's top, such as docs/RULES.md",
      }),
    ),
  ).check(
    Schema.makeFilter((files) => new Set(files).size === files.length, {
      expected: "each file once",
    }),
  ),
});

/** Commands to put in order what the AI of `nodeId` wrote, run in this order. */
const FixesSpec = Schema.Array(
  Schema.Struct({
    nodeId: Text,
    id: Text,
    label: Text.check(Schema.isMaxLength(40)),
    command: Schema.TupleWithRest(Schema.Tuple([Text]), [Text]),
    timeoutMs: Schema.Number.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1_000, maximum: 1_800_000 }),
    ),
  }),
).check(
  Schema.isMaxLength(8),
  Schema.makeFilter((fixes) => new Set(fixes.map(({ id }) => id)).size === fixes.length, {
    expected: "no two with the same id",
  }),
);

/** A spec read and checked: what startRun and the live parts take. */
export interface RunSpecInput extends MachineInput {
  readonly graph: GraphIR;
  readonly cast: Cast;
  readonly policy: RepoPolicy;
  readonly base: { readonly repo: string } | { readonly treeSha: string };
  readonly instructions: Readonly<
    Record<string, { readonly template: string; readonly digest: string }>
  >;
  readonly ship?: SpecFile["ship"];
  /** With the defaults filled in. */
  readonly quota: QuotaSettings;
  /** Whether the spec says anything of it. */
  readonly saysQuota: boolean;
  /** The files that hold the repository's rules; AGENTS.md and CLAUDE.md for a spec with none. */
  readonly ruleFiles?: ReadonlyArray<string>;
  readonly fixes?: typeof FixesSpec.Type;
  readonly commands?: ReadonlyArray<string>;
  /** Of a spec whose AIs run commands alone. */
  readonly browser?: string;
  /** With the defaults filled in; none in a flow that asks for no review. */
  readonly review?: ReviewSettings;
  /** Whether the spec, or a file given beside it, says anything of it. */
  readonly saysReview: boolean;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Decodes, expands, compiles and checks an in-memory spec object; relative paths resolve against
 * `options.file`'s directory. Shared by `readRunSpec` and `fcktory do`.
 */
export const validateRunSpec = (
  raw: unknown,
  options: { readonly file: string; readonly reviewFile?: string },
): Effect.Effect<RunSpecInput, CliError.UserError> =>
  Effect.gen(function* () {
    const { file, reviewFile } = options;
    const spec = yield* Schema.decodeUnknownEffect(SpecFile)(raw).pipe(
      Effect.mapError((error) => refuse(`the spec is invalid: ${error.message}`, error)),
    );
    const quota = settingsOf(spec.quota, (raw as { readonly quota?: unknown }).quota);
    if (typeof quota === "string") return yield* refuse(quota);
    if ((spec.repo === undefined) === (spec.baseTreeSha === undefined)) {
      return yield* refuse("the spec needs exactly one of repo and baseTreeSha");
    }
    // A misspelt field would leave the default files in force, and nobody told.
    const rules =
      spec.rules === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(RulesSpec)(spec.rules, {
            onExcessProperty: "error",
          }).pipe(
            Effect.mapError((error) =>
              refuse(`the spec's rules are invalid: ${error.message}`, error),
            ),
          );
    const here = dirname(resolve(file));
    const at = (path: string) => resolve(here, path);
    const saysReview = spec.review !== undefined || reviewFile !== undefined;
    if (spec.review !== undefined && reviewFile !== undefined)
      return yield* refuse("--review was given, but the spec has review settings of its own");
    // Before it is read: what a refusal says of a file is out of the file.
    if (reviewFile !== undefined && spec.repo !== undefined)
      if (comesThrough(reviewFile, at(spec.repo)))
        return yield* refuse(
          `--review ${inline(reviewFile)} comes out of the spec's repo, whose files the AIs write; keep it elsewhere`,
        );
    const given = !saysReview
      ? undefined
      : yield* (
          reviewFile === undefined
            ? decodeReview(spec.review, "the spec's review")
            : Effect.flatMap(parseSpec(reviewFile, "the review settings"), (settings) =>
                decodeReview(settings, `the review settings ${reviewFile}`),
              )
        ).pipe(Effect.mapError((why) => (typeof why === "string" ? refuse(why) : why)));
    const cast = spec.cast as Cast;
    const written = spec.flow as unknown as Flow;
    const reviewed = yield* Effect.try({
      try: () => withReview({ flow: written, instructions: spec.instructions ?? {}, cast }, given),
      catch: (error) => refuse(`the spec's flow does not compile: ${messageOf(error)}`, error),
    });
    if (typeof reviewed === "string") return yield* refuse(reviewed);
    const { flow, instructions, review } = reviewed;
    const graph = yield* compileGraph(flow).pipe(
      Effect.catchDefect((defect) => Effect.fail(defect)),
      Effect.mapError((error) =>
        refuse(`the spec's flow does not compile: ${messageOf(error)}`, error),
      ),
    );
    const unusable = castProblem(spec.cast);
    if (unusable !== undefined) return yield* refuse(unusable);
    const machine = yield* machineOf(spec, file);
    const fixes =
      spec.fixes === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(FixesSpec)(spec.fixes, {
            onExcessProperty: "error",
          }).pipe(
            Effect.mapError((error) =>
              refuse(`the spec's fixes are invalid: ${error.message}`, error),
            ),
          );
    for (const { nodeId, id, command } of fixes ?? []) {
      const node = Object.hasOwn(graph.nodes, nodeId) ? graph.nodes[nodeId] : undefined;
      if (node?.kind !== "ai" || node.workspace !== "write_exclusive")
        return yield* refuse(
          `the spec's fix '${inline(id)}' is for '${inline(nodeId)}', which is no AI step that writes`,
        );
      if (!Object.hasOwn(machine.toolchain?.commands ?? { node: "node" }, command[0]))
        return yield* refuse(
          `the spec's fix '${inline(id)}' runs '${inline(command[0])}', which the toolchain does not have`,
        );
    }
    for (const id of spec.commands ?? []) {
      const nodes = Object.values(graph.nodes).filter(
        (node) => node.kind === "ai" && node.executorId === id,
      );
      if (!nodes.some((node) => node.kind === "ai" && readsWork(node.workspace)))
        return yield* refuse(
          `the spec's commands name '${inline(id)}', which is no AI that may read its work`,
        );
    }
    const policy: RepoPolicy = spec.policy;
    const diagnostics = yield* Effect.try({
      try: () => doctor(graph, cast, policy),
      catch: (error) => refuse(`doctor cannot read the spec's cast or policy`, error),
    });
    if (diagnostics.length > 0) {
      return yield* refuse(
        `doctor found ${diagnostics.length} diagnostic(s): ${diagnostics.map((d) => oneLine(`${d.code} (${d.message})`)).join(", ")}`,
        diagnostics,
      );
    }
    const byHand = reviewByHand(graph, written);
    if (byHand !== undefined) return yield* refuse(byHand);
    const resending = resendingStep(graph, cast);
    if (resending !== undefined) return yield* refuse(resending);
    // Review #13: the Plan's rules for a live run and the instructions it needs, checked
    // here so a spec startRun would refuse makes no store, box or server first.
    const plan = preparePlan(
      graph,
      "0".repeat(64),
      { baseTreeSha: "0".repeat(40), toolchainDigest: "", depsDigest: "" },
      "live",
    );
    if (!("ir" in plan)) {
      const map = graph.maps[plan.nodeId];
      return yield* refuse(
        plan.rule === "LIVE_UNSUPPORTED_MAP_SOURCE"
          ? `the spec's flow has the map '${inline(plan.nodeId)}' over ${JSON.stringify(map!.sourceId)} by ${JSON.stringify(map!.keySelectorId)}; fcktory run knows only sourceId "${LIVE_MAP.sourceId}" with keySelectorId "${LIVE_MAP.keySelectorId}" (${plan.rule})`
          : plan.rule === "LIVE_MAP_IN_SHADOW"
            ? `the map '${inline(plan.nodeId)}' is in a shadow, where its failure (too many changed files, say) would still end the whole run; move it out of the shadow (${plan.rule})`
            : plan.rule === "LIVE_REQUIRED_CHECK_IN_MAP"
              ? `the ship '${inline(plan.nodeId)}' requires a check whose pass before it is sure only in a map, where it is for one item; run it before the ship, outside any map and shadow, too (${plan.rule})`
              : `the spec's flow cannot run live: ${plan.rule} on '${inline(plan.nodeId)}'`,
      );
    }
    const port = portProblem(graph);
    if (port !== undefined) return yield* refuse(port);
    const missing = Object.values(graph.nodes)
      .flatMap((node) =>
        node.kind === "ai" && !Object.hasOwn(instructions, node.executorId)
          ? [node.executorId]
          : [],
      )
      .toSorted()[0];
    if (missing !== undefined) {
      return yield* refuse(`the spec has no instruction for executor '${inline(missing)}'`);
    }
    let resolvedShip: SpecFile["ship"];
    if (spec.ship !== undefined) {
      const parsedRemote = parseRemoteUrl(spec.ship);
      if (!parsedRemote.ok) {
        return yield* refuse(`the spec's ship.remoteUrl is invalid: ${parsedRemote.reason}`);
      }
      if (spec.ship.apiBaseUrl !== undefined) {
        yield* validateGitHubApiUrl(spec.ship.apiBaseUrl, "ship.apiBaseUrl").pipe(
          Effect.mapError((error) => refuse(`the spec's ${error.message}`, error)),
        );
      }
      if (spec.ship.graphqlUrl !== undefined) {
        yield* validateGitHubApiUrl(spec.ship.graphqlUrl, "ship.graphqlUrl").pipe(
          Effect.mapError((error) => refuse(`the spec's ${error.message}`, error)),
        );
      }
      if (spec.ship.enqueue !== undefined) {
        const mismatch = Object.values(graph.nodes).find(
          (node) =>
            node.kind === "ship" && (node.action === "enqueue_merge") !== spec.ship!.enqueue,
        );
        if (mismatch !== undefined && mismatch.kind === "ship") {
          return yield* refuse(
            `the spec's ship.enqueue=${String(spec.ship.enqueue)} conflicts with ship node '${inline(mismatch.id)}' action '${mismatch.action}'`,
          );
        }
      }
      const keyPath = at(spec.ship.privateKeyFile);
      yield* validatePrivateKeyFile(keyPath).pipe(
        Effect.mapError((error) =>
          refuse(`the spec's ship.privateKeyFile is invalid: ${error.message}`, error),
        ),
      );
      yield* Effect.try({
        try: () => {
          const canon = (p: string) => {
            const real = canonicalizeWithMissingTail(p, (x) => realpathSync.native(x));
            return process.platform === "darwin" ? real.toLowerCase() : real;
          };
          const keyCanon = canon(keyPath);
          if (spec.repo !== undefined && isWithin(keyCanon, canon(at(spec.repo)))) {
            throw `the spec's ship.privateKeyFile (${keyPath}) must not be inside repo ${at(spec.repo)}`;
          }
          const mountOverlap = [
            ...(spec.claude?.mounts ?? []).map((m) => at(m.host)),
            ...(spec.toolchain?.mounts ?? []).map(at),
            ...bunMount(machine.dependencies),
          ].find((mount) => isWithin(keyCanon, canon(mount)));
          if (mountOverlap !== undefined) {
            throw `the spec's ship.privateKeyFile (${keyPath}) must not be inside mounted path ${mountOverlap}`;
          }
        },
        catch: (error) =>
          refuse(
            typeof error === "string"
              ? error
              : `the spec's ship.privateKeyFile path check failed: ${messageOf(error)}`,
            error,
          ),
      });
      resolvedShip = {
        ...spec.ship,
        privateKeyFile: keyPath,
      };
    }
    return {
      graph,
      cast,
      policy,
      quota,
      saysQuota: spec.quota !== undefined,
      ...(review === undefined ? {} : { review }),
      saysReview,
      ...(rules === undefined ? {} : { ruleFiles: rules.files }),
      ...(fixes === undefined || fixes.length === 0 ? {} : { fixes }),
      ...(spec.commands === undefined || spec.commands.length === 0
        ? {}
        : {
            commands: spec.commands,
            ...(spec.browser === undefined ? {} : { browser: spec.browser }),
          }),
      base: spec.repo !== undefined ? { repo: at(spec.repo) } : { treeSha: spec.baseTreeSha! },
      instructions: Object.fromEntries(
        Object.entries(instructions).map(([id, template]) => [
          id,
          { template, digest: sha256(template) },
        ]),
      ),
      ...machine,
      ...(resolvedShip === undefined ? {} : { ship: resolvedShip }),
    };
  });

/**
 * Reads, decodes and compiles a spec file; relative paths are the file's directory's.
 * `reviewFile`: the review's settings in a file of their own, for a spec that has none.
 */
export const readRunSpec = (
  file: string,
  reviewFile?: string,
): Effect.Effect<RunSpecInput, CliError.UserError> =>
  parseSpec(file).pipe(
    Effect.flatMap((raw) =>
      validateRunSpec(raw, { file, ...(reviewFile === undefined ? {} : { reviewFile }) }),
    ),
  );

/**
 * `host:port` on the loopback only (audit B2): the API is plain HTTP with one bearer
 * token, never for the network. `localhost` means 127.0.0.1; the port is 0 to 65535.
 */
export const parseListen = (value: string) => {
  const match = /^(127\.0\.0\.1|localhost):(\d{1,5})$/.exec(value);
  const port = Number(match?.[2]);
  return match !== null && port <= 65_535
    ? Effect.succeed({ host: "127.0.0.1", port })
    : Effect.fail(
        refuse(`--listen must be 127.0.0.1:port or localhost:port (0-65535), not '${value}'`),
      );
};

/** The HTTP owner token comes from the environment only, never a flag (never in `ps`). */
export const ownerToken = Effect.suspend(() => {
  const token = process.env.FCK_OWNER_TOKEN;
  // Printable ASCII only (audit B2): a space or a control character would never match
  // the header the client sends.
  return token !== undefined && /^[!-~]{16,}$/.test(token)
    ? Effect.succeed(token)
    : Effect.fail(
        refuse(
          "--listen needs FCK_OWNER_TOKEN set in the environment (16 or more printable ASCII characters, no spaces)",
        ),
      );
});
