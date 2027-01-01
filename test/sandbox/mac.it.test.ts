import "../support/own-tmpdir.ts";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Stream } from "effect";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import { macSeatbeltDriver } from "../../src/sandbox/mac/driver.ts";
import { MAC_RECORDS_DIR } from "../../src/sandbox/mac/own-dirs.ts";
import { conformance } from "./conformance.ts";

/** Real-process conformance of MacSeatbeltDriver; set FCK_SANDBOX_IT=mac on a Mac. */
if (process.env.FCK_SANDBOX_IT === "mac") {
  const nodePrefix = realpathSync(dirname(dirname(process.execPath)));
  conformance("mac-seatbelt", (dialer) => ({
    layer: macSeatbeltDriver({ dialer }),
    layerFor: (controllerId) => macSeatbeltDriver({ dialer, controllerId }),
    leaselessLayer: macSeatbeltDriver({ dialer, leaseless: true }),
    base: realpathSync(tmpdir()),
    node: `${nodePrefix}/bin/node`,
    extraMounts: [{ host: nodePrefix, box: nodePrefix, mode: "ro" }],
    countProcesses: async (marker) => {
      try {
        return Number(
          execFileSync("pgrep", ["-f", marker], { encoding: "utf8" }).trim().split("\n").length,
        );
      } catch {
        return 0; // pgrep exits 1 when nothing matches
      }
    },
    findPid: async (marker) => {
      try {
        const pids = execFileSync("pgrep", ["-f", marker], { encoding: "utf8" }).trim().split("\n");
        return pids.length === 1 ? Number(pids[0]) : undefined;
      } catch {
        return undefined;
      }
    },
    makeStale: async (marker) => {
      const child = spawn("/bin/sleep", [marker], { detached: true, stdio: "ignore" });
      child.unref();
      await new Promise((resolve) => setTimeout(resolve, 200));
      const started = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(child.pid)], {
        encoding: "utf8",
        env: { LC_ALL: "C", PATH: "/bin:/usr/bin", TZ: "UTC" },
      }).trim();
      mkdirSync(MAC_RECORDS_DIR, { recursive: true });
      writeFileSync(
        join(MAC_RECORDS_DIR, `stale-${marker}.json`),
        JSON.stringify({ id: `stale-${marker}`, pid: child.pid, started }),
      );
    },
    driverModule: {
      path: join(import.meta.dirname, "../../src/sandbox/mac/driver.ts"),
      make: "macSeatbeltDriver",
    },
    reclaim: async (_boxId, marker) => {
      const pid = Number(
        execFileSync("pgrep", ["-f", marker], { encoding: "utf8" }).trim().split("\n")[0],
      );
      process.kill(-pid, "SIGKILL");
    },
    exposures: async (secret) =>
      execFileSync("/bin/ps", ["-axww", "-o", "comm=,args="], { encoding: "utf8" })
        .split("\n")
        .filter((line) => line.includes(secret))
        .map((line) => `ps ${line.trim().split(/\s/)[0]}`),
    brokerBox: (host) => host,
    controlPaths: [homedir()],
    hostDirs: ["/Users", "/Applications", "/Library"],
    expected: {
      syscallFilter: false,
      hidesHostServices: false,
      remapsPaths: false,
      memoryLimit: false,
      tasksLimit: false,
      reclaimsDetached: false,
      privateLoopback: false,
      freezesAll: false,
    },
  }));

  describe("mac-seatbelt clean-up of what a box locked (audit 3a-2 B5)", () => {
    const lockIn = (dir: string) => {
      mkdirSync(join(dir, "lock", "inner"), { recursive: true });
      chmodSync(join(dir, "lock"), 0o000);
    };

    it("closes the scope and removes the box's TMPDIR even with a locked directory in it", async () => {
      const tmp = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            const box = yield* driver.open({
              id: `b5-${process.pid}`,
              argv: [
                "/bin/sh",
                "-c",
                'mkdir -p "$TMPDIR/lock/inner" && chmod 000 "$TMPDIR/lock" && echo "$TMPDIR"',
              ],
              cwd: "/tmp",
              mounts: [],
              hide: [],
              env: { PATH: "/usr/bin:/bin" },
              network: { kind: "none" },
              limits: {
                memoryMaxBytes: 64 * 2 ** 20,
                tasksMax: 16,
                cpuQuotaPercent: 50,
                runtimeMaxSec: 30,
              },
            });
            yield* box.closeStdin;
            const out = yield* Stream.runCollect(box.stdout);
            yield* box.exit;
            return Buffer.concat(out).toString("utf8").trim();
          }),
        ).pipe(Effect.provide(macSeatbeltDriver())),
      );
      expect(tmp).toMatch(/fck-/);
      expect(existsSync(tmp)).toBe(false);
    });

    it("sweeps every stale record even when one box's TMPDIR is locked", async () => {
      mkdirSync(MAC_RECORDS_DIR, { recursive: true });
      const locked = realpathSync(mkdtempSync(join(tmpdir(), "fck-")));
      lockIn(locked);
      const other = realpathSync(mkdtempSync(join(tmpdir(), "fck-")));
      const records = ["b5a", "b5b"].map((id) =>
        join(MAC_RECORDS_DIR, `0000000000000000-${id}-${process.pid}.json`),
      );
      // Dead pids: nothing to kill, only the records and directories to remove.
      writeFileSync(
        records[0]!,
        JSON.stringify({
          id: `b5a-${process.pid}`,
          pid: 999_999,
          started: "x",
          owner: "0000000000000000",
          tmp: locked,
        }),
      );
      writeFileSync(
        records[1]!,
        JSON.stringify({
          id: `b5b-${process.pid}`,
          pid: 999_998,
          started: "x",
          owner: "0000000000000000",
          tmp: other,
        }),
      );
      await Effect.runPromise(
        Effect.flatMap(SandboxDriver, (driver) => driver.sweep(Effect.succeed([]))).pipe(
          Effect.provide(macSeatbeltDriver()),
        ),
      );
      expect(records.map((path) => existsSync(path))).toEqual([false, false]);
      expect([existsSync(locked), existsSync(other)]).toEqual([false, false]);
    });
  });

  it("keeps the record of a box whose leader ended before its processes did (audit 3)", async () => {
    const id = `leaderless-${process.pid}`;
    const child = spawn("/bin/sh", ["-c", "/bin/sleep 60 & read -r line"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const file = join(MAC_RECORDS_DIR, `0000000000000000-${id}.json`);
    const driver = <A, E>(use: (d: SandboxDriver["Service"]) => Effect.Effect<A, E>) =>
      Effect.runPromise(
        Effect.flatMap(SandboxDriver, use).pipe(Effect.provide(macSeatbeltDriver())),
      );
    const sweep = () => driver((d) => d.sweep(Effect.succeed([])));
    const alive = () => driver((d) => d.alive!);
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const started = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(child.pid)], {
        encoding: "utf8",
        env: { LC_ALL: "C", PATH: "/bin:/usr/bin", TZ: "UTC" },
      }).trim();
      mkdirSync(MAC_RECORDS_DIR, { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({ id, pid: child.pid, started, owner: "0000000000000000" }),
      );
      const ended = new Promise((resolve) => child.once("exit", resolve));
      child.stdin.end();
      await ended;
      expect(await sweep()).not.toContain(id);
      expect(await alive()).toContain(id);
      process.kill(-child.pid!, "SIGKILL");
      await expect.poll(alive, { timeout: 3000 }).not.toContain(id);
      expect(await sweep()).toContain(id);
      expect(existsSync(file)).toBe(false);
    } finally {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
      rmSync(file, { force: true });
    }
  }, 20_000);

  /**
   * A factory (a process of its own, with its own TMPDIR) that opens one box and is killed
   * at `point` of the driver's launch; "never" leaves it waiting for its box.
   */
  describe("a factory killed around a box's launch (M4-2c audit 2, Codex Blocking)", () => {
    const factory = (point: "before-record" | "after-record" | "never") => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-kill-")));
      const marker = String(90_000 + Math.floor(Math.random() * 9_999_999));
      const id = `kill-${marker}`;
      const src = join(import.meta.dirname, "../../src/sandbox");
      const script = join(root, "factory.mts");
      writeFileSync(
        script,
        `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const die = () => process.kill(process.pid, "SIGKILL");
const { writeFileSync, renameSync } = fs;
const mine = (path) => String(path).includes(${JSON.stringify(id)});
fs.writeFileSync = (path, ...rest) => {
  if (${JSON.stringify(point)} === "before-record" && mine(path)) die();
  return writeFileSync(path, ...rest);
};
fs.renameSync = (from, to) => {
  renameSync(from, to);
  if (${JSON.stringify(point)} === "after-record" && mine(to)) die();
};
syncBuiltinESMExports();
const { Effect } = await import(${JSON.stringify(import.meta.resolve("effect"))});
const { macSeatbeltDriver } = await import(${JSON.stringify(join(src, "mac/driver.ts"))});
const { SandboxDriver } = await import(${JSON.stringify(join(src, "types.ts"))});
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const box = yield* (yield* SandboxDriver).open({
    id: ${JSON.stringify(id)}, argv: ["/bin/sleep", ${JSON.stringify(marker)}], cwd: "/tmp",
    mounts: [], hide: [], env: { PATH: "/usr/bin:/bin" }, network: { kind: "none" },
    limits: { memoryMaxBytes: 2 ** 26, tasksMax: 16, cpuQuotaPercent: 50, runtimeMaxSec: 60 },
  });
  console.log("open");
  yield* box.exit;
})).pipe(Effect.provide(macSeatbeltDriver())));
`,
      );
      mkdirSync(join(root, "tmp"));
      const child = spawn(process.execPath, [script], {
        env: { PATH: "/usr/bin:/bin", TMPDIR: join(root, "tmp") },
        stdio: ["ignore", "pipe", "inherit"],
      });
      const opened = new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      const ended = new Promise<NodeJS.Signals | null>((resolve) =>
        child.once("close", (_, signal) => resolve(signal)),
      );
      const boxes = () => {
        try {
          return execFileSync("pgrep", ["-f", `/bin/sleep ${marker}`], { encoding: "utf8" })
            .trim()
            .split("\n")
            .map(Number);
        } catch {
          return [];
        }
      };
      const kill = () => {
        for (const pid of boxes()) process.kill(pid, "SIGKILL");
        child.kill("SIGKILL");
        rmSync(root, { recursive: true, force: true });
      };
      return { id, child, opened, ended, boxes, kill };
    };
    /** What a factory with another TMPDIR (this process) takes for running. */
    const alive = () =>
      Effect.runPromise(
        Effect.flatMap(SandboxDriver, (driver) => driver.alive!).pipe(
          Effect.provide(macSeatbeltDriver()),
        ),
      );

    it.each(["before-record", "after-record"] as const)(
      "leaves no box behind when killed %s",
      async (point) => {
        const f = factory(point);
        try {
          expect(await f.ended).toBe("SIGKILL");
          await new Promise((resolve) => setTimeout(resolve, 1000));
          expect(f.boxes()).toEqual([]);
          expect(await alive()).not.toContain(f.id);
        } finally {
          f.kill();
        }
      },
      20_000,
    );

    it("shows its running box to a factory with another TMPDIR, and not once both are gone", async () => {
      const f = factory("never");
      try {
        await f.opened;
        await expect.poll(f.boxes, { timeout: 5000 }).toHaveLength(1);
        expect(await alive()).toContain(f.id);
        // Another store's sweep, in another TMPDIR, still leaves it alone.
        await Effect.runPromise(
          Effect.flatMap(SandboxDriver, (driver) => driver.sweep(Effect.succeed([]))).pipe(
            Effect.provide(macSeatbeltDriver()),
          ),
        );
        expect(f.boxes()).toHaveLength(1);
        f.child.kill("SIGKILL");
        await f.ended;
        // At once, not when a lease has run out (Opus R2).
        await expect.poll(alive, { timeout: 3000 }).not.toContain(f.id);
        expect(f.boxes()).toEqual([]);
      } finally {
        f.kill();
      }
    }, 20_000);
  });

  it("refuses a box that could see where boxes are recorded and HOMEs are locked", async () => {
    const own = userInfo().homedir;
    for (const host of [own, join(own, ".fcktory-boxes"), join(own, ".fcktory-locks", "x")])
      for (const mode of ["ro", "rw"] as const)
        await expect(
          Effect.runPromise(
            Effect.scoped(
              Effect.flatMap(SandboxDriver, (driver) =>
                driver.open({
                  id: "own",
                  argv: ["/usr/bin/true"],
                  cwd: "/tmp",
                  mounts: [{ host, box: host, mode }],
                  hide: [],
                  env: { PATH: "/usr/bin:/bin" },
                  network: { kind: "none" },
                  limits: {
                    memoryMaxBytes: 2 ** 26,
                    tasksMax: 16,
                    cpuQuotaPercent: 50,
                    runtimeMaxSec: 10,
                  },
                }),
              ),
            ).pipe(Effect.provide(macSeatbeltDriver())),
          ),
        ).rejects.toThrow(/the factory's own/);
  });

  it("starts the box with its own environment, stdin and descriptors, nothing of the launch", async () => {
    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const box = yield* (yield* SandboxDriver).open({
            id: `env-${process.pid}`,
            argv: [
              realpathSync(process.execPath),
              "-e",
              `const fs = require("node:fs"); let fd3 = "closed";
               try { fs.writeSync(3, "x"); fd3 = "open"; } catch (e) { if (e.code !== "EBADF") fd3 = "own"; }
               const { __CF_USER_TEXT_ENCODING, TMPDIR, ...env } = process.env;
               console.log(JSON.stringify({ env, fd3, stdin: fs.readFileSync(0, "utf8") }));`,
            ],
            cwd: "/tmp",
            mounts: [{ host: nodePrefix, box: nodePrefix, mode: "ro" }],
            hide: [],
            env: { PATH: "/usr/bin:/bin", A: "it's $HOME" },
            network: { kind: "none" },
            limits: {
              memoryMaxBytes: 2 ** 28,
              tasksMax: 16,
              cpuQuotaPercent: 50,
              runtimeMaxSec: 30,
            },
          });
          yield* box.writeStdin(Buffer.from("go\nprompt"));
          yield* box.closeStdin;
          const text = Buffer.concat(yield* Stream.runCollect(box.stdout)).toString("utf8");
          expect(yield* box.exit).toMatchObject({ code: 0, signal: null, reason: "exited" });
          return JSON.parse(text) as { env: object; fd3: string; stdin: string };
        }),
      ).pipe(Effect.provide(macSeatbeltDriver())),
    );
    expect(out.env).toEqual({ PATH: "/usr/bin:/bin", A: "it's $HOME" });
    expect(out.fd3).not.toBe("open");
    expect(out.stdin).toBe("go\nprompt");
  });

  it.each([
    ["beside what it may write", "ro"],
    ["inside what it may write", "work/ro"],
  ])("changes no file it may only read through a read descriptor, %s", async (_, place) => {
    // Three fcntls change a file through a descriptor opened to read, and `(deny default)` does
    // not refuse them: 80 (F_MAKECOMPRESSED) empties it, 110 (F_TRANSFEREXTENTS) moves the blocks
    // one file has past its end to another, and 64 (F_SETPROTECTIONCLASS) sets its class.
    // Prints the errno of each (0: it went through) and whether the file is another after it.
    // fgetattrlist (228) reads the generation count, which 80 takes to know the file is the same;
    // 42 (F_PREALLOCATE) gives the donor blocks to move, for as long as `$own` is open.
    const script = `
      my ($canary, $donor, $receiver, $classed) = @ARGV;
      open(my $own, "+<", $donor) or die "donor, to write: $!";
      my $store = pack("Llqqq", 4, 3, 0, 65536, 0);
      defined(fcntl($own, 42, $store)) or die "preallocate: $!";
      open(my $c, "<", $canary) or die "canary: $!";
      open(my $d, "<", $donor) or die "donor: $!";
      open(my $r, "<", $receiver) or die "receiver: $!";
      open(my $p, "<", $classed) or die "classed: $!";
      my $asked = pack("SSLLLLL", 5, 0, 0x80000, 0, 0, 0, 0);
      my $got = pack("LL", 0, 0);
      syscall(228, fileno($c), $asked, $got, length($got), 0x20) == 0 or die "generation: $!";
      my $generation = (unpack("LL", $got))[1];
      sub try_it {
        my ($file, $command, $argument, $look) = @_;
        my $before = $look->();
        my $errno = defined(fcntl($file, $command, $argument + 0)) ? 0 : $! + 0;
        print "$command: $errno ", ($look->() == $before ? "same" : "changed"), "\\n";
      }
      # Once looked at, the size stays the old one until the file is opened again: read it anew.
      try_it($c, 80, $generation, sub {
        open(my $again, "<", $canary) or die "canary, again: $!";
        length(join("", <$again>));
      });
      try_it($d, 110, fileno($r), sub { (stat($r))[12] });
      try_it($p, 64, 1, sub { fcntl($p, 63, 0) + 0 });`;
    const base = realpathSync(mkdtempSync(join(tmpdir(), "fcntl-")));
    try {
      const files = (name: string) => {
        const [ro, work] = [join(base, name, place), join(base, name, "work")];
        for (const dir of [ro, work]) mkdirSync(dir, { recursive: true });
        const paths = [
          join(ro, "canary"),
          join(work, "donor"),
          join(ro, "receiver"),
          join(ro, "classed"),
        ];
        for (const path of paths) writeFileSync(path, "as it was\n");
        return { ro, work, paths };
      };
      // With no box each of them goes through: the script does what it says.
      const free = files("free");
      expect(
        execFileSync("/usr/bin/perl", ["-e", script, ...free.paths], { encoding: "utf8" }),
      ).toBe("80: 0 changed\n110: 0 changed\n64: 0 changed\n");

      const boxed = files("boxed");
      const ran = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const box = yield* (yield* SandboxDriver).open({
              id: `fcntl-${process.pid}`,
              argv: ["/usr/bin/perl", "-e", script, ...boxed.paths],
              cwd: boxed.work,
              mounts: [
                { host: boxed.work, box: boxed.work, mode: "rw" },
                { host: boxed.ro, box: boxed.ro, mode: "ro" },
              ],
              hide: [],
              env: { PATH: "/usr/bin:/bin" },
              network: { kind: "none" },
              limits: {
                memoryMaxBytes: 2 ** 28,
                tasksMax: 16,
                cpuQuotaPercent: 50,
                runtimeMaxSec: 30,
              },
            });
            yield* box.closeStdin;
            const [stdout, stderr] = yield* Effect.all(
              [Stream.runCollect(box.stdout), Stream.runCollect(box.stderr)],
              { concurrency: "unbounded" },
            );
            const text = (chunks: ReadonlyArray<Uint8Array>) =>
              Buffer.concat(chunks).toString("utf8");
            return { exit: yield* box.exit, stdout: text(stdout), stderr: text(stderr) };
          }),
        ).pipe(Effect.provide(macSeatbeltDriver())),
      );
      expect({
        code: ran.exit.code,
        stdout: ran.stdout,
        stderr: ran.stderr,
        files: boxed.paths.map((path) => readFileSync(path, "utf8")),
      }).toEqual({
        code: 0,
        stdout: "80: 1 same\n110: 1 same\n64: 1 same\n", // EPERM
        stderr: "",
        files: boxed.paths.map(() => "as it was\n"),
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  describe("a box that serves on loopback (M4-2i-1)", () => {
    /** Runs a script in a proxy box; `onLine` sees each line it prints while it runs. */
    const inBox = (script: string, serves: boolean, onLine: (line: string) => void = () => {}) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const box = yield* (yield* SandboxDriver).open({
              id: `serve-${process.pid}`,
              argv: [
                realpathSync(process.execPath),
                "-e",
                `const net = require("node:net"), fs = require("node:fs");
                 const say = (value) => console.log(JSON.stringify(value));
                 const codeOf = (use) => { try { use(); return "ok"; } catch (e) { return e.code; } };
                 const listen = (host) => new Promise((done) => {
                   const server = net.createServer((socket) => socket.end("from the box"));
                   server.once("error", (e) => done({ code: e.code }));
                   server.listen(0, host, () => done({ code: "ok", server, port: server.address().port }));
                 });
                 const dial = (port, host) => new Promise((done) => {
                   const socket = net.connect(port, host);
                   socket.once("connect", () => { socket.destroy(); done("ok"); });
                   socket.once("error", (e) => done(e.code));
                 });
                 (async () => { ${script} })();`,
              ],
              cwd: "/tmp",
              mounts: [{ host: nodePrefix, box: nodePrefix, mode: "ro" }],
              hide: [],
              env: { PATH: "/usr/bin:/bin" },
              network: { kind: "proxy", allowHosts: ["example.com"] },
              ...(serves ? { macServesLoopback: true } : {}),
              limits: {
                memoryMaxBytes: 2 ** 28,
                tasksMax: 16,
                cpuQuotaPercent: 50,
                runtimeMaxSec: 15,
              },
            });
            yield* box.closeStdin;
            const lines: Array<string> = [];
            yield* box.stdout.pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.runForEach((line) =>
                Effect.sync(() => {
                  lines.push(line);
                  onLine(line);
                }),
              ),
            );
            expect(yield* box.exit).toMatchObject({ code: 0, reason: "exited" });
            return lines.map((line) => JSON.parse(line) as unknown);
          }),
        ).pipe(Effect.provide(macSeatbeltDriver())),
      );

    it("answers a connection from the host on a port of its own", async () => {
      let answer: Promise<string> | undefined;
      await inBox(
        `const { code, server, port } = await listen("127.0.0.1");
         say({ code, port });
         server?.once("connection", () => server.close());`,
        true,
        (line) => {
          const { port } = JSON.parse(line) as { port: number };
          answer = new Promise((resolve, reject) => {
            let text = "";
            connect(port, "127.0.0.1")
              .on("data", (chunk) => (text += String(chunk)))
              .on("end", () => resolve(text))
              .on("error", reject);
          });
        },
      );
      expect(await answer).toBe("from the box");
    }, 20_000);

    it("reaches no host service, not even itself, nor the outside", async () => {
      const host = createServer((socket) => socket.end());
      await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
      const { port } = host.address() as AddressInfo;
      try {
        expect(
          await inBox(
            `const own = await listen("127.0.0.1");
             say([own.code, await dial(${port}, "127.0.0.1"), await dial(own.port, "127.0.0.1"), await dial(443, "1.1.1.1")]);
             own.server.close();`,
            true,
          ),
        ).toEqual([["ok", "EPERM", "EPERM", "EPERM"]]);
      } finally {
        host.close();
      }
    }, 20_000);

    const LOOKS = `const own = await listen("127.0.0.1"), six = await listen("::1");
      say([own.code, six.code, ...["/etc/hosts", "/etc/passwd"].map((path) => codeOf(() => fs.readFileSync(path)))]);
      own.server?.close(); six.server?.close();`;

    it("reads /etc/hosts and no other file there, and serves on IPv4 only", async () => {
      expect(await inBox(LOOKS, true)).toEqual([["ok", "EPERM", "ok", "EPERM"]]);
    }, 20_000);

    it("does none of it when the box did not ask", async () => {
      expect(await inBox(LOOKS, false)).toEqual([["EPERM", "EPERM", "EPERM", "EPERM"]]);
    }, 20_000);
  });
} else {
  describe.skip("SandboxDriver conformance: mac-seatbelt (set FCK_SANDBOX_IT=mac)", () => {
    it("runs on a Mac only", () => {});
  });
}
