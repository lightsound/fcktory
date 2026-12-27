import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type ListenOptions, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { KEEPER, openPorts } from "../../src/tools/live-box.ts";

/*
 * What ends all that is left in a Mac's box, run here outside of one: `process.kill` is replaced
 * before a line of it runs, so that nothing is ever signalled. It counts what would have been.
 */

/** The ports that are thought of next, and how often one was; and this machine's addresses. */
const chance = vi.hoisted((): { next: Array<number>; count: number } => ({ next: [], count: 0 }));
vi.mock("node:crypto", async (original) => {
  const crypto = await original<typeof import("node:crypto")>();
  return {
    ...crypto,
    randomBytes: (size: number) => {
      const bytes = crypto.randomBytes(size);
      if (size !== 4) return bytes;
      chance.count += 1;
      const port = chance.next.shift();
      if (port !== undefined) bytes.writeUInt32BE(port - 20_000);
      return bytes;
    },
  };
});
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: () => ({
    lo0: [{ address: "127.0.0.1", internal: true }],
    en0: [
      { address: "192.0.2.7", internal: false },
      { address: "fe80::7", internal: false, scopeid: 4 },
    ],
    en1: undefined,
  }),
}));

type Answer = "done" | "EPERM" | "ESRCH" | "ENOENT" | "real";
interface Given {
  /** What a signal 0 to the control plane's process says, each time it is asked; the last stays. */
  readonly host: ReadonlyArray<Answer>;
  /** What opening a file that the rules of a box shut says. */
  readonly file: ReadonlyArray<Answer>;
}

const prelude = (given: Given) => `
const given = ${JSON.stringify(given)};
let sent = 0;
const real = process.kill.bind(process);
const next = (list) => (list.length > 1 ? list.shift() : list[0]);
const say = (answer) => { if (answer !== "done") throw Object.assign(new Error(answer), { code: answer }); };
process.kill = (pid, signal) => {
  if (signal !== 0) { sent += 1; say("ESRCH"); }
  const answer = next(given.host);
  return answer === "real" ? real(pid, 0) : say(answer);
};
const files = require("node:fs");
const { openSync } = files;
files.openSync = (path, ...rest) => {
  const answer = next(given.file);
  // Of this one file alone it is known what the rules of a box say.
  if (answer !== "real" && path !== "/private/etc/passwd") say("ENOENT");
  if (answer === "real") return openSync(path, ...rest);
  say(answer);
  return openSync("/dev/null", "r");
};
process.on("exit", (code) => files.writeSync(2, JSON.stringify({ code, sent })));
`;

/** Runs the reaper until it is told that the keeper has gone. */
const reaped = (given: Given, through: ReadonlyArray<string> = []) =>
  new Promise<{
    readonly isReady: boolean;
    /** Whether it says that nothing is left. */
    readonly isSwept: boolean;
    readonly code: number;
    readonly sent: number;
  }>((resolve) => {
    const [program, ...args] = [
      ...through,
      process.execPath,
      "-e",
      prelude(given) + KEEPER,
      "reap",
      String(process.pid),
    ];
    const child = spawn(program!, args, { stdio: "pipe" });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
      child.stdin.end();
    });
    child.stdin.on("error", () => undefined);
    child.stderr.on("data", (chunk) => (err += String(chunk)));
    child.on("close", () => {
      const lines = err.split("\n");
      const isSwept = lines.length === 2 && lines[0] === "swept";
      resolve({ isReady: out === "ready", isSwept, ...JSON.parse(lines.at(-1)!) });
    });
  });

const SHUT: Given = { host: ["EPERM"], file: ["EPERM"] };

describe("what ends the processes left in a Mac's box", () => {
  it("ends all it may, where a box shuts it in", async () => {
    const got = await reaped(SHUT);
    expect(got).toMatchObject({ isReady: true, isSwept: true, code: 0 });
    // Every number a Mac gives, but its own.
    expect(got.sent).toBeGreaterThan(99_000);
  });

  it("does so once the control plane has died, too", async () => {
    const got = await reaped({ ...SHUT, host: ["EPERM", "ESRCH"] });
    expect(got.sent).toBeGreaterThan(99_000);
  });

  it.each<[string, Partial<Given>]>([
    ["it may signal the control plane", { host: ["done"] }],
    ["there is no such process", { host: ["ESRCH"] }],
    ["it may read what a box shuts", { file: ["done"] }],
    ["there is no such file", { file: ["ENOENT"] }],
  ])("is not even begun where %s", async (_, given) => {
    expect(await reaped({ ...SHUT, ...given })).toEqual({
      isReady: false,
      isSwept: false,
      code: 1,
      sent: 0,
    });
  });

  it.each<[string, Partial<Given>]>([
    ["it may signal the control plane", { host: ["EPERM", "done"] }],
    ["it may read what a box shuts", { file: ["EPERM", "done"] }],
    ["there is no such file", { file: ["EPERM", "ENOENT"] }],
  ])("ends nothing where, when it is to, %s", async (_, given) => {
    expect(await reaped({ ...SHUT, ...given })).toEqual({
      isReady: true,
      isSwept: false,
      code: 1,
      sent: 0,
    });
  });

  it.each([
    ["with no box at all", []],
    [
      "through the stand-in, which shuts nothing",
      [join(import.meta.dirname, "../../scripts/rented/sandbox-exec"), "-p", "(version 1)"],
    ],
  ])("ends nothing %s, by what it finds itself", async (_, through) => {
    const real: Given = { host: ["real"], file: ["real"] };
    expect(await reaped(real, through)).toEqual({
      isReady: false,
      isSwept: false,
      code: 1,
      sent: 0,
    });
    // And if one of the two were wrong.
    for (const given of [
      { ...real, host: ["EPERM"] },
      { ...real, file: ["EPERM"] },
    ] satisfies ReadonlyArray<Given>)
      expect(await reaped(given, through)).toMatchObject({ code: 1, sent: 0 });
  });
});

