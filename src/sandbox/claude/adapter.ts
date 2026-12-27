import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Effect } from "effect";
import { PartDefect } from "../../engine/services.ts";
import { type AiAdapter, type AiRun, type AiSession, defect } from "../ai/adapter.ts";
import type { Mount } from "../types.ts";
import { buildClaudeArgs, CLAUDE_ALLOW_HOSTS, claudeEnv, withLoginFile } from "./args.ts";
import { type HomeFs, openEphemeralHome } from "./ephemeral-home.ts";
import { claudeFailure } from "./outcome.ts";
import { renderPrompt } from "./prompt.ts";
import { initialStream, readStreamLine } from "./stream.ts";
import { CLAUDE_TOKEN_FILE, readClaudeToken } from "./token.ts";
import { commandToolNames, commandTools } from "../../mcp/browser.ts";
import { submitTools } from "../../mcp/tool-name.ts";

/*
 * `claude -p` for the box executor (docs/design/m2-sandbox.md §11, m4-adapters.md): the
 * setup-token in its environment, a throwaway HOME, the prompt on stdin once, and the
 * stream-json lines read into observations.
 */

interface Options {
  /** The claude binary as the box sees it. */
  readonly claude: string;
  /** Read-only mounts the box needs besides its HOME and work tree (claude's install). */
  readonly mounts: ReadonlyArray<Mount>;
  /** claude's built-in tools the AI may use. */
  readonly tools: ReadonlyArray<string>;
  readonly maxTurns: number;
  /** The same for a run that may run commands (default: `maxTurns`). */
  readonly maxTurnsWithCommands?: number;
  /** Where the throwaway HOMEs go (`<root>/<execKey>`). */
  readonly homeRoot: string;
  readonly homeFs: HomeFs;
  /** The claude setup-token token (control plane only). */
  readonly tokenFile?: string;
}

const MCP_SERVER = "fck";

export const claudeAdapter = (options: Options): AiAdapter => {
  const open = (token: string, run: AiRun) =>
    Effect.gen(function* () {
      const home = yield* openEphemeralHome({
        fs: options.homeFs,
        root: options.homeRoot,
        id: run.key,
      }).pipe(Effect.mapError(defect("home")));
      const mcpConfigPath = join(home, ".claude", "fck-mcp.json");
      // A command of this AI's could read the environment of its processes on a Mac (AiRun).
      const secretly = run.runsCommands === true;
      const capabilityPath = secretly ? join(home, ".claude", "fck-capability") : undefined;
      const tokenPath = secretly ? join(home, ".claude", "fck-login") : undefined;
      const tools =
        run.webSearch === true && !options.tools.includes("WebSearch")
          ? [...options.tools, "WebSearch"]
          : options.tools;
      const built = buildClaudeArgs({
        claude: options.claude,
        model: run.model,
        effort: run.effort,
        sessionId: randomUUID(),
        tools,
        mcpServer: MCP_SERVER,
        mcpBridge: run.mcpBridge,
        mcpCapability: run.capability,
        mcpCapabilityPath: capabilityPath,
        mcpConfigPath,
        mcpTools: [
          ...submitTools(run.prompt.ports),
          ...(run.runsCommands === true ? commandToolNames(run.browses === true) : []),
        ],
        maxTurns: secretly ? (options.maxTurnsWithCommands ?? options.maxTurns) : options.maxTurns,
      });
      if (!built.ok)
        return yield* new PartDefect({ reason: `claude args: ${built.problems.join("; ")}` });
      yield* options.homeFs
        .write(mcpConfigPath, built.mcpConfig)
        .pipe(Effect.mapError(defect("home")));
      if (capabilityPath !== undefined && tokenPath !== undefined) {
        yield* Effect.andThen(
          options.homeFs.write(capabilityPath, run.capability),
          options.homeFs.write(tokenPath, token),
        ).pipe(Effect.mapError(defect("home")));
      }
      const prompt = renderPrompt({
        ...run.prompt,
        mcpServer: MCP_SERVER,
        ...(run.runsCommands === true
          ? {
              commandTools: commandTools(run.browses === true),
              commandsChange: run.filesWritable === true,
            }
          : {}),
      });
      let stream = initialStream;
      return {
        argv: tokenPath === undefined ? built.argv : withLoginFile(tokenPath, built.argv),
        env: claudeEnv(home, tokenPath === undefined ? { token } : "descriptor"),
        mounts: [...options.mounts, { host: home, box: home, mode: "rw" }],
        allowHosts: CLAUDE_ALLOW_HOSTS,
        // A box that died before reading the prompt fails the write; the outcome says how
        // it ended.
        input: (stdin) =>
          Effect.andThen(Effect.ignore(stdin.write(Buffer.from(prompt))), stdin.close),
        onLine: (line) =>
          Effect.sync(() => {
            const read = readStreamLine(stream, line, run.accountId, run.knownSecrets);
            stream = read.state;
            return read.observations;
          }),
        failure: (exit) => claudeFailure(exit, stream),
      } satisfies AiSession;
    });
  return {
    cli: "claude",
    authProfile: "subscription",
    violations: "none",
    login: Effect.suspend(() => readClaudeToken(options.tokenFile ?? CLAUDE_TOKEN_FILE)).pipe(
      Effect.map((token) => ({ secrets: [token], open: (run: AiRun) => open(token, run) })),
    ),
  };
};
