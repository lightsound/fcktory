import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { Clock, Effect } from "effect";
import { PartDefect } from "../../engine/services.ts";
import { AiRefused, type AiRun, type AiSession, defect, type StreamJudged } from "../ai/adapter.ts";
import { ask, hasLogin, holdHome, renewHome } from "../ai/home.ts";
import type { HomeFs } from "../claude/ephemeral-home.ts";
import { FILE_TOOLS, WRITE_TOOLS } from "../files/policy.ts";
import { renderPrompt } from "../claude/prompt.ts";
import { type Mount, SandboxError } from "../types.ts";
import {
  buildCodex,
  CODEX_ALLOW_HOSTS,
  CODEX_HOME,
  codexEnv,
  codexFileTools,
  isCodexVersion,
  isSubscriptionLogin,
} from "./policy.ts";
import { codexFailure, initialCodex, LINE_CHARS, readCodexLine, unreadLine } from "./stream.ts";
import { commandToolNames, commandTools } from "../../mcp/browser.ts";
import { submitTools } from "../../mcp/tool-name.ts";

/*
 * `codex exec` for the box executor (docs/design/m4-adapters.md "codex"): the subscription's
 * login in a lasting HOME of the factory's, one run in it at a time, the prompt on stdin
 * once, and the broker's tools alone.
 */

interface Options {
  /** codex's install (`bin/codex` in it), as the control plane and as the box see it. */
  readonly install: { readonly host: string; readonly box: string };
  /** Read-only mounts the box needs besides (the MCP bridge's node on a Mac). */
  readonly mounts: ReadonlyArray<Mount>;
  /** The factory's CODEX_HOME, one path in and out of the box. */
  readonly home: string;
  readonly homeFs: HomeFs;
  /**
   * Held by the one run that uses the HOME: one file per HOME, and no box may reach it.
   * Asked at each run, when the HOME is there.
   */
  readonly lockFile: () => string;
  /** The boxes still running, by key (`SandboxDriver.alive`). */
  readonly aliveBoxes: Effect.Effect<ReadonlyArray<string>, SandboxError>;
  /** Makes a command one of the box's user (Linux). */
  readonly as?: (argv: ReadonlyArray<string>) => ReadonlyArray<string>;
  /** How long codex's own answers (its version, its login) may take. */
  readonly probeMs?: number;
  /** The PEM certificates codex trusts in the box (default: node's own). */
  readonly caBundle?: string;
}

const MCP_SERVER = "fck";

