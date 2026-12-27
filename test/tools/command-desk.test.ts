import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Queue,
  Scope,
  Stream,
} from "effect";
import {
  type BoxExit,
  type BoxSpec,
  SandboxDriver,
  SandboxError,
} from "../../src/sandbox/types.ts";
import { openCommandDesk } from "../../src/tools/command-desk.ts";
import { KEEPER } from "../../src/tools/live-box.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";

/*
 * The desk that runs an AI's commands, around stand-in boxes: what box it asks for, what it says
 * of each end, and that none is left when the step is over. Real boxes are in
 * command-desk.it.test.ts.
 */

/** The other addresses of this machine, where a test gives them. */
const nics = vi.hoisted((): { given: ReadonlyArray<string> | undefined } => ({ given: undefined }));
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  return {
    ...os,
    networkInterfaces: () =>
      nics.given === undefined
        ? os.networkInterfaces()
        : { en0: nics.given.map((address) => ({ address, internal: false })) },
  };
});

const root = mkdtempSync(join(tmpdir(), "fck-desk-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const NODE = process.execPath;
const SECRET = "FAKE-login-0a1b2c3d4e5f";
const CLOSED = "No command runs any more: the work was submitted, or its time is over.";

let world = "";
beforeEach(() => {
  world = mkdtempSync(join(root, "world-"));
  mkdirSync(join(world, "checks"));
});

type Files = Readonly<Record<string, string>>;
const put = (dir: string, files: Files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};

interface Said extends Partial<BoxExit> {
  readonly out?: string;
  readonly err?: string;
  /**
   * No answer, half of one with nothing after it, one in two pieces, one after a line too long to
   * be read, or first an end of this form (`null` too).
   */
  readonly answer?: "none" | "torn" | "pieces" | "long" | object | null;
}
/** What a command does, given the folder on the host it works in. */
type Act = (dir: string, command: string) => Effect.Effect<Said | void>;

/** What the keeper of a box was asked to run. */
interface Asked {
  readonly command: string;
  readonly timeoutMs: number;
  readonly box: BoxSpec;
}

let steps = 0;
type Desk = Effect.Success<ReturnType<typeof openCommandDesk>>;

const quiet: Act = () => Effect.void;

const withDesk = <A, E>(
  act: Act,
  use: (tools: {
    /** Its executions run on (`isRunning`), where nothing else is said. */
    readonly desk: Omit<Desk, "run"> & {
      readonly run: (
        execId: string,
        args: unknown,
        isRunning?: Effect.Effect<boolean>,
      ) => Effect.Effect<string>;
    };
    /** A step over a work tree with these files. */
    readonly step: (files: Files, more?: object) => Effect.Effect<Parameters<Desk["open"]>[0]>;
    /** Those of the commands, and what ran in them. */
    readonly boxes: ReadonlyArray<BoxSpec>;
    readonly asked: ReadonlyArray<Asked>;
    readonly clearers: ReadonlyArray<BoxSpec>;
    /** The commands that have ended, however they did. */
    readonly ended: ReadonlyArray<string>;
    /** The boxes of commands that were closed. */
    readonly closed: ReadonlyArray<BoxSpec>;
    /** Ends one of them from within. */
    readonly end: (index: number) => Effect.Effect<void>;
  }) => Effect.Effect<A, E, Scope.Scope>,
  given: {
    readonly remaps?: boolean;
    /** How the box that looks for folders ends, instead of its work. */
    readonly clearer?: Partial<BoxExit>;
    /** What comes before the box of the commands opens. */
    readonly opening?: () => Effect.Effect<void, SandboxError>;
    readonly kit?: string;
    /** What a box answers to a question for an image. */
    readonly image?: (path: string) => object | undefined;
    /** Whether the box could not tell that it has left no process. */
    readonly isUnswept?: boolean;
    /** What happens to what is written to a box. */
    readonly writing?: () => Effect.Effect<void, SandboxError>;
    /** Called as a box is opened, before it is ready. */
    readonly starting?: () => Effect.Effect<void>;
    /** What a box says on its stderr, but that it is swept. */
    readonly errors?: string;
    /** A box that ends before it is ready. */
    readonly isStillborn?: boolean;
    /** Called as a box is told to end, ahead of its driver. */
    readonly told?: () => void;
    /** What a box waits for before it has ended. */
    readonly closing?: () => Effect.Effect<void>;
    readonly options?: Partial<Parameters<typeof openCommandDesk>[0]>;
  } = {},
) => {
  const boxes: Array<BoxSpec> = [];
  const asked: Array<Asked> = [];
  const closed: Array<BoxSpec> = [];
  const ends: Array<Effect.Effect<void>> = [];
  const clearers: Array<BoxSpec> = [];
  const ended: Array<string> = [];
  const driver = Layer.succeed(SandboxDriver, {
    name: given.remaps === true ? "linux-bwrap" : "mac-seatbelt",
    capabilities: {
      remapsPaths: given.remaps === true,
      reclaimsDetached: given.remaps === true,
    },
    boxTools: { node: NODE },
    open: (spec: BoxSpec) =>
      Effect.gen(function* () {
        if (spec.argv[3] !== "keep") {
          clearers.push(spec);
          const [program, ...args] = spec.argv;
          const { status, stdout } = spawnSync(program, args, { cwd: spec.cwd });
          return {
            closeStdin: Effect.void,
            stdout: Stream.make(stdout),
            stderr: Stream.empty,
            exit: Effect.succeed({
              code: status,
              signal: null,
              reason: "exited",
              ...given.clearer,
            }),
          };
        }
        yield* given.opening?.() ?? Effect.void;
        boxes.push(spec);
        const dir = spec.mounts.find(({ box }) => box === spec.cwd)!.host;
        const out = yield* Queue.unbounded<Buffer, Cause.Done>();
        const exit = yield* Deferred.make<BoxExit>();
        ends.push(
          Effect.andThen(
            Deferred.succeed(exit, { code: 9, signal: null, reason: "exited" }),
            Effect.sleep(20),
          ),
        );
        const say = (message: object) =>
          Queue.offer(out, Buffer.from(`${JSON.stringify(message)}\n`));
        const running = new Set<string>();
        yield* Effect.addFinalizer(() =>
          Effect.andThen(
            given.closing?.() ?? Effect.void,
            Effect.sync(() => {
              closed.push(spec);
              ended.push(...running);
            }),
          ),
        );
        const scope = yield* Effect.scope;
        yield* given.starting?.() ?? Effect.void;
        if (given.isStillborn === true) yield* ends.at(-1)!;
        else yield* say({ ready: true });
        const answer = (id: number, command: string) =>
          Effect.gen(function* () {
            running.add(command);
            const said = (yield* act(dir, command)) ?? {};
            running.delete(command);
            ended.push(command);
            for (const text of [said.out, said.err])
              if (text !== undefined)
                yield* say({ id, data: Buffer.from(text).toString("base64") });
            const { code = 0, signal = null, reason = "exited" } = said;
            if (said.answer === "none") return undefined;
            if (said.answer === "torn") {
              yield* Queue.offer(out, Buffer.from(`{"id":${id},"end":{"co`));
              return yield* Queue.end(out);
            }
            if (said.answer === "pieces") {
              const line = Buffer.from(`${JSON.stringify({ id, end: { code } })}\n`);
              yield* Queue.offer(out, line.subarray(0, 9));
              yield* Effect.sleep(20);
              return yield* Queue.offer(out, line.subarray(9));
            }
            if (said.answer === "long") yield* Queue.offer(out, Buffer.alloc((8 << 20) + 1, "x"));
            else if (said.answer !== undefined) yield* say({ id, end: said.answer });
            if (reason === "exited" || reason === "timeout")
              return yield* say({ id, end: { code, signal, isLate: reason === "timeout" } });
            // The box itself ended.
            yield* Queue.end(out);
            return yield* Deferred.succeed(exit, { code, signal, reason });
          });
        return {
          writeStdin: (bytes: Buffer) => {
            if (given.writing !== undefined) return given.writing();
            const { id, command, timeoutMs, image } = JSON.parse(bytes.toString("utf8")) as {
              readonly id: number;
              readonly command: string;
              readonly timeoutMs: number;
              readonly image?: string;
            };
            if (image !== undefined) {
              const shown = given.image?.(image);
              return shown === undefined ? Effect.void : say({ id, ...shown });
            }
            asked.push({ command, timeoutMs, box: spec });
            return Effect.forkIn(answer(id, command), scope);
          },
          closeStdin: Effect.andThen(
            Effect.andThen(
              Effect.sync(() => given.told?.()),
              Deferred.succeed(exit, { code: 0, signal: null, reason: "exited" }),
            ),
            Queue.end(out),
          ),
          stdout: Stream.fromQueue(out),
          stderr:
            given.isUnswept === true
              ? Stream.empty
              : Stream.make(Buffer.from(given.errors ?? "swept\n")),
          exit: Deferred.await(exit),
        };
      }),
  } as never);
  const trees = treeStoreLayer({ gitDir: join(world, "trees.git"), scratch: join(world, "tmp") });
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* TreeStore;
        const options = {
          toolchain: { commands: { node: NODE }, path: ["/tools"], mounts: ["/tools"] },
          lockfile: null,
          scratch: join(world, "checks"),
          reports: join(world, "reports"),
          drainMs: 200,
          ...given.options,
        };
        const opened = yield* openCommandDesk(options, given.kit);
        const desk = {
          ...opened,
          run: (execId: string, args: unknown, isRunning = Effect.succeed(true)) =>
            opened.run(execId, args, isRunning),
        };
        const step = (files: Files, more: object = {}) =>
          Effect.gen(function* () {
            const name = `x${++steps}`;
            const from = join(world, `from-${name}`);
            mkdirSync(from);
            put(from, files);
            const tree = yield* store.snapshot(from, EMPTY_TREE);
            const work = join(world, `work-${name}`);
            yield* store.materialize(tree, work);
            return {
              execId: name,
              baseTreeSha: tree,
              inputTreeSha: tree,
              work,
              writable: true,
              deadline: Date.now() + 3_600_000,
              knownSecrets: [SECRET],
              ...more,
            };
          }).pipe(Effect.orDie);
        return yield* use({
          desk,
          step,
          boxes,
          asked,
          clearers,
          ended,
          closed,
          end: (at) => ends[at]!,
        });
      }),
    ).pipe(Effect.provide(Layer.merge(driver, trees))),
  );
};

