import { NodeServices } from "@effect/platform-node";
import { Console, Effect, Option, Result, Tracer } from "effect";
import { runCli } from "../../src/cli/cli.ts";
import { AgentsLookup, type AgentsReport } from "../../src/do/agents.ts";
import { BrowserKits, ensureBrowserKit } from "../../src/tools/browser-kit.ts";

/** A machine where every AI can be used, whichever this one has. */
export const ALL_AGENTS: AgentsReport = {
  claude: { cli: "claude", status: "available" },
  codex: { cli: "codex", status: "available" },
  agy: { cli: "agy", status: "available" },
};

/**
 * Runs the CLI in this process: how it ended, what it printed, and the spans it opened. No AI's
 * CLI is asked anything: the test says what is there, or all of them are. No browser is fetched:
 * it is as if one were there.
 */
export const invokeCli = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const spans: Array<string> = [];
    const testConsole: Console.Console = Object.assign(Object.create(console), {
      log: (...items: ReadonlyArray<unknown>) => stdout.push(items.map(String).join(" ")),
      error: (...items: ReadonlyArray<unknown>) => stderr.push(items.map(String).join(" ")),
    });
    const tracer: Tracer.Tracer = {
      span: (opts) => {
        spans.push(opts.name);
        return Tracer.nativeTracer.span(opts);
      },
    };
    const agents = Option.getOrElse(yield* Effect.serviceOption(AgentsLookup), () => ({
      look: () => Effect.succeed(ALL_AGENTS),
    }));
    const kits = yield* BrowserKits;
    const res = yield* Effect.result(
      runCli(args).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(AgentsLookup, agents),
        Effect.provideService(
          BrowserKits,
          kits === ensureBrowserKit ? () => Effect.succeed("/kits/browser-0") : kits,
        ),
        Effect.provideService(Console.Console, testConsole),
        Effect.provideService(Tracer.Tracer, tracer),
      ),
    );
    return {
      ok: Result.isSuccess(res),
      error: Result.isFailure(res) ? res.failure : undefined,
      stdout: stdout.join("\n"),
      stderr: stderr.join("\n"),
      spans,
    };
  });