describe("an image a command made", () => {
  it("is read to its limit alone, though it grows meanwhile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fck-image-"));
    const small = `files.fstatSync = () => ({ isFile: () => true, size: 1 });`;
    const keeper = spawn(
      process.execPath,
      ["-e", prelude({ host: ["real"], file: ["real"] }) + small + KEEPER, "keep"],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    try {
      writeFileSync(join(dir, "fits"), Buffer.alloc(3 << 20));
      writeFileSync(join(dir, "grown"), Buffer.alloc((3 << 20) + 1));
      for (const [id, name] of ["fits", "grown", "none"].entries())
        keeper.stdin.write(`${JSON.stringify({ id, image: join(dir, name) })}\n`);
      const said: Array<{ readonly data?: string; readonly end?: { readonly error?: string } }> =
        [];
      for await (const line of createInterface({ input: keeper.stdout })) {
        said.push(JSON.parse(line) as (typeof said)[number]);
        if (said.length === 4) break;
      }
      expect(said.slice(1).map(({ data }) => data?.length)).toEqual([
        4 << 20,
        undefined,
        undefined,
      ]);
      expect(said.slice(1).map(({ end }) => end?.error)).toEqual([
        undefined,
        "it is no regular file of at most 3 MB",
        expect.stringContaining("ENOENT"),
      ]);
    } finally {
      keeper.stdin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the ports of an app on a Mac", () => {
  /** What whoever connects there is told; `undefined` where it is hung up on. */
  const heard = (host: string, port: number) =>
    new Promise<string | undefined>((resolve) => {
      const socket = connect({ host, port });
      let said = "";
      socket.on("data", (chunk) => (said += String(chunk)));
      socket.on("error", () => undefined);
      socket.on("close", () => resolve(said === "" ? undefined : said));
    });

  it("are four that nobody has, no two the same, and free again afterwards", async () => {
    const both = await Effect.runPromise(
      Effect.scoped(Effect.all([openPorts(() => []), openPorts(() => [])])),
    );
    const ports = both.flatMap((one) => one.ports);
    expect(new Set(ports).size).toBe(8);
    for (const port of ports) {
      expect(port).toBeGreaterThanOrEqual(20_000);
      expect(port).toBeLessThan(32_000);
    }
  });

  it("are taken on the other addresses, those that come later too, and given back", async () => {
    let addresses: ReadonlyArray<string> = [];
    const port = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { ports, guard } = yield* openPorts(() => addresses);
          expect(yield* Effect.promise(() => isTaken(ports[0]!))).toBe(false);
          // One that is not this machine's is passed over (TEST-NET-1).
          addresses = ["192.0.2.1", "127.0.0.1"];
          expect(yield* guard).toBe(true);
          expect(yield* guard).toBe(true);
          for (const each of ports) {
            expect(yield* Effect.promise(() => isTaken(each))).toBe(true);
            expect(yield* Effect.promise(() => heard("127.0.0.1", each))).toBeUndefined();
          }
          return ports[0]!;
        }),
      ),
    );
    expect(await isTaken(port)).toBe(false);
  });

  it("say when one could not be taken on an address that came later", async () => {
    let addresses: ReadonlyArray<string> = [];
    const got = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { ports, guard } = yield* openPorts(() => addresses);
          const before = yield* guard;
          // Another process of this machine was there first.
          const other = createServer();
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) =>
                other.listen({ port: ports[2]!, host: "127.0.0.1", exclusive: true }, resolve),
              ),
          );
          addresses = ["127.0.0.1"];
          const taken = yield* guard;
          yield* Effect.promise(() => new Promise((resolve) => other.close(resolve)));
          return [before, taken, yield* guard];
        }),
      ),
    );
    expect(got).toEqual([true, false, true]);
  });

  it("fail where there are none, soon", async () => {
    chance.count = 0;
    // Two spellings of one address: the second is always taken.
    const why = await Effect.runPromise(
      Effect.scoped(Effect.flip(openPorts(() => ["127.0.0.1", "127.1"]))),
    );
    expect(why._tag).toBe("NoPorts");
    expect(chance.count).toBe(200);
  });

  it("stay taken, and are given to nobody else, where an app may still be there", async () => {
    for (const isClean of [true, false]) {
      const { ports } = await Effect.runPromise(
        Effect.scoped(
          openPorts(
            () => ["127.0.0.1"],
            () => isClean,
          ),
        ),
      );
      for (const port of ports) {
        expect(await isTaken(port)).toBe(!isClean);
        if (!isClean) expect(await heard("127.0.0.1", port)).toBeUndefined();
      }
    }
  });

  /** Has some of what listens be refused with a code: by the address, and the nth time for it. */
  const refusing = (codeOf: (host: string, port: number, nth: number) => string | undefined) => {
    const calls: Array<{ readonly host: string; readonly port: number; readonly by: Server }> = [];
    const { listen } = Server.prototype as unknown as {
      readonly listen: (this: Server, ...args: ReadonlyArray<unknown>) => Server;
    };
    vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args) {
      const { host, port } = args[0] as ListenOptions as {
        readonly host: string;
        readonly port: number;
      };
      const nth = calls.filter((call) => call.host === host && call.port === port).length;
      calls.push({ host, port, by: this });
      const code = codeOf(host, port, nth);
      if (code === undefined) return listen.apply(this, args);
      process.nextTick(() => this.emit("error", Object.assign(new Error(code), { code })));
      return this;
    });
    return calls;
  };
  afterEach(() => {
    vi.restoreAllMocks();
    chance.next = [];
  });
  /** Ports that nobody has now. */
  const free = async (count: number) => {
    const { ports } = await Effect.runPromise(Effect.scoped(openPorts(() => [])));
    return ports.slice(0, count);
  };
  const first = (addresses: () => ReadonlyArray<string> = () => []) =>
    Effect.map(openPorts(addresses), ({ ports }) => ports);

  it("are asked for on this machine alone, on all addresses, and then on each other one", async () => {
    const calls = refusing((host) => (/^(192|fe80)/.test(host) ? "EADDRNOTAVAIL" : undefined));
    const { ports } = await Effect.runPromise(Effect.scoped(openPorts()));
    for (const port of ports)
      expect(calls.filter((call) => call.port === port).map(({ host }) => host)).toEqual([
        "127.0.0.1",
        "::1",
        "0.0.0.0",
        "192.0.2.7",
        "fe80::7%en0",
      ]);
  });

  it.each(["127.0.0.1", "::1", "0.0.0.0"])(
    "are none that another has on %s, but one may lack the address",
    async (address) => {
      const picks = await free(2);
      chance.next = [...picks];
      refusing((host, port) =>
        host !== address ? undefined : port === picks[0] ? "EADDRINUSE" : "EADDRNOTAVAIL",
      );
      const ports = await Effect.runPromise(Effect.scoped(first()));
      expect(ports[0]).toBe(picks[1]);
      expect(ports).not.toContain(picks[0]);
    },
  );

  it("are none that an app listens on, for real", async () => {
    const picks = await free(2);
    const app = createServer();
    await new Promise<void>((resolve) =>
      app.listen({ port: picks[0]!, host: "127.0.0.1" }, resolve),
    );
    try {
      chance.next = [...picks];
      expect((await Effect.runPromise(Effect.scoped(first())))[0]).toBe(picks[1]);
    } finally {
      await new Promise((resolve) => app.close(resolve));
    }
  });

  it("are given to one box at a time, though nothing listens on them yet", async () => {
    const [pick] = await free(1);
    const got = await Effect.runPromise(
      Effect.gen(function* () {
        const both = yield* Effect.scoped(
          Effect.gen(function* () {
            chance.next = [pick!, pick!];
            const one = yield* first();
            chance.next = [pick!];
            return [one, yield* first()];
          }),
        );
        chance.next = [pick!];
        return [...both, yield* Effect.scoped(first())];
      }),
    );
    expect(got.map((ports) => ports.filter((port) => port === pick).length)).toEqual([1, 0, 1]);
  });

  it("are let go of alone where one cannot be had, and may be had later", async () => {
    const [kept, refused] = await free(2);
    chance.next = [kept!, refused!, refused!];
    // Another has it the first time, on the second of the addresses.
    const calls = refusing((host, port, nth) =>
      host !== "192.0.2.7"
        ? undefined
        : port === refused && nth === 0
          ? "EADDRINUSE"
          : "EADDRNOTAVAIL",
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ports = yield* first(() => ["127.0.0.1", "192.0.2.7"]);
          expect(ports.slice(0, 2)).toEqual([kept, refused]);
          const held = calls.filter(({ by }) => by.listening);
          expect(held.map(({ host, port }) => `${port} ${host}`).toSorted()).toEqual(
            ports.map((port) => `${port} 127.0.0.1`).toSorted(),
          );
          // What goes wrong with one later is no end of this process.
          for (const { by } of held)
            for (const _ of [1, 2])
              expect(() => by.emit("error", new Error("EMFILE"))).not.toThrow();
        }),
      ),
    );
    expect(calls.filter(({ by }) => by.listening)).toEqual([]);
  });

  const isTaken = (port: number) =>
    new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once("error", () => resolve(true));
      server.listen({ port, host: "127.0.0.1", exclusive: true }, () =>
        server.close(() => resolve(false)),
      );
    });
});