describe("the box of a step's commands", () => {
  it("has the AI's work, the checks' tools and a HOME of its own, and no network", async () => {
    await withDesk(quiet, ({ desk, step, boxes, asked }) =>
      Effect.gen(function* () {
        const given = yield* step({ "a.txt": "1" });
        yield* desk.open(given);
        yield* desk.run(given.execId, { command: "npm test | cat" });
        expect(asked).toEqual([{ command: "npm test | cat", timeoutMs: 120_000, box: boxes[0] }]);
        const [box] = boxes;
        const { HOME } = box!.env;
        expect(box).toEqual({
          id: expect.stringMatching(/^live-[0-9a-f]{12}$/),
          argv: [NODE, "-e", KEEPER, "keep", String(process.pid)],
          cwd: given.work,
          mounts: [
            { host: "/tools", box: "/tools", mode: "ro" },
            { host: given.work, box: given.work, mode: "rw" },
            { host: HOME, box: HOME, mode: "rw" },
          ],
          hide: [],
          env: expect.objectContaining({ CI: "1" }),
          network: { kind: "none" },
          limits: {
            memoryMaxBytes: 4 * 2 ** 30,
            tasksMax: 1024,
            cpuQuotaPercent: 400,
            // The step's time, not a command's.
            runtimeMaxSec: 3600,
          },
        });
        expect(desk.view).toBeUndefined();
        expect(HOME).toMatch(new RegExp(`^${join(world, "checks")}/`));
        expect(box!.env.PATH!.split(":")).toEqual(
          expect.arrayContaining(["/tools", `${given.work}/node_modules/.bin`]),
        );
        expect(JSON.stringify(box)).not.toContain(SECRET);
      }),
    );
    expect(readdirSync(join(world, "checks"))).toEqual([]);
  });

  it("sees the work where the AI's box does, on a system that can", async () => {
    await withDesk(
      quiet,
      ({ desk, step, boxes }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          yield* desk.open(given);
          yield* desk.run(given.execId, { command: "ls" });
          expect(boxes[0]!.cwd).toBe("/work");
          // No reaper: all of such a box ends with it.
          expect(boxes[0]!.argv).toEqual([NODE, "-e", KEEPER, "keep"]);
          expect(boxes[0]!.mounts).toContainEqual({ host: given.work, box: "/work", mode: "rw" });
          expect(boxes[0]!.env.PATH).toContain("/work/node_modules/.bin");
        }),
      { remaps: true },
    );
  });

  it("runs no longer than was asked, nor than the step has left, and not at all after it", async () => {
    await withDesk(quiet, ({ desk, step, asked: ran }) =>
      Effect.gen(function* () {
        const now = Date.now();
        for (const deadline of [now + 3_600_000, now + 30_500, now - 1000]) {
          const given = yield* step({ "a.txt": "1" }, { deadline });
          yield* desk.open(given);
          const said = yield* desk.run(given.execId, { command: "ls", timeoutSeconds: 300 });
          expect(said === CLOSED).toBe(deadline < now);
        }
        const [asked, left, over] = ran.map(({ timeoutMs }) => timeoutMs);
        expect(asked).toBe(300_000);
        expect(left).toBeGreaterThan(20_000);
        expect(left).toBeLessThanOrEqual(30_500);
        expect(ran[1]!.box.limits.runtimeMaxSec).toBeLessThanOrEqual(31);
        expect(over).toBeUndefined();
      }),
    );
  });

  it("keeps its HOME from one command to the next, and shares nothing with another AI", async () => {
    await withDesk(quiet, ({ desk, step, boxes, asked }) =>
      Effect.gen(function* () {
        const steps = [
          yield* step({ "a.txt": "1" }, { writable: false }),
          yield* step({ "a.txt": "1" }, { writable: false }),
        ];
        for (const one of steps) yield* desk.open(one);
        // As two reviewers do: at the same time.
        yield* Effect.forEach(
          [...steps, ...steps],
          ({ execId }) => desk.run(execId, { command: execId }),
          { concurrency: "unbounded" },
        );
        const placesOf = (id: string) =>
          new Set(
            asked
              .filter(({ command }) => command === id)
              .flatMap(({ box }) => [box.cwd, box.env.HOME!]),
          );
        const [one, two] = steps.map(({ execId }) => placesOf(execId));
        expect([one!.size, two!.size]).toEqual([2, 2]);
        expect([asked.length, boxes.length]).toEqual([4, 2]);
        expect([...one!].filter((path) => two!.has(path))).toEqual([]);
      }),
    );
    expect(readdirSync(join(world, "checks"))).toEqual([]);
  });

  it("changes the work of an AI that writes, and only a copy of one that reads", async () => {
    await withDesk(
      (dir) =>
        Effect.sync(() => {
          const said = readFileSync(join(dir, "a.txt"), "utf8");
          writeFileSync(join(dir, "a.txt"), `${said}+`);
          return { out: said };
        }),
      ({ desk, step }) =>
        Effect.gen(function* () {
          for (const [writable, left] of [
            [true, "1++"],
            [false, "1"],
          ] as const) {
            const given = yield* step({ "a.txt": "1" }, { writable });
            yield* desk.open(given);
            yield* desk.run(given.execId, { command: "x" });
            expect(yield* desk.run(given.execId, { command: "x" })).toMatch(/\n1\+$/);
            expect(readFileSync(join(given.work, "a.txt"), "utf8")).toBe(left);
          }
        }),
    );
  });
});

