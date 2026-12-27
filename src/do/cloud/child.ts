import { spawn } from "node:child_process";
import { Effect } from "effect";
import type { CliError } from "effect/cli";
import { refuse } from "../../spec/spec-parts.ts";

const MAX_BYTES = 64 * 2 ** 20;

/**
 * What a program printed, or the end of what it said when it failed. It has a group of its own, which
 * is told to end after `limit`, or when this is interrupted, and is killed `grace` later, with whatever
 * it began: nothing of it goes on once there is an answer, or once the interrupt is over.
 */
export const run = (
  file: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  {
    limit = 600_000,
    grace = 30_000,
    cwd,
  }: { readonly limit?: number; readonly grace?: number; readonly cwd?: string } = {},
): Effect.Effect<string, CliError.UserError> =>
  Effect.callback((resume) => {
    const child = spawn(file, [...args], {
      env,
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const signal = (name: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, name);
      } catch {
        // All of it is over.
      }
    };
    const out: Array<Buffer> = [];
    let [size, err, cut] = [0, "", ""];
    const kill = () => {
      signal("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    };
    let last: NodeJS.Timeout | undefined;
    const stop = (why: string) => {
      cut ||= why;
      signal("SIGTERM");
      last ??= setTimeout(kill, grace);
    };
    const timer = setTimeout(
      () => stop(`${Math.ceil(limit / 60_000)} 分で終わらなかったので、打ち切りました`),
      limit,
    );
    const ends = (answer: Effect.Effect<string, CliError.UserError>) => {
      clearTimeout(timer);
      clearTimeout(last);
      if (cut !== "") signal("SIGKILL");
      resume(answer);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BYTES) out.push(chunk);
      else if (cut === "") {
        cut = `出力が ${MAX_BYTES} バイトを超えました`;
        kill();
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      err = (err + chunk).slice(-MAX_BYTES / 64);
    });
    child.on("error", (error) => ends(Effect.fail(refuse(error.message, error))));
    child.on("close", (code, by) =>
      ends(
        code === 0 && cut === ""
          ? Effect.succeed(Buffer.concat(out).toString("utf8"))
          : Effect.fail(
              refuse(
                cut || err.trim().replace(/^ERROR\s+/, "") || `${file}: ${by ?? `code ${code}`}`,
              ),
            ),
      ),
    );
    return Effect.callback<void>((over) => {
      if (child.pid === undefined) return over(Effect.void);
      child.once("close", () => over(Effect.void));
      stop("中断されました");
    });
  });
