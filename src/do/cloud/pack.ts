import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { createReadStream, createWriteStream, statSync } from "node:fs";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Effect } from "effect";
import type { CliError } from "effect/cli";
import { messageOf, refuse } from "../../spec/spec-parts.ts";
import { oneLine } from "../../surface/name.ts";
import { TARGET_GIT_ENV, targetGitArgs } from "../base.ts";

/* Git objects on their way between the Mac and the cloud machine, in either direction. */

/** What one way takes at most, as it goes over. */
export const MAX_PACK_BYTES = 512 * 2 ** 20;
/** The one name in the bundle of a result (docs/design/cloud-vm.md §2-2). */
export const RESULT_REF = "refs/fcktory/out";
const SAID_BYTES = 4_000;

/** The commit with its files, and nothing before it, as a git pack in `file`. */
export const packOf = (
  worktreeRoot: string,
  sha: string,
  file: string,
): Effect.Effect<void, CliError.UserError> =>
  Effect.tryPromise({
    try: async (signal) => {
      const git = (args: ReadonlyArray<string>) =>
        execFile("git", [...targetGitArgs(worktreeRoot, args)], {
          env: TARGET_GIT_ENV,
          encoding: "buffer",
          maxBuffer: MAX_PACK_BYTES,
          signal,
        });
      const list = git(["rev-list", "--objects", "--no-walk", sha]);
      const pack = git(["pack-objects", "--stdout", "-q"]);
      const ended = (child: typeof list) =>
        new Promise<void>((resolve, reject) => {
          let said = "";
          child.stderr!.on("data", (chunk) => (said = `${said}${chunk}`.slice(-2_000)));
          child.on("error", reject);
          child.on("close", (code) =>
            code === 0 ? resolve() : reject(new Error(said.trim() || "git was cut off")),
          );
        });
      await Promise.all([
        ended(list),
        ended(pack),
        pipeline(list.stdout!, pack.stdin!),
        pipeline(pack.stdout!, createWriteStream(file, { mode: 0o600 })),
      ]);
      if (statSync(file).size > MAX_PACK_BYTES)
        throw new Error(`more than ${MAX_PACK_BYTES} bytes`);
    },
    catch: (error) => refuse(`送るコードをまとめられません: ${messageOf(error)}`, error),
  });

/** Checks what `pack` has, object by object, and keeps it in `repo`. */
export const takePack = (repo: string, pack: Readable): Effect.Effect<void, CliError.UserError> =>
  Effect.callback((resume) => {
    const child = spawn("git", [...targetGitArgs(repo, ["index-pack", "--stdin", "--strict"])], {
      env: TARGET_GIT_ENV,
      stdio: ["pipe", "ignore", "pipe"],
    });
    let said = "";
    child.stderr
      .setEncoding("utf8")
      .on("data", (chunk: string) => (said = (said + chunk).slice(-SAID_BYTES)));
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => resume(Effect.fail(refuse(messageOf(error), error))));
    child.on("close", (code) =>
      resume(
        code === 0 ? Effect.void : Effect.fail(refuse(`コードを受け取れません: ${oneLine(said)}`)),
      ),
    );
    pack.pipe(child.stdin);
    return Effect.sync(() => child.kill("SIGKILL"));
  });

export const fileDigest = (file: string): Effect.Effect<string, CliError.UserError> =>
  Effect.tryPromise({
    try: async () => {
      const hash = createHash("sha256");
      await pipeline(createReadStream(file), hash);
      return hash.digest("hex");
    },
    catch: (error) => refuse(`指紋を取れません: ${messageOf(error)}`, error),
  });