describe("what an AI is told of its command", () => {
  const told = (said: Said, args: unknown = { command: "x", timeoutSeconds: 9 }) =>
    withDesk(
      () => Effect.succeed(said),
      ({ desk, step }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          yield* desk.open(given);
          return yield* desk.run(given.execId, args);
        }),
    );

  it.each<[Said, RegExp]>([
    [{ code: 0, out: "fine\n" }, /^exit code 0 \(\d+\.\d s\)\nfine\n$/],
    [{ code: 3, err: "bad\n" }, /^exit code 3 \(\d+\.\d s\)\nbad\n$/],
    [
      { code: null, signal: "SIGSEGV" },
      /^exit code none \(SIGSEGV\) \(\d+\.\d s\)\n\[no output\]$/,
    ],
    [{ reason: "timeout", out: "a" }, /^stopped after 9 s: it did not end in time \(.*\)\na$/],
    [{ reason: "oom" }, /^stopped: it used more memory than it may \(/],
    [{ reason: "terminated" }, /^stopped \(terminated\) \(/],
  ])("says how it ended: %j", async (said, words) => {
    expect(await told(said)).toMatch(words);
  });

  it("hides what is known to be secret", async () => {
    const said = await told({ out: `login ${SECRET} end` });
    expect(said).not.toContain(SECRET);
    expect(said).toMatch(/login .* end$/);
  });

  it("gives the start and, of the rest, the end of a long output", async () => {
    const said = await told({ out: `first${"x".repeat(100_000)}last` });
    expect(said).toContain("\nfirst");
    expect(said).toMatch(/last$/);
    expect(said.length).toBeGreaterThan(20_000);
    expect(said.length).toBeLessThan(26_000);
  });

  // A secret the output is cut through: no part of it is left on either side.
  it.each([1, 8, 23])("hides one that is cut after its first %i characters", async (part) => {
    const text = (length: number) => "word ".repeat(length).slice(0, length);
    const told4 = async (out: string) => {
      const said = await told({ out });
      expect(said).toContain("bytes of output were cut here");
      return said;
    };
    const head = 4 << 10;
    const tail = 20 << 10;
    const atHead = await told4(`${text(head - part)}${SECRET}${text(90_000)}`);
    const atTail = await told4(`${text(90_000)}${SECRET}${text(tail - (SECRET.length - part))}`);
    for (const said of [atHead, atTail])
      for (const piece of [SECRET.slice(0, Math.min(part, 4)), SECRET.slice(-4)])
        if (piece.length === 4) expect(said).not.toContain(piece);
  });

  it("says why it was not run, with no box opened", async () => {
    await withDesk(quiet, ({ desk, step, boxes }) =>
      Effect.gen(function* () {
        const given = yield* step({ "a.txt": "1" });
        yield* desk.open(given);
        expect(yield* desk.run(given.execId, {})).toBe(
          "Not run: command must be a shell command line.",
        );
        expect(yield* desk.run("another", { command: "x" })).toBe(CLOSED);
        expect(boxes).toEqual([]);
      }),
    );
  });

  it("says that a box that did not start is the factory's fault, and runs the next", async () => {
    let tries = 0;
    await withDesk(
      () => Effect.succeed({ out: "ok" }),
      ({ desk, step }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          const session = yield* desk.open(given);
          const first = yield* desk.run(given.execId, { command: "x" });
          expect(first).toMatch(/could not be started.*factory's fault/);
          expect(first).not.toContain("/host/path");
          expect(session.busy()).toBe(false);
          expect(yield* desk.run(given.execId, { command: "x" })).toMatch(/ok$/);
        }),
      {
        opening: () =>
          ++tries === 1
            ? Effect.fail(new SandboxError({ kind: "LaunchFailed", message: "/host/path" }))
            : Effect.void,
      },
    );
  });

  it("says that the box ended with it, and gives the next command another", async () => {
    let tries = 0;
    await withDesk(
      () => Effect.succeed(++tries === 2 ? { out: "big", reason: "oom" } : { out: "ok" }),
      ({ desk, step, boxes, closed }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          yield* desk.open(given);
          const run = desk.run(given.execId, { command: "x" });
          expect(yield* run).not.toContain("sandbox ended");
          expect(yield* run).toMatch(
            /^stopped: it used more memory than it may \(.*\)\n\[the sandbox ended with it, .*the next command gets a new one\]\nbig$/,
          );
          expect([boxes.length, closed.length]).toEqual([1, 1]);
          expect(yield* run).toMatch(/^exit code 0 \(.*\)\nok$/);
          expect([boxes.length, closed.length]).toEqual([2, 1]);
          // What the first command left is there still.
          expect(boxes[1]!.env.HOME).toBe(boxes[0]!.env.HOME);
        }),
    );
  });

  it("runs a command in another box, and says so, where the one before had ended by itself", async () => {
    await withDesk(
      () => Effect.succeed({ out: "ok" }),
      ({ desk, step, boxes, closed, end }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          yield* desk.open(given);
          const run = desk.run(given.execId, { command: "x" });
          yield* run;
          yield* end(0);
          expect(yield* run).toMatch(
            /^exit code 0 \(.*\)\n\[the sandbox had ended: this command ran in a new one, .*\]\nok$/,
          );
          expect([boxes.length, closed.length]).toEqual([2, 1]);
          expect(yield* run).toMatch(/^exit code 0 \(.*\)\nok$/);
        }),
    );
  });

  it("says that it may be otherwise with what ran in the background, where that is not known", async () => {
    let tries = 0;
    await withDesk(
      () => Effect.succeed(++tries === 1 ? { reason: "oom" } : { out: "ok" }),
      ({ desk, step, end }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          yield* desk.open(given);
          const run = desk.run(given.execId, { command: "x" });
          expect(yield* run).toMatch(/\n\[the sandbox ended with it: .* may still run\]\n/);
          yield* run;
          yield* end(1);
          expect(yield* run).toMatch(
            /\n\[the sandbox had ended: this command ran in a new one\. .* may still run\]\nok$/,
          );
        }),
      { isUnswept: true },
    );
  });

  it("does not take the end of the box for the command's own", async () => {
    await withDesk(
      () => Effect.never,
      ({ desk, step, end, asked }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          yield* desk.open(given);
          const said = yield* Effect.forkChild(desk.run(given.execId, { command: "x" }), {
            startImmediately: true,
          });
          while (asked.length === 0) yield* Effect.sleep(5);
          yield* end(0);
          const text = yield* Fiber.join(said);
          expect(text).toMatch(/^stopped: the sandbox ended .* is not known \(/);
          expect(text).not.toContain("exit code");
        }),
    );
  });

  it.each<[string, Said, RegExp]>([
    ["does not answer", { answer: "none" }, /^stopped after 1 s: .* its result is not known \(/],
    ["stops in the midst of a line", { answer: "torn" }, /^stopped: .* its result is not known \(/],
  ])("is given up on, box and all, where the box %s", async (_, first, words) => {
    let tries = 0;
    await withDesk(
      () => Effect.succeed(++tries === 1 ? first : { out: "ok" }),
      ({ desk, step, boxes, closed }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          const session = yield* desk.open(given);
          const run = desk.run(given.execId, { command: "x", timeoutSeconds: 1 });
          expect(yield* run).toMatch(words);
          expect(session.busy()).toBe(false);
          expect(closed).toHaveLength(1);
          expect(yield* run).toMatch(/^exit code 0 \(.*\)\nok$/);
          expect(boxes).toHaveLength(2);
        }),
    );
  });

  it("takes no end for one that has not its form", async () => {
    const forged = [
      { code: "0" },
      { code: -1 },
      { code: 256 },
      null,
      { signal: "SIG KILL" },
      { signal: "a SIGKILL" },
      { signal: "SIGKILL it" },
      { signal: "x".repeat(50) },
      { isLate: 1 },
      { error: "x".repeat(2000) },
      { error: {} },
      [],
      "no object",
    ];
    let at = 0;
    await withDesk(
      () => Effect.succeed({ answer: forged[at++] as object | null, code: 7, out: "ok" }),
      ({ desk, step }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          yield* desk.open(given);
          for (const one of forged)
            expect(yield* desk.run(given.execId, { command: "x" }), JSON.stringify(one)).toMatch(
              /^exit code 7 \(.*\)\nok$/,
            );
        }),
    );
  });

  it("takes the highest code there is, and the longest words of a keeper", async () => {
    expect(await told({ code: 255 })).toMatch(/^exit code 255 \(/);
    const words = "x".repeat(500);
    expect(await told({ answer: { error: words } })).toContain(`exit code none (${words}) (`);
  });

  it("reads an answer that came in pieces, and one after a line too long to be any", async () => {
    expect(await told({ answer: "pieces", code: 3 })).toMatch(/^exit code 3 \(/);
    expect(await told({ answer: "long", code: 4 })).toMatch(/^exit code 4 \(/);
  });

  it("says that a box which ended before it was ready did not start", async () => {
    await withDesk(
      quiet,
      ({ desk, step, asked }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          yield* desk.open(given);
          expect(yield* desk.run(given.execId, { command: "x" })).toMatch(/could not be started/);
          expect(asked).toEqual([]);
        }),
      { isStillborn: true },
    );
  });

  it("goes by the very last that the box said, for whether all of it is gone", async () => {
    for (const [errors, isSwept] of [
      ["a warning\nswept\n", true],
      ["swept\nand more\n", false],
    ] as const)
      await withDesk(
        () => Effect.succeed({ reason: "oom" }),
        ({ desk, step }) =>
          Effect.gen(function* () {
            const given = yield* step({ "a.txt": "1" });
            yield* desk.open(given);
            const said = yield* desk.run(given.execId, { command: "x" });
            expect(said.includes("may still run"), errors).toBe(!isSwept);
          }),
        { errors },
      );
  });

  it("tells a box to end before its driver ends it, where what left its group would stay", async () => {
    for (const remaps of [false, true]) {
      const order: Array<string> = [];
      await withDesk(
        quiet,
        ({ desk, step }) =>
          Effect.gen(function* () {
            const given = yield* step({ "a.txt": "1" });
            const session = yield* desk.open(given);
            yield* desk.run(given.execId, { command: "x" });
            yield* session.close;
          }),
        {
          remaps,
          told: () => void order.push("told"),
          closing: () => Effect.sync(() => void order.push("ended")),
        },
      );
      expect(order).toEqual(remaps ? ["ended"] : ["told", "ended"]);
    }
  });

  it.each<[string, () => Effect.Effect<void, SandboxError>]>([
    ["fails", () => Effect.fail(new SandboxError({ kind: "LaunchFailed", message: "EPIPE" }))],
    ["never ends", () => Effect.never],
  ])("is given up on where writing to the box %s", async (_, writing) => {
    await withDesk(
      quiet,
      ({ desk, step, closed }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          yield* desk.open(given);
          expect(yield* desk.run(given.execId, { command: "x", timeoutSeconds: 1 })).toMatch(
            /^stopped.* its result is not known \(/,
          );
          expect(closed).toHaveLength(1);
        }),
      { writing },
    );
  });

  it("hides a secret in why it could not begin", async () => {
    const said = await told({ answer: { error: `spawn ${SECRET} E2BIG` } });
    expect(said).toMatch(/^exit code none \(spawn .* E2BIG\)/);
    expect(said).not.toContain(SECRET);
  });

  it("says that its time is over, where the box ended with the step", async () => {
    await withDesk(
      () => Effect.as(Effect.sleep(300), { reason: "timeout" as const, code: null }),
      ({ desk, step }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" }, { deadline: Date.now() + 500 });
          yield* desk.open(given);
          expect(yield* desk.run(given.execId, { command: "x" })).toMatch(/^stopped after 120 s/);
        }),
    );
    await withDesk(
      () => Effect.as(Effect.sleep(600), { reason: "terminated" as const }),
      ({ desk, step }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" }, { deadline: Date.now() + 500 });
          yield* desk.open(given);
          expect(yield* desk.run(given.execId, { command: "x" })).toBe(CLOSED);
        }),
    );
  });
});

