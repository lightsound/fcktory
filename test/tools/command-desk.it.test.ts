import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Fiber, Layer, type Scope, Stream } from "effect";
import { macNodeMounts, runnerOptions } from "../../src/run/runner-options.ts";
import { linuxBwrapDriver } from "../../src/sandbox/linux/driver.ts";
import { asWorker } from "../../src/sandbox/linux/systemd-args.ts";
import { macSeatbeltDriver } from "../../src/sandbox/mac/driver.ts";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import type { CommandSession } from "../../src/sandbox/desk.ts";
import { openCommandDesk } from "../../src/tools/command-desk.ts";
import { EMPTY_TREE, TreeDiff, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { openForReadingAs, openForReadingLocal } from "../../src/tree/worker.ts";
import { acquireLinuxSandboxLock, LINUX_LOCK_WAIT_MS } from "../support/linux-it-lock.ts";

/** The commands of an AI, in real boxes beside the AI's own: FCK_SANDBOX_IT=mac or linux. */
const platform = process.env.FCK_SANDBOX_IT;
/** A bun itself (1.4 or later): then packages are installed too. */
const bun = process.env.FCK_BUN;

const BUN_VERSION =
  bun === undefined ? "" : execFileSync(bun, ["--version"], { encoding: "utf8" }).trim();

type Files = Readonly<Record<string, string>>;
const SECRET = "FAKE-login-0a1b2c3d4e5f";
const LOCKED: Files = {
  "package.json": '{"name":"r","dependencies":{"is-odd":"3.0.1"}}',
  "bun.lock": `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "r",
      "dependencies": {
        "is-odd": "3.0.1",
      },
    },
  },
  "packages": {
    "is-number": ["is-number@6.0.0", "", {}, "sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg=="],

    "is-odd": ["is-odd@3.0.1", "", { "dependencies": { "is-number": "^6.0.0" } }, "sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA=="],
  }
}
`,
};

/** Looks for SECRET everywhere a process may look; run with the places the test knows of. */
const LOOK = `
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { createConnection } = require("node:net");
const [pid, home, socket, control] = process.argv.slice(2);
const want = Buffer.from("${SECRET.slice(0, 10)}" + "${SECRET.slice(10)}");
const out = {};
const look = (name, read) => {
  try { out[name] = Buffer.from(read()).includes(want) ? "LEAK" : "clean"; }
  catch (error) { out[name] = "refused " + (error.code ?? error.status); }
};
look("env", () => JSON.stringify(process.env));
look("home file", () => fs.readFileSync(home + "/auth.json"));
look("home list", () => fs.readdirSync(home).join());
look("control", () => fs.readdirSync(control).join());
look("ps", () => execFileSync("/bin/ps", ["axeww"], { stdio: ["ignore", "pipe", "ignore"] }));
look("ps -E", () => execFileSync("/bin/ps", ["-Eww", "-p", pid], { stdio: ["ignore", "pipe", "ignore"] }));
look("sysctl", () => execFileSync("/usr/bin/python3", ["-c", "import ctypes,sys\\nl=ctypes.CDLL(None)\\nm=(ctypes.c_int*3)(1,49,int(sys.argv[1]))\\nb=ctypes.create_string_buffer(1<<20)\\nn=ctypes.c_size_t(1<<20)\\nr=l.sysctl(m,3,b,ctypes.byref(n),None,0)\\nsys.stdout.buffer.write(b.raw[:n.value]) if r==0 else sys.exit(7)", pid], { stdio: ["ignore", "pipe", "ignore"] }));
look("perl sysctl", () => execFileSync("/usr/bin/perl", ["-e", 'my $m=pack("i3",1,49,$ARGV[0]); my $b="\\\\0"x(1<<20); my $n=pack("Q",1<<20); my $r=syscall(202,$m,3,$b,$n,0,0); exit 7 if $r!=0; print $b;', pid], { stdio: ["ignore", "pipe", "ignore"] }));
if (process.platform === "linux") {
  const pids = fs.readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name));
  look("proc environ", () => pids.map((p) => { try { return fs.readFileSync("/proc/" + p + "/environ", "latin1") + fs.readFileSync("/proc/" + p + "/cmdline", "latin1"); } catch { return ""; } }).join());
  out.pids = pids.length;
}
// On Linux the number is of the other box's own namespace: another process has it here.
if (process.platform === "darwin") try { process.kill(Number(pid), 0); out.signal = "REACHED"; } catch (error) { out.signal = "refused " + error.code; }
const socketTo = createConnection(socket);
socketTo.on("connect", () => { out.socket = "REACHED"; done(); });
socketTo.on("error", (error) => { out.socket = "refused " + error.code; done(); });
const net = createConnection({ host: "1.1.1.1", port: 443, timeout: 3000 });
let left = 2;
const done = () => { if (--left === 0) { console.log(JSON.stringify(out)); process.exit(0); } };
net.on("connect", () => { out.net = "REACHED"; done(); });
net.on("timeout", () => { out.net = "timeout"; done(); });
net.on("error", (error) => { out.net = "refused " + error.code; done(); });
`;

if (platform === "mac" || platform === "linux") {
  describe(`the commands of an AI in real boxes (${platform})`, { timeout: 180_000 }, () => {
    const isLinux = platform === "linux";
    let release: (() => void) | undefined;
    beforeAll(async () => {
      if (isLinux) release = await acquireLinuxSandboxLock();
    }, LINUX_LOCK_WAIT_MS);
    afterAll(() => release?.());

    const world = async <A>(
      files: Files,
      writable: boolean,
      use: (given: {
        readonly run: (command: string, timeoutSeconds?: number) => Effect.Effect<string>;
        readonly session: CommandSession;
        /** Clears the work; `snapshot` and `textAt` look where it is from then on. */
        readonly clear: Effect.Effect<string, unknown>;
        /** Runs commands of another AI, that only reads the same tree, at the same time. */
        readonly beside: (
          name: string,
          commands: ReadonlyArray<string>,
          last?: Effect.Effect<void>,
        ) => Effect.Effect<ReadonlyArray<string>>;
        readonly work: string;
        readonly root: string;
        readonly outside: string;
        readonly snapshot: Effect.Effect<ReadonlyArray<string>, unknown>;
        readonly textAt: (path: string) => Effect.Effect<string | undefined, unknown>;
      }) => Effect.Effect<A, unknown, SandboxDriver | Scope.Scope>,
    ) => {
      const root = realpathSync.native(
        mkdtempSync(isLinux ? "/srv/fck/work/cmd-it-" : join(homedir(), ".cache", "fck-cmd-it-")),
      );
      chmodSync(root, 0o2770);
      const dirs = {
        checks: join(root, "checks"),
        reports: join(root, "reports"),
        deps: join(root, "deps"),
      };
      const outside = join(root, "outside");
      for (const dir of [dirs.checks, dirs.deps, outside]) {
        mkdirSync(dir);
        chmodSync(dir, 0o2770);
      }
      const uid = isLinux
        ? Number(execFileSync("id", ["-u", "fck-worker"], { encoding: "utf8" }).trim())
        : 0;
      const layer = Layer.merge(
        isLinux ? linuxBwrapDriver() : macSeatbeltDriver(),
        treeStoreLayer({
          gitDir: join(root, "trees.git"),
          scratch: join(root, "scratch"),
          groupWritable: isLinux,
          openForReading: isLinux
            ? openForReadingAs("fck-worker", (argv) => asWorker("fck-worker", uid, argv))
            : openForReadingLocal,
        }),
      );
      const value = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const trees = yield* TreeStore;
            const diff = yield* TreeDiff;
            const { boxTools } = yield* SandboxDriver;
            const from = join(root, "from");
            for (const [path, text] of Object.entries(files)) {
              mkdirSync(dirname(join(from, path)), { recursive: true });
              writeFileSync(join(from, path), text);
            }
            const tree = yield* trees.snapshot(from, EMPTY_TREE);
            const work = join(root, "work");
            yield* trees.materialize(tree, work);
            const desk = yield* openCommandDesk(
              runnerOptions({
                platform,
                node: boxTools.node,
                toolchain: undefined,
                lockfile: null,
                ...(files["bun.lock"] === undefined
                  ? {}
                  : {
                      dependencies: {
                        bun: bun!,
                        version: BUN_VERSION,
                        ...(files["after.cjs"] === undefined
                          ? {}
                          : { afterInstall: [["node", "after.cjs"]] as const }),
                      },
                    }),
                dirs,
              }),
            );
            const session = yield* desk.open({
              execId: "r:x1:impl",
              baseTreeSha: tree,
              inputTreeSha: tree,
              work,
              writable,
              deadline: Date.now() + 170_000,
              knownSecrets: [SECRET],
            });
            let at = work;
            const taken = Effect.suspend(() => trees.snapshot(at, tree));
            const snapshot = Effect.flatMap(taken, diff.pathsOf);
            return yield* use({
              run: (command, timeoutSeconds) =>
                desk.run(
                  "r:x1:impl",
                  { command, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) },
                  Effect.succeed(true),
                ),
              session,
              clear: Effect.map(session.clear, (dir) => (at = dir)),
              beside: (name, commands, last = Effect.void) =>
                Effect.scoped(
                  Effect.gen(function* () {
                    yield* desk.open({
                      execId: name,
                      baseTreeSha: tree,
                      inputTreeSha: tree,
                      work,
                      writable: false,
                      deadline: Date.now() + 170_000,
                      knownSecrets: [],
                    });
                    const said = yield* Effect.forEach(commands, (command) =>
                      desk.run(name, { command }, Effect.succeed(true)),
                    );
                    yield* last;
                    return said;
                  }),
                ),
              work,
              root,
              outside,
              snapshot,
              textAt: (path) =>
                Effect.gen(function* () {
                  const now = yield* taken;
                  const entry = (yield* diff.entriesAt(now, [path], 1 << 20)).get(path);
                  return entry?.kind === "file" ? entry.content?.toString("utf8") : undefined;
                }),
            });
          }),
        ).pipe(Effect.provide(layer)),
      );
      execFileSync(isLinux ? "sudo" : "/bin/rm", [
        ...(isLinux ? ["-n", "-u", "fck-worker", "/bin/rm"] : []),
        "-rf",
        ...(isLinux ? [join(root, "work"), join(root, "checks")] : [root]),
      ]);
      return value;
    };

    /** What a command finds of an AI's box that has its login in a file, or in its environment too. */
    const looked = async (inEnvironment: boolean) => {
      const said = await world({ "look.cjs": LOOK }, true, (w) =>
        Effect.gen(function* () {
          const driver = yield* SandboxDriver;
          const home = join(w.outside, "home");
          mkdirSync(home);
          chmodSync(home, 0o2770);
          const socket = join(w.outside, "b.sock");
          // The AI's box: its login in its environment, its arguments and its HOME; the same work.
          const ai = yield* driver.open({
            id: "ai-fake",
            argv: [
              driver.boxTools.node,
              "-e",
              `const fs = require("node:fs"); fs.writeFileSync(process.env.HOME + "/auth.json", fs.readFileSync(0));
               require("node:net").createServer().listen(process.argv[1], () => console.log(process.pid)); setInterval(() => {}, 1000);`,
              socket,
            ],
            cwd: home,
            mounts: [
              ...(isLinux ? [] : macNodeMounts(driver.boxTools.node)).map((path) => ({
                host: path,
                box: path,
                mode: "ro" as const,
              })),
              ...[home, w.outside, w.work]
                .toSorted()
                .map((path) => ({ host: path, box: path, mode: "rw" as const })),
            ],
            hide: [],
            env: { HOME: home, ...(inEnvironment ? { LOGIN: SECRET } : {}), PATH: "/usr/bin:/bin" },
            network: { kind: "none" },
            limits: {
              memoryMaxBytes: 2 ** 30,
              tasksMax: 64,
              cpuQuotaPercent: 100,
              runtimeMaxSec: 120,
            },
          });
          yield* ai.writeStdin(Buffer.from(SECRET));
          yield* ai.closeStdin;
          const first = yield* Stream.runHead(ai.stdout);
          const pid =
            first._tag === "Some" ? Buffer.from(first.value).toString("utf8").trim() : "0";
          return yield* w.run(
            `node look.cjs ${pid} ${home} ${socket} ${join(w.root, "trees.git")}`,
          );
        }),
      );
      console.log(said);
      expect(said).toMatch(/^exit code 0/);
      return said;
    };

    it("sees none of the AI's login, broker, processes, nor the control plane's state", async () => {
      expect(await looked(false)).not.toMatch(/LEAK|REACHED|…/);
    });

    // Why no secret is in the environment of an AI's box beside commands (`AiRun.runsCommands`):
    // the kernel of a Mac gives it to every process of the user, and no profile stops it.
    it("would see a login in the environment of the AI's box on a Mac, and on Linux not", async () => {
      const said = await looked(true);
      if (isLinux) expect(said).not.toMatch(/LEAK|REACHED|…/);
      else expect(said).toContain('"perl sysctl":"LEAK"');
    });

    it("changes the work of an AI that writes, and gives back the code and the output's end", async () => {
      const got = await world({ "a.txt": "1" }, true, (w) =>
        Effect.gen(function* () {
          const one = yield* w.run("echo 2 > a.txt; echo out; echo err >&2; exit 3");
          const long = yield* w.run(
            "node -e 'for (let i = 0; i < 20000; i++) console.log(\"line \" + i)'",
          );
          const secret = yield* w.run(`echo it is ${SECRET}`);
          const slow = yield* w.run("echo begun; sleep 30", 1);
          yield* w.session.close;
          const late = yield* w.run("echo 3 > a.txt");
          yield* w.clear;
          return { one, long, secret, slow, late, a: yield* w.textAt("a.txt") };
        }),
      );
      expect(got.one).toMatch(/^exit code 3 \(\d+\.\d s\)\n/);
      expect(got.one).toContain("out");
      expect(got.one).toContain("err");
      expect(got.long).toContain("line 19999");
      expect(got.long.length).toBeLessThan(26_000);
      expect(got.secret).not.toContain(SECRET);
      expect(got.slow).toMatch(/^stopped after 1 s[\s\S]*begun/);
      expect(got.late).toMatch(/^No command runs any more/);
      expect(got.a).toBe("2\n");
    });

    // What the AIs that write are told to do, for claude's own tools refuse it.
    it("writes in the .claude of the work", async () => {
      const path = ".claude/rules/style.md";
      const got = await world({ [path]: "Use tabs." }, true, (w) =>
        Effect.gen(function* () {
          const said = yield* w.run(`echo 'Use spaces.' > ${path}`);
          yield* w.session.close;
          yield* w.clear;
          return { said, text: yield* w.textAt(path) };
        }),
      );
      expect(got.said).toMatch(/^exit code 0/);
      expect(got.text).toBe("Use spaces.\n");
    });

    it("keeps nothing of what a command of an AI that only reads changed", async () => {
      const got = await world({ "a.txt": "1" }, false, (w) =>
        Effect.gen(function* () {
          const one = yield* w.run("echo 2 > a.txt; cat a.txt");
          const two = yield* w.run("cat a.txt");
          yield* w.session.close;
          return { one, two, a: yield* w.textAt("a.txt") };
        }),
      );
      expect(got.one).toContain("2");
      expect(got.two).toContain("2");
      expect(got.a).toBe("1");
    });

    it("has ended every command when it is closed", async () => {
      const got = await world({ "a.txt": "0" }, true, (w) =>
        Effect.gen(function* () {
          const loop = "i=0; while :; do i=$((i+1)); echo $i > a.txt; sleep 0.02; done";
          const asked = yield* Effect.forkScoped(w.run(`(${loop}) & ${loop}`));
          yield* Effect.sleep(2000);
          const wasBusy = w.session.busy();
          const began = Date.now();
          yield* w.session.close;
          const took = Date.now() - began;
          const before = yield* w.textAt("a.txt");
          yield* Effect.sleep(500);
          return {
            wasBusy,
            took,
            before,
            after: yield* w.textAt("a.txt"),
            said: yield* Fiber.join(asked),
          };
        }),
      );
      expect(got.wasBusy).toBe(true);
      expect(Number(got.before)).toBeGreaterThan(5);
      expect(got.after).toBe(got.before);
      expect(got.said).toMatch(/^No command runs any more/);
      expect(got.took).toBeLessThan(5000);
    });

    it("seals the work though a command made a repository in it, and nothing of that", async () => {
      const got = await world({ "a.txt": "1" }, true, (w) =>
        Effect.gen(function* () {
          const said = yield* w.run(
            "mkdir -p t/r/.git/objects .GIT && echo x > t/r/.git/HEAD && echo kept > t/r/f && chmod 500 t t/r t/r/.git",
          );
          yield* w.session.close;
          const at = yield* w.clear;
          return { said, sealed: yield* w.snapshot, left: readdirSync(join(at, "t/r")) };
        }),
      );
      expect(got.said).toMatch(/^exit code 0/);
      expect(got.sealed.toSorted()).toEqual(["a.txt", "t/r/f"]);
      expect(got.left).toEqual(["f"]);
    });

    if (!isLinux) {
      /** Leaves its command's group and, for 20 s, writes all it can where argv says. */
      const STAYS = `
const { spawn } = require("node:child_process");
const [dirs, ...rest] = process.argv.slice(2);
if (rest.length === 0) {
  const { pid } = spawn(process.execPath, [__filename, dirs, "on"], { detached: true, stdio: "ignore" });
  setTimeout(() => { console.log("pid " + pid); process.exit(0); }, 700);
} else {
  const fs = require("node:fs");
  const places = JSON.parse(dirs);
  const open = fs.openSync("open.txt", "r+");
  const go = (use) => { try { use(); } catch {} };
  let n = 0;
  setTimeout(() => process.exit(0), 20000);
  setInterval(() => {
    n += 1;
    go(() => fs.writeSync(open, String(n).padStart(6), 0));
    for (const dir of places) {
      go(() => process.chdir(dir + "/in"));
      go(() => process.chdir(".."));
      for (const at of [dir, "."]) {
        go(() => fs.mkdirSync(at + "/in"));
        go(() => fs.writeFileSync(at + "/late" + (n % 9), String(n)));
        go(() => fs.mkdirSync(at + "/d" + n));
        go(() => fs.symlinkSync("/nonexistent", at + "/l" + n));
        go(() => fs.mkdirSync(at + "/.git"));
      }
    }
  }, 1);
}
`;
      const pidOf = (said: string) => Number(/pid (\d+)/.exec(said)?.[1]);
      const isAlive = (pid: number) => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };

      /** The end of what would stop them, first: a command of the box might do the same. */
      const killReaper = Effect.sync(() => {
        const pids = execFileSync("/usr/bin/pgrep", ["-f", ` reap ${process.pid}$`], {
          encoding: "utf8",
        });
        expect(pids).toMatch(/^\d+\n$/);
        process.kill(Number(pids), "SIGKILL");
      });

      it("stops a process that left its command's group, with the step", async () => {
        const got = await world({ "open.txt": "000000", "stays.cjs": STAYS }, true, (w) =>
          Effect.gen(function* () {
            const pid = pidOf(yield* w.run(`node stays.cjs '["${w.work}"]'`));
            const between = isAlive(pid);
            const next = yield* w.run("echo next");
            yield* w.session.close;
            const alive = isAlive(pid);
            const names = readdirSync(w.work).length;
            yield* Effect.sleep(300);
            const isSame = readdirSync(w.work).length === names;
            const [said] = yield* w.beside("reader", ["node stays.cjs '[\"/nowhere\"]'"]);
            return { between, next, alive, isSame, beside: isAlive(pidOf(said!)) };
          }),
        );
        expect(got).toEqual({
          between: true,
          next: expect.stringMatching(/^exit code 0 .*\nnext\n$/),
          alive: false,
          isSame: true,
          beside: false,
        });
      });

      it("has the work out of reach of one that stayed all the same, before it is looked at", async () => {
        const got = await world({ "open.txt": "000000", "stays.cjs": STAYS }, true, (w) =>
          Effect.gen(function* () {
            const said = yield* w.run(`node stays.cjs '["${w.work}"]'`);
            yield* killReaper;
            yield* Effect.sleep(500);
            const next = yield* w.run("echo next");
            yield* w.session.close;
            const wrote = () => readdirSync(w.work).length;
            const before = wrote();
            yield* Effect.sleep(300);
            const goesOn = wrote() > before;
            const at = yield* w.clear;
            const look = () => new Set(readdirSync(at, { recursive: true }).map(String));
            const text = () => readFileSync(join(at, "open.txt"), "utf8");
            const [names, open] = [look(), text()];
            const sealed = yield* w.textAt("open.txt");
            yield* Effect.sleep(1000);
            const pid = pidOf(said);
            const result = {
              next: /\n\[the sandbox had ended: .*\]\nnext\n$/.test(next),
              goesOn,
              stayed: isAlive(pid),
              isSame: look().symmetricDifference(names).size === 0,
              hasRepository: names.has(".git"),
              isBack: existsSync(w.work),
              // Known: what it had open it still writes, and a tree once taken is git's own copy.
              openGoesOn: text() !== open,
              sealed: /^ *\d+$/.test(sealed ?? ""),
            };
            process.kill(pid, "SIGKILL");
            return result;
          }),
        );
        expect(got).toEqual({
          next: true,
          goesOn: true,
          stayed: true,
          isSame: true,
          hasRepository: false,
          isBack: false,
          openGoesOn: true,
          sealed: true,
        });
      });

      it("leaves no copy, HOME or TMPDIR to one that stayed all the same", async () => {
        const got = await world({ "open.txt": "000000", "stays.cjs": STAYS }, true, (w) =>
          Effect.gen(function* () {
            const [said] = yield* w.beside(
              "reader",
              [
                'node stays.cjs "[\\"$PWD\\",\\"$HOME\\",\\"${TMPDIR%/}\\"]"; echo "at $PWD $HOME ${TMPDIR%/}"',
              ],
              killReaper,
            );
            const pid = pidOf(said!);
            const stayed = isAlive(pid);
            yield* Effect.sleep(500);
            const places = /at (.*)/.exec(said!)![1]!.split(" ");
            const left = places.flatMap((dir) =>
              readdirSync(dirname(dir)).filter((name) => name.startsWith(basename(dir))),
            );
            process.kill(pid, "SIGKILL");
            return {
              stayed,
              places: places.length,
              left,
              checks: readdirSync(join(w.root, "checks")),
            };
          }),
        );
        expect(got).toEqual({ stayed: true, places: 3, left: [], checks: [] });
      });

      // The proxy's own login is in the environment of the AI's box, as its CLI needs it there:
      // that it can be read is known, and that nothing can be done with it (m4-adapters.md §9).
      it("reaches no proxy of the AI's box, though it can read of it", async () => {
        const said = await world({ "a.txt": "1" }, true, (w) =>
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            const ai = yield* driver.open({
              id: "ai-proxied",
              argv: [
                driver.boxTools.node,
                "-e",
                'const { port } = new URL(process.env.HTTPS_PROXY); const s = require("node:net").connect(port, "127.0.0.1", () => { console.log(process.pid + " " + port); }); setInterval(() => {}, 1000);',
              ],
              cwd: w.outside,
              mounts: [
                ...macNodeMounts(driver.boxTools.node).map((path) => ({
                  host: path,
                  box: path,
                  mode: "ro" as const,
                })),
                { host: w.outside, box: w.outside, mode: "rw" as const },
              ],
              hide: [],
              env: { PATH: "/usr/bin:/bin" },
              network: { kind: "proxy", allowHosts: ["example.com"] },
              limits: {
                memoryMaxBytes: 2 ** 30,
                tasksMax: 64,
                cpuQuotaPercent: 100,
                runtimeMaxSec: 60,
              },
            });
            yield* ai.closeStdin;
            const first = yield* Stream.runHead(ai.stdout);
            const [pid, port] = Buffer.from(first._tag === "Some" ? first.value : [])
              .toString("utf8")
              .trim()
              .split(" ");
            return yield* w.run(
              `/usr/bin/perl -e 'my $m=pack("i3",1,49,$ARGV[0]); my $b="\\0"x(1<<20); my $n=pack("Q",1<<20); syscall(202,$m,3,$b,$n,0,0); print $b =~ /HTTPS_PROXY=http:..fck:/ ? "read\\n" : "unread\\n"' ${pid}; node -e 'require("node:net").connect(${port}, "127.0.0.1").on("connect", () => { console.log("REACHED"); process.exit(); }).on("error", (error) => console.log("refused " + error.code))'`,
            );
          }),
        );
        expect(said).toMatch(/^exit code 0 .*\nread\nrefused EPERM\n$/);
      });
    }

    it("ends a process that left its command's group, with the step", async () => {
      const got = await world(
        {
          "a.txt": "0",
          "leave.cjs": `
const { spawn } = require("node:child_process");
spawn("/bin/sh", ["-c", "for i in $(seq 1 400); do echo $i > a.txt; sleep 0.02; done"], { detached: true, stdio: "ignore" }).unref();
`,
        },
        true,
        (w) =>
          Effect.gen(function* () {
            yield* w.run("node leave.cjs; sleep 0.5");
            yield* w.session.close;
            const before = yield* w.textAt("a.txt");
            yield* Effect.sleep(1000);
            const after = yield* w.textAt("a.txt");
            yield* Effect.sleep(9000);
            return { before, after };
          }),
      );
      console.log("detached:", JSON.stringify(got));
      expect(got.after).toBe(got.before);
    });

    it("gives up on a command that stopped the keeper itself, and goes on in another box", async () => {
      const got = await world({ "a.txt": "1" }, true, (w) =>
        Effect.gen(function* () {
          const began = Date.now();
          const stopped = yield* w.run("echo begun; kill -STOP $PPID; sleep 100", 1);
          const took = Date.now() - began;
          const next = yield* w.run("echo next");
          return { stopped, took, next };
        }),
      );
      console.log(got);
      expect(got.stopped).toMatch(
        /^stopped after 1 s: .* its result is not known .*\n\[the sandbox ended with it, and all that ran in the background: /,
      );
      expect(got.took).toBeLessThan(20_000);
      expect(got.next).toMatch(/^exit code 0 .*\nnext\n$/);
    });

    if (bun !== undefined) {
      it("gives AIs that review at once the packages, and to each a copy and a HOME of its own", async () => {
        const commands = (name: string) => [
          `node -p 'require("is-odd")(3)' && mkdir -p node_modules/.vite node_modules/.vite-temp && echo ${name} | tee mine "$HOME/mine" node_modules/.vite/x node_modules/.vite-temp/x > /dev/null && rm -rf node_modules/is-odd`,
          `sleep 1; cat mine "$HOME/mine" node_modules/.vite/x node_modules/.vite-temp/x; ls node_modules`,
        ];
        const got = await world(LOCKED, true, (w) =>
          Effect.gen(function* () {
            const said = yield* Effect.all(
              [w.beside("one", commands("one")), w.beside("two", commands("two"))],
              { concurrency: "unbounded" },
            );
            return { said, after: yield* w.run("node -p 'require(\"is-odd\")(3)'; ls") };
          }),
        );
        for (const [at, name] of ["one", "two"].entries()) {
          expect(got.said[at]![0]).toMatch(/^exit code 0 .*\ntrue/);
          expect(got.said[at]![1]).toContain(`\n${`${name}\n`.repeat(4)}`);
          expect(got.said[at]![1]).not.toContain("is-odd");
        }
        expect(got.after).toMatch(/^exit code 0 .*\ntrue\n/);
        expect(got.after).not.toContain("mine");
      });

      it("has none of them where what is to run after them fails, until it does not", async () => {
        const after = `
const fs = require("node:fs");
fs.writeFileSync("node_modules/is-odd/index.js", "module.exports = () => 'after'");
if (fs.existsSync("fine")) process.exit(0);
fs.mkdirSync("node_modules/locked/x", { recursive: true });
fs.symlinkSync(process.cwd(), "node_modules/locked/work");
fs.chmodSync("node_modules/locked", 0);
process.exit(3);
`;
        const got = await world({ ...LOCKED, "after.cjs": after }, true, (w) =>
          Effect.all([w.run("ls; touch fine"), w.run("node -p 'require(\"is-odd\")(3)'; ls")]),
        );
        expect(got[0]).toMatch(/^exit code 0 .*\n\[no node_modules here: /);
        expect(got[0]).toMatch(/\nafter\.cjs\nbun\.lock\npackage\.json\n$/);
        expect(got[1]).toMatch(/^exit code 0 .*\n\[the sandbox had ended: .*\nafter\n/);
        expect(got[1]).toContain("node_modules");
      });

      it("has the packages of the lockfile, and none of them in the sealed work", async () => {
        const got = await world(LOCKED, true, (w) =>
          Effect.gen(function* () {
            const said = yield* w.run(
              "node -p 'require(\"is-odd\")(3)'; mkdir -p sub/node_modules/x; echo 1 > sub/node_modules/x/y; echo kept > sub/z",
            );
            const again = yield* w.run("node -p 'require(\"is-odd\")(4)'; bun --version");
            yield* w.session.close;
            const mixed = yield* w.snapshot;
            const at = yield* w.clear;
            return {
              said,
              again,
              mixed: mixed.length,
              sealed: yield* w.snapshot,
              left: readdirSync(at),
              there: existsSync(join(at, "node_modules")),
            };
          }),
        );
        console.log(got.said, got.again, got.mixed);
        expect(got.said).toMatch(/^exit code 0 .*\ntrue/);
        expect(got.again).toMatch(/^exit code 0 .*\nfalse\n/);
        // The bun that installs, and no other.
        expect(got.again.trimEnd().split("\n").at(-1)).toBe(BUN_VERSION);
        expect(got.mixed).toBeGreaterThan(5);
        expect(got.sealed.toSorted()).toEqual(["bun.lock", "package.json", "sub/z"]);
        expect(got.there).toBe(false);
      });
    }
  });
} else {
  it.skip("needs FCK_SANDBOX_IT", () => {});
}
