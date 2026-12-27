import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:net";
import { networkInterfaces } from "node:os";
import { Data, Deferred, Effect, Fiber, Option, Stream } from "effect";
import { MAX_IMAGE } from "../mcp/browser.ts";
import type { BoxExit, BoxSpec, SandboxDriver } from "../sandbox/types.ts";

/*
 * A box that lives as long as a step (docs/design/do-command.md, stage 6 ③), with a keeper in it
 * that runs the commands the control plane sends it: what one starts in the background, an app or
 * a browser, is there for the next.
 */

/**
 * World-readable on every Mac, and in no box's rules: what cannot open it is shut in. The rules of
 * a box that could are not those the reaper relies on.
 */
const SHUT_FILE = "/private/etc/passwd";

const SWEPT = "swept";
/** The longest that the keeper says of what failed. */
const MAX_ERROR = 500;

/**
 * Reads one JSON line for each request, writes JSON lines back. A command has a process group of
 * its own, killed with it when its time is over; what it left in the background lives on.
 *
 * On a Mac a process that left the box's group outlives the box, and a browser always does. The
 * reaper, in the same sandbox, waits for the keeper to end, however it does, and then kills
 * whatever it may signal: Seatbelt lets it signal its own sandbox alone. Outside of a sandbox that
 * would be all of the user's processes. So it is not begun, nor does it kill at any later time,
 * unless two things that have nothing to do with each other both say that it is shut in: it may
 * not signal the control plane's process (which may have died since: then the first look has said
 * it, and no process ever leaves its sandbox), and it may not open SHUT_FILE. Once it finds nothing
 * more to end it says so (SWEPT), on a stream that no command has.
 */