describe("a step's commands with a browser", () => {
  const KIT = "/kits/browser-1";
  const PNG = Buffer.from("89504e470d0a1a0a00", "hex");

  it("have it to read, its tool on their PATH, and four ports, of the box alone where it has its own", async () => {
    for (const remaps of [false, true])
      await withDesk(
        quiet,
        ({ desk, step, boxes }) =>
          Effect.gen(function* () {
            const steps = [yield* step({ "a.txt": "1" }), yield* step({ "a.txt": "1" })];
            for (const one of steps) {
              yield* desk.open(one);
              yield* desk.run(one.execId, { command: "x" });
            }
            const ports = boxes.map((box) => box.appPorts!);
            expect(ports.map(({ length }) => length)).toEqual([4, 4]);
            if (remaps) expect(ports[0]).toEqual([21_001, 21_002, 21_003, 21_004]);
            else expect(new Set(ports.flat()).size).toBe(8);
            for (const box of boxes) {
              expect(box.mounts).toContainEqual({ host: KIT, box: KIT, mode: "ro" });
              expect(box.env.PATH!.split(":")[0]).toBe(`${KIT}/bin`);
              expect(box.env.PORT).toBe(String(box.appPorts![0]));
              expect(box.env.FCK_PORTS).toBe(box.appPorts!.join(" "));
              expect(box.network).toEqual({ kind: "none" });
            }
          }),
        { kit: KIT, remaps },
      );
  });

  it("run in another box, on other ports, where one of these is open to others", async () => {
    nics.given = [];
    const other = createServer();
    try {
      await withDesk(
        () => Effect.succeed({ out: "ok" }),
        ({ desk, step, boxes, asked, closed }) =>
          Effect.gen(function* () {
            const given = yield* step({ "a.txt": "1" });
            yield* desk.open(given);
            const run = desk.run(given.execId, { command: "x" });
            yield* run;
            const port = boxes[0]!.appPorts![1]!;
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve) =>
                  other.listen({ port, host: "127.0.0.1", exclusive: true }, resolve),
                ),
            );
            nics.given = ["127.0.0.1"];
            expect(yield* run).toMatch(/^exit code 0 .*\n\[the sandbox had ended: .*\]\nok$/);
            expect(closed).toEqual([boxes[0]]);
            expect(boxes[1]!.appPorts).not.toContain(port);
            // Nowhere is there one that is ours alone.
            nics.given = ["127.0.0.1", "127.1"];
            expect(yield* run).toMatch(/^Not run: no ports of this machine/);
            expect([boxes.length, closed.length, asked.length]).toEqual([2, 2, 2]);
            nics.given = [];
            expect(yield* run).toMatch(/^exit code 0/);
          }),
        { kit: KIT },
      );
    } finally {
      nics.given = undefined;
      other.close();
    }
  });

  it("show an image, and say why there is none", async () => {
    const answers: Readonly<Record<string, object>> = {
      "a.png": { data: PNG.toString("base64"), end: {} },
      "a.txt": { data: Buffer.from("text").toString("base64"), end: {} },
      "big.png": { data: Buffer.concat([PNG, Buffer.alloc(3 << 20)]).toString("base64"), end: {} },
      "secret.png": {
        data: Buffer.concat([PNG, Buffer.from(`..${SECRET}..`)]).toString("base64"),
        end: {},
      },
      secret: { end: { error: `ENOENT: ${SECRET}` } },
      gone: { end: { error: "ENOENT: gone" } },
    };
    await withDesk(
      quiet,
      ({ desk, step }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          const session = yield* desk.open(given);
          const view = (path: unknown) => desk.view!(given.execId, { path });
          expect(yield* view("a.png")).toBe("No command has run yet: there is no image.");
          yield* desk.run(given.execId, { command: "x" });
          expect(yield* view("a.png")).toEqual({ mimeType: "image/png", data: PNG });
          expect(yield* view("a.txt")).toBe("Not shown: it is no PNG or JPEG file.");
          expect(yield* view("big.png")).toBe("Not shown: it has more than 3 MB.");
          expect(yield* view("secret.png")).toBe("Not shown: a login is written in it.");
          expect(yield* view("secret")).toBe("Not shown: ENOENT: …");
          expect(yield* view("gone")).toBe("Not shown: ENOENT: gone");
          for (const bad of ["", 1, "a\0", undefined])
            expect(yield* view(bad)).toBe("Not shown: path must be the path of a file.");
          expect(yield* desk.view!("another", { path: "a.png" })).toBe(CLOSED);
          yield* session.close;
          expect(yield* view("a.png")).toBe(CLOSED);
        }),
      { kit: KIT, image: (path) => answers[path]! },
    );
  });
});

