import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll } from "vitest";
import type { DurableEvent } from "../../src/schema/types.ts";
import { asWorker } from "../../src/sandbox/linux/systemd-args.ts";
import { bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { layer as sqlLayer } from "../../src/store/sql.ts";
import { openForReadingAs, openForReadingLocal } from "../../src/tree/worker.ts";
import { acquireLinuxSandboxLock, LINUX_LOCK_WAIT_MS } from "./linux-it-lock.ts";

/* What the end-to-end tests of `fcktory run` on the real parts stand on (FCK_SANDBOX_IT). */

export const BIN = join(import.meta.dirname, "../../bin/fcktory.ts");

export const until = async <A>(
  what: string,
  look: () => A | undefined | Promise<A | undefined>,
  timeoutMs: number,
) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await look();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

export const logOf = async (db: string, runId: string): Promise<ReadonlyArray<DurableEvent>> =>
  !existsSync(db)
    ? []
    : Effect.runPromise(
        Effect.gen(function* () {
          const all: Array<DurableEvent> = [];
          for (;;) {
            const page = yield* Effect.orDie(readRunEvents(runId, all.at(-1)?.seq ?? 0));
            if (page.length === 0) return all;
            all.push(...page);
          }
        }).pipe(Effect.provide(Layer.merge(sqlLayer(db), bellsLayer))),
      );

/**
 * For one test file: the directories and controllers its cases make, removed after the last of
 * them, and in the Lima VM the lock on its sandbox, held until then. `tmp` is a TMPDIR of the
 * file's own: its runs claim their stores there (review #15), apart from the in-process CLI
 * tests running beside it.
 */
export const realParts = (linux: boolean, prefix: string) => {
  const uid = linux
    ? Number(execFileSync("id", ["-u", "fck-worker"], { encoding: "utf8" }).trim())
    : 0;
  const openTree = linux
    ? openForReadingAs("fck-worker", (argv) => asWorker("fck-worker", uid, argv))
    : openForReadingLocal;
  const roots: Array<string> = [];
  const tmp = realpathSync(mkdtempSync(`/tmp/${prefix}-`));
  // As /tmp itself: the box's user and the tools run for it use TMPDIR as well.
  chmodSync(tmp, 0o1777);
  roots.push(tmp);
  const children: Array<ChildProcess> = [];
  let releaseLinuxLock: (() => void) | undefined;
  if (linux) {
    beforeAll(async () => {
      releaseLinuxLock = await acquireLinuxSandboxLock();
    }, LINUX_LOCK_WAIT_MS);
  }
  afterAll(async () => {
    try {
      // A failed case may leave its controller running; it goes before its files do.
      for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 500));
      for (const root of process.env.FCK_KEEP === "1" ? [] : roots) {
        await Effect.runPromise(Effect.ignore(openTree(root)));
        rmSync(root, { recursive: true, force: true });
      }
    } finally {
      releaseLinuxLock?.();
    }
  });
  return { roots, children, tmp };
};

interface Ended {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface CliChild {
  readonly process: ChildProcess;
  readonly lines: Array<Record<string, unknown>>;
  readonly junk: Array<string>;
  readonly stdout: () => string;
  readonly stderr: () => string;
  /** The first line of `event` (that `predicate` takes); fails when the CLI ends without it. */
  readonly line: (
    event: string,
    predicate?: (line: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  /** Its own end; a box it left behind may still hold its stdout and stderr. */
  readonly exited: Promise<Ended>;
  /** Its end, with the last of its stdout and stderr read. */
  readonly closed: Promise<Ended>;
}

/** `fcktory run --json` in a process of its own, its stdout read line by line. */
export const startCli = (
  { children, tmp }: ReturnType<typeof realParts>,
  owner: string,
  args: ReadonlyArray<string>,
): CliChild => {
  const child = spawn(process.execPath, [BIN, "run", "--json", ...args], {
    env: { ...process.env, FCK_OWNER_TOKEN: owner, TMPDIR: tmp },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const lines: Array<Record<string, unknown>> = [];
  const junk: Array<string> = [];
  let rawOut = "";
  let out = "";
  let err = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    rawOut += chunk;
    out += chunk;
    const parts = out.split("\n");
    out = parts.pop()!;
    for (const part of parts) {
      try {
        lines.push(JSON.parse(part) as Record<string, unknown>);
      } catch {
        // With --json every stdout line is one JSON object (review #2): kept to fail on.
        junk.push(part);
      }
    }
  });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
  const exited = new Promise<Ended>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  // "close" comes after the last of stdout and stderr ("exit" may come before).
  let isClosed = false;
  const closed = new Promise<Ended>((resolve) =>
    child.on("close", (code, signal) => {
      if (out.length > 0) {
        junk.push(out);
        out = "";
      }
      isClosed = true;
      resolve({ code, signal });
    }),
  );
  return {
    process: child,
    lines,
    junk,
    stdout: () => rawOut,
    stderr: () => err,
    line: (event, predicate, timeoutMs = 120_000) =>
      until(
        event,
        () => {
          const found = lines.find(
            (l) => l.event === event && (predicate === undefined || predicate(l)),
          );
          if (found !== undefined) return found;
          // A child that ended without the line fails at once, with what it said.
          if (isClosed) {
            throw new Error(
              `the CLI ended (${child.exitCode ?? child.signalCode}) before ${event}: stdout ${JSON.stringify(lines)} ${JSON.stringify(junk)} stderr ${err.slice(-2000)}`,
            );
          }
          return undefined;
        },
        timeoutMs,
      ),
    exited,
    closed,
  };
};