export const KEEPER = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const [mode, host] = process.argv.slice(1);
const saysOf = (use) => { try { use(); return "done"; } catch (error) { return error.code; } };
const errorOf = (error) => String(error.message).slice(0, ${MAX_ERROR});
const signalled = () => saysOf(() => process.kill(Number(host), 0));
const isShut = () => saysOf(() => fs.closeSync(fs.openSync("${SHUT_FILE}", "r"))) === "EPERM";
if (mode === "reap") {
  if (signalled() !== "EPERM" || !isShut()) process.exit(1);
  process.stdout.write("ready");
  const sweep = () => {
    if (!["EPERM", "ESRCH"].includes(signalled()) || !isShut()) process.exit(1);
    let found = 0;
    for (let pid = 2; pid < 100000; pid++) {
      if (pid === process.pid) continue;
      try { process.kill(pid, "SIGKILL"); found++; } catch {}
    }
    return found;
  };
  const again = (left) => {
    const found = sweep();
    if (found > 0 && left > 0) return setTimeout(again, 50, left - 1);
    if (found === 0) fs.writeSync(2, "${SWEPT}\\n");
    process.exit(0);
  };
  process.stdin.resume().on("end", () => again(40));
} else {
  // Whoever reads may be slower than a command writes: it waits, and nothing piles up here.
  const waiting = new Set();
  process.stdout.on("drain", () => { for (const stream of waiting) stream.resume(); waiting.clear(); });
  const say = (message, from) => {
    if (process.stdout.write(JSON.stringify(message) + "\\n") || from === undefined) return;
    from.pause();
    waiting.add(from);
  };
  const begin = () => {
    say({ ready: true });
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, command, timeoutMs, image } = JSON.parse(line);
      if (image !== undefined) {
        try {
          const fd = fs.openSync(image, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
          try {
            const stat = fs.fstatSync(fd);
            // It may grow after that look: one byte more than may be is read, and no further.
            const bytes = Buffer.allocUnsafe(stat.isFile() && stat.size <= ${MAX_IMAGE} ? ${MAX_IMAGE} + 1 : 0);
            let size = 0;
            for (let more = 1; more > 0 && size < bytes.length; size += more) more = fs.readSync(fd, bytes, size, bytes.length - size, null);
            if (size === bytes.length) throw new Error("it is no regular file of at most 3 MB");
            say({ id, data: bytes.toString("base64", 0, size), end: {} });
          } finally { fs.closeSync(fd); }
        } catch (error) { say({ id, end: { error: errorOf(error) } }); }
        return;
      }
      const child = spawn("/bin/sh", ["-c", command], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let ended = false, isLate = false;
      // Read on after the end, and thrown away: a server left behind must not die of a closed pipe.
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => { if (!ended) say({ id, data: chunk.toString("base64") }, stream); });
      const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
      const timer = setTimeout(() => { isLate = true; kill(); }, timeoutMs);
      child.on("error", (error) => { ended = true; clearTimeout(timer); say({ id, end: { error: errorOf(error) } }); });
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        const done = () => { if (ended) return; ended = true; say({ id, end: { code, signal, isLate } }); };
        child.on("close", done);
        // What it still says is waited for, not what a process it left holds open.
        const late = () => (waiting.size > 0 ? setTimeout(late, 300) : done());
        setTimeout(late, 300);
      });
    }).on("close", () => process.exit(0));
  };
  if (host === undefined) begin();
  else {
    const reaper = spawn(process.execPath, ["-e", process.execArgv.at(-1), "reap", host], { detached: true, stdio: ["pipe", "pipe", "inherit"] });
    reaper.stdout.once("data", begin);
    reaper.on("exit", () => { console.error("no reaper"); process.exit(9); });
  }
}
`;

interface LiveEnd {
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly isLate?: boolean;
  readonly error?: string;
}

const isIn = (value: unknown, is: (value: unknown) => boolean) => value === undefined || is(value);

/** What a box says of a command's end, where it has the form the keeper gives it. */
const endIn = (value: unknown): LiveEnd | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { code, signal, isLate, error } = value as Readonly<Record<string, unknown>>;
  return isIn(code, (it) => it === null || (Number.isInteger(it) && 0 <= +it! && +it! <= 255)) &&
    isIn(
      signal,
      (it) => it === null || (typeof it === "string" && /^SIG[A-Z0-9]{1,12}$/.test(it)),
    ) &&
    isIn(isLate, (it) => typeof it === "boolean") &&
    isIn(error, (it) => typeof it === "string" && it.length <= MAX_ERROR)
    ? (value as LiveEnd)
    : undefined;
};

const PORTS = 4;

const listens = (server: Server, port: number, host: string) =>
  new Promise<NodeJS.ErrnoException | undefined>((resolve) => {
    server.once("error", resolve);
    server.listen({ port, host, exclusive: true }, () => resolve(undefined));
  });

const isFree = async (port: number, host: string) => {
  const server = createServer();
  const error = await listens(server, port, host);
  if (error === undefined) await new Promise((resolve) => server.close(resolve));
  // No ::1 on this machine: nothing else has the port there either.
  return error === undefined || error.code === "EADDRNOTAVAIL";
};

/** One after another: Linux gives a port on all addresses to nobody while one of them is taken. */
const areFree = async (port: number) =>
  (await isFree(port, "127.0.0.1")) && (await isFree(port, "::1")) && isFree(port, "0.0.0.0");

/** The addresses by which others may reach this machine. */
const outerAddresses = () =>
  Object.entries(networkInterfaces()).flatMap(([name, all = []]) =>
    all
      .filter(({ internal }) => !internal)
      .map(({ address, scopeid = 0 }) => (scopeid === 0 ? address : `${address}%${name}`)),
  );

export class NoPorts extends Data.TaggedError("NoPorts")<{}> {}

/** The ports this process gave to boxes that live, or that may have left an app. */
const given = new Set<number>();

/**
 * Ports of a Mac's box, which shares the host's: nobody listens on them, and they are below those
 * the system hands out. Seatbelt cannot keep an app from listening on 0.0.0.0, by which all of the
 * network would reach it (measured 2026-12-27). So each port is taken here on every other address
 * of this Mac than localhost, and whoever connects there is hung up on: a listener on one address
 * goes before one on all. `guard` does so again, for addresses that came since, and says whether
 * all of them are ours. They stay so until this process ends where, once the scope closes, `isClean`
 * cannot tell that no app is left there.
 */
export const openPorts = (
  addresses: () => ReadonlyArray<string> = outerAddresses,
  isClean = () => true,
) =>
  Effect.gen(function* () {
    const guards = new Map<string, Server>();
    const drop = (port: number) => {
      for (const [at, server] of guards)
        if (at.startsWith(`${port} `)) {
          server.close();
          guards.delete(at);
        }
      given.delete(port);
    };
    /** Whether the port is ours on every such address. */
    const take = async (port: number) => {
      let isWhole = true;
      for (const address of addresses()) {
        const at = `${port} ${address}`;
        if (guards.has(at)) continue;
        const server = createServer((socket) => void socket.destroy()).unref();
        const error = await listens(server, port, address);
        // One that has gone again is nobody's.
        if (error === undefined)
          guards.set(
            at,
            server.on("error", () => undefined),
          );
        else if (error.code !== "EADDRNOTAVAIL") isWhole = false;
      }
      return isWhole;
    };
    const ports: Array<number> = [];
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        for (let tries = 0; ports.length < PORTS && tries < 200; tries += 1) {
          const port = 20_000 + (randomBytes(4).readUInt32BE() % 12_000);
          if (given.has(port)) continue;
          given.add(port);
          if ((await areFree(port)) && (await take(port))) ports.push(port);
          else drop(port);
        }
      }),
      () =>
        Effect.sync(() => {
          if (isClean()) ports.forEach(drop);
        }),
    );
    if (ports.length < PORTS) return yield* new NoPorts();
    const guard = Effect.promise(async () => {
      let isWhole = true;
      for (const port of ports) isWhole = (await take(port)) && isWhole;
      return isWhole;
    });
    return { ports, guard };
  });

const LAST_WORDS_MS = 1000;
const IMAGE_MS = 5000;
/** How long a box may take to end once it is told to, and then what it left. */
const LEAVE_MS = 1000;
const SWEEP_MS = 5000;

/** Why there is no answer: its time went by, or the box can give none any more. */
interface Lost {
  readonly lost: "time" | "box";
}
/** The longest line that is an answer: an image, as base64. What is longer was never the keeper's. */
const MAX_LINE = 8 << 20;

/**
 * Opens the box in the scope; closing that ends every process of it. An answer may take `graceMs`
 * longer than a command: past that the box is of no more use, for a command may have stopped the
 * keeper itself.
 */
export const openLiveBox = (
  driver: SandboxDriver["Service"],
  spec: Omit<BoxSpec, "id" | "hide" | "argv">,
  graceMs: number,
) =>
  Effect.gen(function* () {
    const leaks = !driver.capabilities.reclaimsDetached;
    const box = yield* driver.open({
      ...spec,
      id: `live-${randomBytes(6).toString("hex")}`,
      argv: [driver.boxTools.node, "-e", KEEPER, "keep", ...(leaks ? [String(process.pid)] : [])],
      hide: [],
    });
    const asked = new Map<
      number,
      { readonly take: (chunk: Buffer) => void; readonly end: Deferred.Deferred<LiveEnd> }
    >();
    let last = 0;
    let rest = "";
    const ready = yield* Deferred.make<void>();
    // A command could write here too: only an answer to a question is taken, and only to the AI.
    const onLine = (line: string) =>
      Effect.suspend(() => {
        let said: { id?: number; ready?: boolean; data?: unknown; end?: unknown } | null;
        try {
          said = JSON.parse(line) as typeof said;
        } catch {
          return Effect.void;
        }
        if (said?.ready === true) return Deferred.succeed(ready, undefined);
        const question = asked.get(said?.id ?? 0);
        if (question === undefined) return Effect.void;
        if (typeof said?.data === "string") question.take(Buffer.from(said.data, "base64"));
        const end = endIn(said?.end);
        return end === undefined ? Effect.void : Deferred.succeed(question.end, end);
      });
    const reader = yield* Effect.forkScoped(
      Stream.runForEach(box.stdout, (chunk) =>
        Effect.suspend(() => {
          const lines = (rest + Buffer.from(chunk).toString("latin1")).split("\n");
          rest = lines.pop()!;
          if (rest.length > MAX_LINE) rest = "";
          return Effect.forEach(lines, onLine, { discard: true });
        }),
      ),
    );
    // The reaper holds this one open: it ends when nothing of the box is left.
    let lastErrors = "";
    const errors = yield* Effect.forkScoped(
      Stream.runForEach(box.stderr, (chunk) =>
        Effect.sync(() => {
          lastErrors = (lastErrors + Buffer.from(chunk).toString("latin1")).slice(-200);
        }),
      ),
    );
    const boxEnd: Effect.Effect<{ readonly box: BoxExit }> = Effect.map(
      Effect.orDie(box.exit),
      (exit) => ({ box: exit }),
    );
    // Before the driver's own end: the keeper ends, then the reaper, whose end closes stderr.
    yield* Effect.addFinalizer(() =>
      leaks
        ? Effect.gen(function* () {
            yield* box.closeStdin;
            // One that is stopped does not hear of that.
            if (Option.isNone(yield* Effect.timeoutOption(boxEnd, LEAVE_MS)))
              yield* Effect.ignore(box.terminate(LEAVE_MS));
            yield* Effect.timeoutOption(Fiber.awaitAll([reader, errors]), SWEEP_MS);
          })
        : Effect.void,
    );
    const isUp = yield* Effect.race(
      Effect.as(Deferred.await(ready), true),
      Effect.as(boxEnd, false),
    );
    if (!isUp) return yield* Effect.die(new Error("the live box did not start"));
    const ask = (
      question:
        | { readonly command: string; readonly timeoutMs: number }
        | { readonly image: string },
      take: (chunk: Buffer) => void,
    ): Effect.Effect<LiveEnd | { readonly box: BoxExit } | Lost> =>
      Effect.gen(function* () {
        const id = ++last;
        const end = yield* Deferred.make<LiveEnd>();
        asked.set(id, { take, end });
        // The box's end may be known before the last it said has been read.
        const gone = Effect.tap(boxEnd, () =>
          Effect.timeoutOption(Fiber.await(reader), LAST_WORDS_MS),
        );
        const lost = (why: Lost["lost"]) => Effect.succeed({ lost: why });
        // Nothing more is heard, or can be said: the box has ended, or is of no use.
        const broken = Effect.race(gone, Effect.andThen(Effect.sleep(LAST_WORDS_MS), lost("box")));
        const ways: ReadonlyArray<Effect.Effect<LiveEnd | { readonly box: BoxExit } | Lost>> = [
          Deferred.await(end),
          gone,
          Effect.andThen(Fiber.await(reader), broken),
          Effect.matchEffect(
            box.writeStdin(Buffer.from(`${JSON.stringify({ id, ...question })}\n`)),
            { onFailure: () => broken, onSuccess: () => Effect.never },
          ),
          Effect.andThen(
            Effect.sleep("image" in question ? IMAGE_MS : question.timeoutMs + graceMs),
            lost("time"),
          ),
        ];
        const first = yield* Effect.raceAll(ways).pipe(
          Effect.ensuring(Effect.sync(() => asked.delete(id))),
        );
        // The answer may have come with the very last that was read.
        return (yield* Deferred.isDone(end)) ? yield* Deferred.await(end) : first;
      });
    let hasEnded = false;
    yield* Effect.forkScoped(
      Effect.andThen(
        boxEnd,
        Effect.sync(() => void (hasEnded = true)),
      ),
    );
    return {
      ask,
      hasEnded: () => hasEnded,
      /** Once its scope is closed: whether it is certain that no process of it is left. */
      isSwept: () => !leaks || lastErrors.endsWith(`${SWEPT}\n`),
    };
  });