describe("a box that says nothing of an image", () => {
  it("is given up on soon, and the next command gets another", async () => {
    await withDesk(
      () => Effect.succeed({ out: "ok" }),
      ({ desk, step, boxes, closed }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          yield* desk.open(given);
          const run = desk.run(given.execId, { command: "x" });
          yield* run;
          expect(yield* desk.view!(given.execId, { path: "a.png" })).toBe(
            "Not shown: the sandbox did not answer.",
          );
          expect(closed).toHaveLength(1);
          expect(yield* run).toContain("this command ran in a new one");
          expect(boxes).toHaveLength(2);
        }),
      { kit: "/kits/browser-1", image: () => undefined },
    );
  });

  it.each(["command", "close"])(
    "has ended for certain before the next %s goes on",
    async (next) => {
      const closing = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      await withDesk(
        () => Effect.succeed({ out: "ok" }),
        ({ desk, step, boxes, asked, closed }) =>
          Effect.gen(function* () {
            const given = yield* step({ "a.txt": "1" });
            const session = yield* desk.open(given);
            const run = desk.run(given.execId, { command: "x" });
            yield* run;
            const image = yield* Effect.forkChild(desk.view!(given.execId, { path: "a.png" }), {
              startImmediately: true,
            });
            yield* Deferred.await(closing);
            const after = yield* Effect.forkChild(next === "command" ? run : session.close, {
              startImmediately: true,
            });
            yield* Effect.sleep(100);
            expect([boxes.length, asked.length, closed.length]).toEqual([1, 1, 0]);
            expect(after.pollUnsafe()).toBeUndefined();
            yield* Deferred.succeed(release, undefined);
            const said = yield* Fiber.join(after);
            expect(closed[0]).toBe(boxes[0]);
            if (next === "command") {
              expect(said).toMatch(/^exit code 0 .*\n\[the sandbox had ended: .*\]\nok$/);
              expect(yield* Fiber.join(image)).toBe("Not shown: the sandbox did not answer.");
              expect([boxes.length, asked.length]).toEqual([2, 2]);
            } else {
              expect(yield* Fiber.join(image)).toBe(CLOSED);
              expect(yield* run).toBe(CLOSED);
              expect(boxes).toHaveLength(1);
            }
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
        {
          kit: "/kits/browser-1",
          image: () => undefined,
          closing: () =>
            Effect.andThen(Deferred.succeed(closing, undefined), Deferred.await(release)),
        },
      );
    },
    20_000,
  );

  it("is asked for one in its turn, and not at all once the step's time is over", async () => {
    const PNG = Buffer.from("89504e470d0a1a0a00", "hex");
    for (const isLate of [false, true]) {
      const looked: Array<string> = [];
      const release = Effect.runSync(Deferred.make<void>());
      await withDesk(
        (_, command) => (command === "slow" ? Deferred.await(release) : Effect.void),
        ({ desk, step, asked }) =>
          Effect.gen(function* () {
            const deadline = Date.now() + (isLate ? 1000 : 60_000);
            const given = yield* step({ "a.txt": "1" }, { deadline });
            yield* desk.open(given);
            const view = desk.view!(given.execId, { path: "a.png" });
            const slow = yield* Effect.forkChild(desk.run(given.execId, { command: "slow" }), {
              startImmediately: true,
            });
            while (asked.length === 0) yield* Effect.sleep(5);
            const calls = yield* Effect.forEach([view, view], (call) =>
              Effect.forkChild(call, { startImmediately: true }),
            );
            // The one who asked for the first has gone: it takes nobody's turn.
            yield* Fiber.interrupt(calls[0]!);
            yield* Effect.sleep(isLate ? deadline - Date.now() + 20 : 50);
            expect(looked).toEqual([]);
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(slow);
            const seen = yield* Fiber.join(calls[1]!);
            expect(seen).toEqual(isLate ? CLOSED : { mimeType: "image/png", data: PNG });
            if (isLate) expect(looked).toEqual([]);
            else expect(yield* desk.run(given.execId, { command: "x" })).toMatch(/^exit code 0/);
          }),
        {
          kit: "/kits/browser-1",
          image: (path) => {
            looked.push(path);
            return { data: PNG.toString("base64"), end: {} };
          },
        },
      );
    }
  });
});

describe("a box that did not start", () => {
  it.each(["box", "ports"])("gives the ports back that it took, for want of %s", async (lacks) => {
    const guards = new Set<Server>();
    const listen = vi.spyOn(Server.prototype, "listen");
    let looks = 0;
    const given = Object.getOwnPropertyDescriptor(nics, "given")!;
    // Two ports are ours on each address, and then none is.
    Object.defineProperty(nics, "given", {
      configurable: true,
      get: () => (lacks === "box" || ++looks <= 4 ? ["127.0.0.1"] : ["127.0.0.1", "127.1"]),
    });
    try {
      await withDesk(
        quiet,
        ({ desk, step, boxes }) =>
          Effect.gen(function* () {
            const one = yield* step({ "a.txt": "1" });
            yield* desk.open(one);
            expect(yield* desk.run(one.execId, { command: "x" })).toMatch(
              lacks === "box" ? /could not be started/ : /^Not run: no ports/,
            );
            expect(boxes).toEqual([]);
            for (const server of listen.mock.contexts) guards.add(server as Server);
            expect(guards.size).toBeGreaterThan(4);
            expect([...guards].filter(({ listening }) => listening)).toHaveLength(0);
          }),
        {
          kit: "/kits/browser-1",
          opening: () => Effect.fail(new SandboxError({ kind: "LaunchFailed", message: "no" })),
        },
      );
    } finally {
      Object.defineProperty(nics, "given", given);
      listen.mockRestore();
    }
  });
});

describe("the end of an AI's commands", () => {
  /** Commands that run until they are stopped, and how to wait for so many to have begun. */
  const endless = () => {
    let begun = 0;
    const act: Act = () =>
      Effect.andThen(
        Effect.sync(() => {
          begun += 1;
        }),
        Effect.never,
      );
    const until = (count: number) =>
      Effect.gen(function* () {
        while (begun < count) yield* Effect.sleep(5);
      });
    return { act, until, begun: () => begun };
  };

  it("ends what runs and what waits, and takes no more", async () => {
    const { act, until, begun } = endless();
    await withDesk(act, ({ desk, step, boxes, asked: asked1, ended }) =>
      Effect.gen(function* () {
        const given = yield* step({ "a.txt": "1" });
        const session = yield* desk.open(given);
        expect(session.busy()).toBe(false);
        expect(desk.has(given.execId)).toBe(true);
        const asked = yield* Effect.forEach(["one", "two"], (command) =>
          Effect.forkChild(desk.run(given.execId, { command }), { startImmediately: true }),
        );
        yield* until(1);
        yield* Effect.sleep(50);
        // One at a time: the second waits for the first.
        expect(begun()).toBe(1);
        expect(session.busy()).toBe(true);
        yield* session.close;
        expect(ended).toEqual(["one"]);
        expect(yield* Effect.forEach(asked, Fiber.join)).toEqual([CLOSED, CLOSED]);
        expect(session.busy()).toBe(false);
        expect(yield* desk.run(given.execId, { command: "three" })).toBe(CLOSED);
        expect(asked1).toHaveLength(1);
        expect(boxes).toHaveLength(1);
        yield* session.close;
      }),
    );
  });

  it("starts none that waited past the step's time, or its submission", async () => {
    for (const over of ["time", "submission"]) {
      let runs = true;
      const release = Effect.runSync(Deferred.make<void>());
      await withDesk(
        () => Deferred.await(release),
        ({ desk, step, asked: ran }) =>
          Effect.gen(function* () {
            const deadline = Date.now() + (over === "time" ? 1000 : 60_000);
            const given = yield* step({ "a.txt": "1" }, { deadline });
            yield* desk.open(given);
            const asked = yield* Effect.forEach(["one", "two"], (command) =>
              Effect.forkChild(
                desk.run(
                  given.execId,
                  { command },
                  Effect.sync(() => runs),
                ),
                { startImmediately: true },
              ),
            );
            while (ran.length === 0) yield* Effect.sleep(5);
            if (over === "time") yield* Effect.sleep(deadline - Date.now() + 20);
            else runs = false;
            yield* Deferred.succeed(release, undefined);
            const [one, two] = yield* Effect.forEach(asked, Fiber.join);
            expect(one).toMatch(/^exit code 0/);
            expect(two).toBe(CLOSED);
            expect(ran).toHaveLength(1);
            // Not even its folder is made ready.
            const late = yield* step({ "a.txt": "1" }, { writable: false });
            yield* desk.open(late);
            const before = readdirSync(join(world, "checks"));
            const said = yield* desk.run(late.execId, { command: "x" }, Effect.succeed(false));
            expect(said).toBe(CLOSED);
            expect(readdirSync(join(world, "checks"))).toEqual(before);
          }),
      );
    }
  });

  it("sends none to a box that was opened while the work was submitted, or its time ran out", async () => {
    for (const over of ["submission", "time"]) {
      let runs = true;
      await withDesk(
        () => Effect.succeed({ out: "ok" }),
        ({ desk, step, boxes, asked }) =>
          Effect.gen(function* () {
            const deadline = Date.now() + (over === "time" ? 600 : 60_000);
            const given = yield* step({ "a.txt": "1" }, { deadline });
            yield* desk.open(given);
            const isRunning = Effect.sync(() => runs);
            expect(yield* desk.run(given.execId, { command: "x" }, isRunning)).toBe(CLOSED);
            expect(boxes).toHaveLength(1);
            expect(asked).toEqual([]);
          }),
        {
          starting: () =>
            over === "time" ? Effect.sleep(700) : Effect.sync(() => void (runs = false)),
        },
      );
    }
  });

  it("goes with the step, when that is cancelled", async () => {
    const { act, until } = endless();
    await withDesk(act, ({ desk, step, ended }) =>
      Effect.gen(function* () {
        const given = yield* step({ "a.txt": "1" });
        const scope = yield* Scope.make();
        yield* desk.open(given).pipe(Scope.provide(scope));
        const asked = yield* Effect.forkChild(desk.run(given.execId, { command: "one" }), {
          startImmediately: true,
        });
        yield* until(1);
        yield* Scope.close(scope, Exit.interrupt(0));
        expect(ended).toEqual(["one"]);
        expect(yield* Fiber.join(asked)).toBe(CLOSED);
        expect(desk.has(given.execId)).toBe(false);
        expect(yield* desk.run(given.execId, { command: "two" })).toBe(CLOSED);
        expect(readdirSync(join(world, "checks"))).toEqual([]);
      }),
    );
  });

  it("is not the end of the call that asked: the command goes on, and is known to", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    await withDesk(
      () => Effect.as(Deferred.await(release), { out: "ok" }),
      ({ desk, step, asked: ran, ended }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          const session = yield* desk.open(given);
          const asked = yield* Effect.forkChild(desk.run(given.execId, { command: "one" }), {
            startImmediately: true,
          });
          while (ran.length === 0) yield* Effect.sleep(5);
          yield* Fiber.interrupt(asked);
          expect(session.busy()).toBe(true);
          expect(ended).toEqual([]);
          yield* Deferred.succeed(release, undefined);
          while (session.busy()) yield* Effect.sleep(5);
          expect(ended).toEqual(["one"]);
        }),
    );
  });
});