export const codexAdapter = (options: Options): StreamJudged => {
  const { install, home, homeFs } = options;
  const as = options.as ?? ((argv: ReadonlyArray<string>) => argv);
  const probe = (argv: ReadonlyArray<string>) => ask(as(argv), options.probeMs ?? 8000);
  const env = codexEnv(home);
  /** codex outside a box, which asks it about itself only; never with a config a box wrote. */
  const codex = (...args: ReadonlyArray<string>) =>
    probe([
      "/usr/bin/env",
      "-i",
      ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
      join(install.host, "bin", "codex"),
      ...args,
    ]);
  const open = (run: AiRun) =>
    Effect.gen(function* () {
      const mcpTools = [
        ...submitTools(run.prompt.ports),
        ...(run.runsCommands === true ? commandToolNames(run.browses === true) : []),
      ];
      const built = buildCodex({
        codex: join(install.box, "bin", "codex"),
        model: run.model,
        effort: run.effort,
        mcpServer: MCP_SERVER,
        mcpBridge: run.mcpBridge,
        mcpCapability: run.capability,
        ...(run.runsCommands === true ? { mcpCapabilityPath: join(home, "capability") } : {}),
        mcpTools,
        files: run.files,
        filesWritable: run.filesWritable,
        runsCommands: run.runsCommands,
        ...(run.webSearch === true ? { webSearch: true } : {}),
      });
      if (!built.ok)
        return yield* new PartDefect({ reason: `codex: ${built.problems.join("; ")}` });
      // The broker takes nothing after the deadline, so a run that waited past half its time
      // would likely spend the quota for a submission nobody takes: it is not started.
      const until = run.deadline - run.timeoutMs / 2;
      const lockFile = yield* Effect.try({
        try: options.lockFile,
        catch: (cause) => new PartDefect({ reason: `codex: lock: ${String(cause)}` }),
      });
      const held = yield* holdHome({
        lockFile,
        key: run.key,
        aliveBoxes: options.aliveBoxes,
        until,
      }).pipe(Effect.mapError(defect("codex")));
      if (!held) return yield* new AiRefused({ failure: "timeout" });
      // Before codex runs at all, its version included: a box wrote what is there.
      yield* renewHome({ fs: homeFs, home, layout: CODEX_HOME, probe }, [
        { path: "ca.pem", content: options.caBundle ?? `${rootCertificates.join("\n")}\n` },
        { path: "config.toml", content: built.config, thisRun: true },
        ...(run.runsCommands === true
          ? [{ path: "capability", content: run.capability, thisRun: true } as const]
          : []),
      ]).pipe(Effect.mapError(defect("codex")));
      const version = yield* codex("--version");
      if (version.code !== 0 || !isCodexVersion(version.stdout))
        return yield* new AiRefused({ failure: "cli_version_mismatch" });
      // An API key logged in there would be billed, and another login is none of ours.
      const status = yield* codex("login", "status");
      if (status.code !== 0 || !isSubscriptionLogin(status.stderr))
        return yield* new AiRefused({ failure: "auth_required" });
      if ((yield* Clock.currentTimeMillis) > until)
        return yield* new AiRefused({ failure: "timeout" });
      const prompt = renderPrompt({
        ...run.prompt,
        mcpServer: MCP_SERVER,
        // codex does not tell the model of its MCP tools: the prompt has to (M4-2c).
        ...(run.files === undefined ? {} : { fileTools: FILE_TOOLS }),
        ...(run.files === undefined || run.filesWritable !== true
          ? {}
          : { writeTools: WRITE_TOOLS }),
        ...(run.runsCommands === true
          ? {
              commandTools: commandTools(run.browses === true),
              commandsChange: run.filesWritable === true,
            }
          : {}),
      });
      const reading = {
        ...run,
        mcpServer: MCP_SERVER,
        mcpTools: [...mcpTools, ...codexFileTools(run)],
      };
      let state = initialCodex;
      return {
        argv: built.argv,
        env,
        mounts: [
          { ...install, mode: "ro" },
          ...options.mounts,
          { host: home, box: home, mode: "rw" },
        ],
        allowHosts: CODEX_ALLOW_HOSTS,
        macPreferences: true,
        lineChars: LINE_CHARS,
        input: (stdin) =>
          Effect.andThen(Effect.ignore(stdin.write(Buffer.from(prompt))), stdin.close),
        onLine: (line) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            const read = readCodexLine(state, line, reading, now);
            state = read.state;
            return read.observations;
          }),
        onDropped: () => {
          state = unreadLine(state);
        },
        // Each line of codex's is judged as it is read: nothing is left open (stream.ts).
        onEnd: () => {},
        violated: () => state.violated,
        failure: (exit) => codexFailure(exit, state),
      } satisfies AiSession;
    });
  return {
    cli: "codex",
    authProfile: "subscription",
    violations: "stream",
    oneAtATime: true,
    login: Effect.flatMap(probe(hasLogin(home, CODEX_HOME)), ({ code }) =>
      code === 0
        ? // Its content is never read, so there is no secret of it to know.
          Effect.succeed({ secrets: [], open })
        : Effect.fail(
            new SandboxError({
              kind: "LaunchFailed",
              message: "no codex login in the factory's CODEX_HOME",
            }),
          ),
    ),
  };
};