describe("what a command leaves that is no work", () => {
  const LEFT: Files = {
    "node_modules/a/index.js": "a",
    "node_modules/a/node_modules/b/index.js": "b",
    "packages/x/node_modules/c/index.js": "c",
    "packages/x/src/new.js": "new",
    "test/fixture/.git/HEAD": "ref",
    "test/fixture/a.txt": "kept",
    "test/module/.git": "gitdir: elsewhere",
    "test/upper/.GIT/HEAD": "ref",
    ".git/HEAD": "ref",
  };
  const leaves =
    (files: Files): Act =>
    (dir) =>
      Effect.sync(() => put(dir, files));
  const pathsIn = (dir: string): ReadonlyArray<string> =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
      .toSorted();
  const KEPT = ["a.txt", "packages/x/src/new.js", "test/fixture/a.txt"];

  it.each([false, true])(
    "is thrown away before the work is sealed: packages and repositories (remaps: %s)",
    async (remaps) => {
      await withDesk(
        leaves(LEFT),
        ({ desk, step, clearers }) =>
          Effect.gen(function* () {
            const given = yield* step({ "a.txt": "1" });
            const session = yield* desk.open(given);
            yield* desk.run(given.execId, { command: "x" });
            yield* session.close;
            const at = yield* session.clear;
            // Where a box's processes may outlive it, out of their reach first.
            expect(at).toBe(remaps ? given.work : `${given.work}.taken`);
            expect(existsSync(given.work)).toBe(remaps);
            expect(pathsIn(at)).toEqual(KEPT);
            expect(clearers).toHaveLength(1);
            expect(clearers[0]).toMatchObject({ cwd: at, network: { kind: "none" } });
          }),
        { remaps },
      );
      expect(readdirSync(join(world, "checks"))).toEqual([]);
    },
  );

  it("is thrown away of a work an earlier process left, too, and nothing is where that is gone", async () => {
    await withDesk(quiet, ({ desk, step, clearers }) =>
      Effect.gen(function* () {
        const given = yield* step({ "a.txt": "1" });
        put(given.work, LEFT);
        const at = yield* desk.clear(given.work, given.inputTreeSha);
        expect(at).toBe(`${given.work}.taken`);
        expect(pathsIn(at)).toEqual(KEPT);
        // By a process that was lost once it had moved it.
        put(at, LEFT);
        expect(yield* desk.clear(given.work, given.inputTreeSha)).toBe(at);
        expect(pathsIn(at)).toEqual(KEPT);
        yield* desk.clear(join(world, "gone"), given.inputTreeSha);
        expect(clearers).toHaveLength(2);
      }),
    );
  });

  it.each(["node_modules/own.js", "lib/Node_Modules/own.js"])(
    "is not a node_modules the repository keeps itself: %s",
    async (own) => {
      await withDesk(leaves(LEFT), ({ desk, step }) =>
        Effect.gen(function* () {
          const given = yield* step({ [own]: "own" });
          const session = yield* desk.open(given);
          yield* desk.run(given.execId, { command: "x" });
          const left = pathsIn(yield* session.clear);
          expect(left).toContain(own);
          expect(left).toContain("packages/x/node_modules/c/index.js");
          expect(left.filter((path) => /\.git/i.test(path))).toEqual([]);
        }),
      );
    },
  );

  it("is looked for through no link, and a link of that name goes itself", async () => {
    const outside = join(world, "outside");
    put(outside, { "node_modules/x.js": "HOST", ".git/HEAD": "HOST" });
    await withDesk(
      (dir) =>
        Effect.sync(() => {
          symlinkSync(outside, join(dir, "link"));
          symlinkSync(join(outside, "node_modules"), join(dir, "node_modules"));
        }),
      ({ desk, step }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          const session = yield* desk.open(given);
          yield* desk.run(given.execId, { command: "x" });
          const at = yield* session.clear;
          expect(readdirSync(at).toSorted()).toEqual(["a.txt", "link"]);
        }),
    );
    expect(pathsIn(outside)).toEqual([".git/HEAD", "node_modules/x.js"]);
  });

  it("is not looked for where no command ran, nor for an AI that only reads", async () => {
    await withDesk(leaves(LEFT), ({ desk, step, clearers }) =>
      Effect.gen(function* () {
        const idle = yield* step({ "a.txt": "1" });
        expect(yield* (yield* desk.open(idle)).clear).toBe(idle.work);
        const reader = yield* step({ "a.txt": "1" }, { writable: false });
        const session = yield* desk.open(reader);
        yield* desk.run(reader.execId, { command: "x" });
        expect(yield* session.clear).toBe(reader.work);
        expect(clearers).toEqual([]);
        expect(existsSync(join(reader.work, "node_modules"))).toBe(false);
      }),
    );
  });

  it.each<Partial<BoxExit>>([{ code: 1 }, { reason: "timeout" }])(
    "is a defect when the box that looks ends so: %j",
    async (clearer) => {
      await withDesk(
        leaves(LEFT),
        ({ desk, step }) =>
          Effect.gen(function* () {
            const given = yield* step({ "a.txt": "1" });
            const session = yield* desk.open(given);
            yield* desk.run(given.execId, { command: "x" });
            const why = yield* Effect.flip(session.clear);
            expect(why).toMatchObject({ _tag: "PartDefect" });
          }),
        { clearer },
      );
    },
  );

  // The control plane moves them, and the folder they are in is of the box's user (Linux).
  it.each([0o000, 0o500])("is taken out of folders its command locked (%o)", async (mode) => {
    await withDesk(
      (dir) =>
        Effect.sync(() => {
          put(dir, LEFT);
          for (const path of ["test/fixture/.git", "test/fixture", "packages/x/node_modules"])
            chmodSync(join(dir, path), mode);
        }),
      ({ desk, step }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          const session = yield* desk.open(given);
          yield* desk.run(given.execId, { command: "x" });
          expect(pathsIn(yield* session.clear)).toEqual(KEPT);
        }),
    );
  });

  it("opens the folder it is in to the group, on a system with another user in the box", async () => {
    await withDesk(
      leaves(LEFT),
      ({ desk, step }) =>
        Effect.gen(function* () {
          const given = yield* step({ "a.txt": "1" });
          const session = yield* desk.open(given);
          yield* desk.run(given.execId, { command: "x" });
          yield* session.clear;
          expect(statSync(join(given.work, "test/fixture")).mode & 0o070).toBe(0o070);
        }),
      { remaps: true },
    );
  });
});

describe("the packages of a step's commands, where what is to run after them fails", () => {
  const LOCK = JSON.stringify({
    lockfileVersion: 3,
    configVersion: 1,
    workspaces: {
      "": { name: "r", dependencies: { "is-odd": "3.0.1" } },
      "packages/a": { name: "@r/a" },
    },
    packages: {
      "@r/a": ["@r/a@workspace:packages/a"],
      "is-odd": ["is-odd@3.0.1", "", {}, `sha512-${"A".repeat(86)}==`],
    },
  });
  const REPO: Files = {
    "package.json": '{"name":"r","workspaces":["packages/*"],"dependencies":{"is-odd":"3.0.1"}}',
    "packages/a/package.json": '{"name":"@r/a"}',
    "src/own.js": "own",
    "bun.lock": LOCK,
  };
  /** A bun that installs a file for each workspace, and does `after` once they are in. */
  const bunThat = (after: string) => {
    const tools = join(world, "bun-tools");
    mkdirSync(tools);
    mkdirSync(join(world, "deps"));
    const bun = join(tools, "bun");
    writeFileSync(
      bun,
      `#!/bin/sh
case "$1" in
  --version) echo 1.4.4 ;;
  install)
    while [ "$1" != "--cache-dir" ]; do shift; done
    mkdir -p "$2/is-odd@3.0.1@@@1" node_modules packages/a/node_modules
    echo whole > node_modules/odd.js
    echo whole > packages/a/node_modules/odd.js ;;
  *) ${after} ;;
esac
`,
      { mode: 0o755 },
    );
    return {
      options: {
        toolchain: { commands: { node: NODE, bun }, path: [tools], mounts: [tools] },
        dependencies: {
          bun,
          store: join(world, "deps"),
          afterInstall: [["bun", "overlay"]] as const,
        },
      },
    };
  };
  const seen: Act = (dir) =>
    Effect.sync(() => {
      const { stdout } = spawnSync("find", [".", "-name", "*.js"], { cwd: dir, encoding: "utf8" });
      return { out: stdout.replaceAll("./", "").trim().split("\n").toSorted().join(" ") };
    });

  it.each([true, false])("are taken out again, and nothing else (writes: %s)", async (writable) => {
    const fails = join(world, "fails");
    writeFileSync(fails, "");
    const given = bunThat(
      `echo half > node_modules/odd.js; mkdir node_modules/x; ln -s ../../src node_modules/x/src; chmod 0 node_modules/x; [ ! -e ${fails} ] || exit 3`,
    );
    await withDesk(
      seen,
      ({ desk, step, boxes, closed }) =>
        Effect.gen(function* () {
          const one = yield* step(REPO, { writable });
          yield* desk.open(one);
          if (writable) writeFileSync(join(one.work, "src/new.js"), "of the AI");
          const own = writable ? "src/new.js src/own.js" : "src/own.js";
          const run = desk.run(one.execId, { command: "ls" });
          expect((yield* run).split("\n").slice(1)).toEqual([
            "[no node_modules here: they could not be installed]",
            own,
          ]);
          // The box of the last command is gone before they are tried again.
          expect((yield* run).split("\n").at(-1)).toBe(own);
          expect([boxes.length, closed.length]).toEqual([2, 1]);
          rmSync(fails);
          const said = yield* run;
          expect(said).not.toContain("no node_modules here");
          expect(said).toContain("the sandbox had ended");
          expect(said).toContain("node_modules/odd.js packages/a/node_modules/odd.js");
          yield* run;
          expect([boxes.length, closed.length]).toEqual([3, 2]);
          chmodSync(join(boxes[0]!.cwd, "node_modules/x"), 0o700);
        }),
      given,
    );
  });

  it("keep every command from running where they cannot be taken out", async () => {
    // Its workspace is a link by now: what is behind it is not the packages' to remove.
    const given = bunThat(
      "rm -r packages/a; mkdir src/node_modules; ln -s ../src packages/a; exit 3",
    );
    await withDesk(
      seen,
      ({ desk, step, asked }) =>
        Effect.gen(function* () {
          const one = yield* step(REPO);
          yield* desk.open(one);
          for (const _ of [1, 2])
            expect(yield* desk.run(one.execId, { command: "ls" })).toMatch(/^Not run: .*packages/);
          expect(asked).toEqual([]);
          expect(existsSync(join(one.work, "src/node_modules"))).toBe(true);
        }),
      given,
    );
  });

  it("are warned of with no secret the step knows, one that a cut goes through neither", async () => {
    const logged: Array<string> = [];
    const logger = Logger.layer([
      Logger.make(({ message }) => void logged.push(JSON.stringify(message))),
    ]);
    const given = bunThat(`printf '%s%01990d' ${SECRET} 0; exit 3`);
    await withDesk(
      seen,
      ({ desk, step }) =>
        Effect.gen(function* () {
          const one = yield* step(REPO);
          yield* desk.open(one);
          expect(yield* desk.run(one.execId, { command: "ls" })).toContain("no node_modules here");
        }).pipe(Effect.provide(logger)),
      given,
    );
    expect(logged.join()).toContain("afterInstall: bun overlay exited with 3");
    expect(logged.join()).not.toContain(SECRET.slice(-6));
  });
});
