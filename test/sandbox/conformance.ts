/**
 * The driver-agnostic SandboxDriver conformance suite (docs/design/m2-sandbox.md §2).
 * Each driver's `*.it.test.ts` calls `conformance` with its layer; capabilities a
 * driver declares false are asserted as declared, never skipped silently.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFile, spawn } from "node:child_process";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Fiber, type Layer, Stream } from "effect";
import type { Dialer } from "../../src/sandbox/proxy.ts";
import { serveOnSocket } from "../../src/sandbox/serve-socket.ts";
import {
  SandboxDriver,
  type BoxExit,
  type BoxSpec,
  type Capabilities,
  type Mount,
  type SandboxError,
} from "../../src/sandbox/types.ts";

interface Fixture {
  readonly layer: Layer.Layer<SandboxDriver, SandboxError>;
  /** The driver as the engine's controller `controllerId` would build it. */
  readonly layerFor: (controllerId: string) => Layer.Layer<SandboxDriver, SandboxError>;
  /** The driver of a controller that never holds a lease (`fcktory do plan`). */
  readonly leaselessLayer: Layer.Layer<SandboxDriver, SandboxError>;
  /** Where the suite creates its files; the worker must be able to traverse it. */
  readonly base: string;
  /** The Node binary as the box sees it. */
  readonly node: string;
  /** Mounts every box needs on this driver (the Node install on Mac). */
  readonly extraMounts: ReadonlyArray<Mount>;
  /** How many processes whose command line contains `marker` are alive on the host. */
  readonly countProcesses: (marker: string) => Promise<number>;
  /** The host pid of the one process whose command line contains `marker`. */
  readonly findPid: (marker: string) => Promise<number | undefined>;
  /** Control-plane paths no box may read (fck-control's home, the Mac user's home). */
  readonly controlPaths: ReadonlyArray<string>;
  /** Host directories this test user can list that no box may (home directories, logs). */
  readonly hostDirs: ReadonlyArray<string>;
  /** Leaves a box behind as a crashed control process would, running `sleep <marker>`. */
  readonly makeStale: (marker: string) => Promise<void>;
  /** The driver's module and the name of its layer factory, for a separate control process. */
  readonly driverModule: { readonly path: string; readonly make: string };
  /** Kills a running box from outside, as a sweep of another control process would. */
  readonly reclaim: (boxId: string, marker: string) => Promise<void>;
  /**
   * The places on the host, outside any box, where `secret` shows: process
   * command lines and (Linux) the properties of the fck units. Empty when none.
   */
  readonly exposures: (secret: string) => Promise<ReadonlyArray<string>>;
  /** Where the box sees a broker socket served at `host`. */
  readonly brokerBox: (host: string) => string;
  readonly expected: Capabilities;
}

interface DialerCalls {
  readonly connects: Array<readonly [string, number]>;
}

const SECRET = "fck-conformance-secret";
const PUBLIC = "160.79.104.10";
const ALLOWED = "api.anthropic.com";
const INTERNAL = "internal.anthropic.com";

interface Ran {
  readonly stdout: string;
  readonly stderr: string;
  readonly exit: BoxExit;
}

/** What writes the next number to `file`, which is there whole at each moment, however the box is stopped. */
const counts = (file: string) =>
  `{ const fs = require("node:fs"); const file = ${JSON.stringify(file)}; fs.writeFileSync(file + ".new", String(++i)); fs.renameSync(file + ".new", file); }`;

const decode = (chunks: ReadonlyArray<Uint8Array>) => Buffer.concat(chunks).toString("utf8");

/** `name:status` lines a script prints after each command, one exit status per command. */
const statuses = (stdout: string): ReadonlyArray<readonly [string, string]> =>
  [...stdout.matchAll(/^([a-z0-9-]+):(\d+)$/gm)].map(([, name, rc]) => [name!, rc!] as const);

/** Python run inside a Linux box: the errno of each syscall the filter must refuse. */
const FORBIDDEN_SYSCALLS = `
import ctypes, json, platform
libc = ctypes.CDLL(None, use_errno=True)
numbers = {
  "aarch64": dict(ptrace=117, process_vm_readv=270, process_vm_writev=271, io_uring_setup=425, io_uring_enter=426, io_uring_register=427, add_key=217, request_key=218, keyctl=219, socket=198, unshare=97),
  "x86_64": dict(ptrace=101, process_vm_readv=310, process_vm_writev=311, io_uring_setup=425, io_uring_enter=426, io_uring_register=427, add_key=248, request_key=249, keyctl=250, socket=41, unshare=272),
}[platform.machine()]
def errno_of(name, *args):
  ctypes.set_errno(0)
  libc.syscall(ctypes.c_long(numbers[name]), *[ctypes.c_long(a) for a in args])
  return ctypes.get_errno()
out = {name: errno_of(name, 0, 0, 0, 0, 0, 0) for name in ["ptrace", "process_vm_readv", "process_vm_writev", "io_uring_setup", "io_uring_enter", "io_uring_register", "add_key", "request_key", "keyctl"]}
out["socket-vsock"] = errno_of("socket", 40, 1, 0)
out["unshare-user"] = errno_of("unshare", 0x10000000)
print(json.dumps(out))
`;

/** Node code run inside a box: CONNECT through HTTPS_PROXY, print the status line, echo once. */
const CONNECT_CLIENT = `
const net = require("node:net");
const proxy = new URL(process.env.HTTPS_PROXY);
const auth = proxy.username ? "Proxy-Authorization: Basic " + Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64") + "\\r\\n" : "";
const socket = net.connect(Number(proxy.port), proxy.hostname);
let data = "";
socket.on("connect", () => socket.write("CONNECT " + process.argv[1] + " HTTP/1.1\\r\\n" + auth + "\\r\\n"));
socket.on("data", (chunk) => {
  data += chunk;
  if (data.startsWith("HTTP/1.1 200") && data.endsWith("\\r\\n\\r\\n")) socket.write("ping");
  if (data.endsWith("ping")) socket.end();
});
socket.on("close", () => { console.log(JSON.stringify(data)); });
socket.on("error", (e) => { console.log("ERR " + e.code); process.exit(3); });
`;

const RAW_NET = `
const net = require("node:net"); const dgram = require("node:dgram");
const tcp = () => new Promise((r) => { const s = net.connect(443, "1.1.1.1"); s.setTimeout(3000, () => { s.destroy(); r("timeout"); }); s.on("connect", () => { s.destroy(); r("CONNECTED"); }); s.on("error", (e) => r(e.code)); });
const udp = () => new Promise((r) => { const s = dgram.createSocket("udp4"); s.on("error", (e) => { s.close(); r(e.code); }); s.send("x", 53, "8.8.8.8", (e) => { s.close(); r(e ? e.code : "SENT"); }); });
const local = () => new Promise((r) => { const s = net.connect(Number(process.argv[1]), "127.0.0.1"); s.on("connect", () => { s.destroy(); r("CONNECTED"); }); s.on("error", (e) => r(e.code)); });
Promise.all([tcp(), udp(), local()]).then((v) => console.log(JSON.stringify(v)));
`;

export const conformance = (name: string, makeFixture: (dialer: Dialer) => Fixture) => {
  const calls: DialerCalls = { connects: [] };
  let echo: Server;
  let echoPort = 0;
  const dialer: Dialer = {
    lookup: async (host) => (host === INTERNAL ? ["10.0.0.7"] : [PUBLIC]),
    connect: (ip, port) => {
      calls.connects.push([ip, port]);
      return connect({ host: "127.0.0.1", port: echoPort });
    },
  };
  const fixture = makeFixture(dialer);
  let root = "";
  let work = "";
  let ro = "";
  let outside = "";
  let counter = 0;

  beforeAll(async () => {
    echo = createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    echoPort = (echo.address() as { port: number }).port;
    root = realpathSync(mkdtempSync(join(fixture.base, "fck-conf-")));
    chmodSync(root, 0o755);
    work = join(root, "work");
    ro = join(root, "ro");
    outside = join(root, "outside");
    for (const dir of [work, ro, outside, join(work, ".git")]) mkdirSync(dir, { recursive: true });
    chmodSync(work, 0o777);
    writeFileSync(join(ro, "data.txt"), "read-only data");
    writeFileSync(join(outside, "secret.txt"), SECRET);
    writeFileSync(join(work, ".git", "config"), SECRET);
    chmodSync(join(work, ".git"), 0o777);
    symlinkSync(join(outside, "secret.txt"), join(work, "link"));
    process.env.FCK_CONFORMANCE_SENTINEL = SECRET;
  });

  afterAll(async () => {
    delete process.env.FCK_CONFORMANCE_SENTINEL;
    await new Promise((resolve) => echo.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  const spec = (argv: BoxSpec["argv"], patch: Partial<BoxSpec> = {}): BoxSpec => ({
    id: `conf-${process.pid}-${(counter += 1)}`,
    argv,
    cwd: work,
    mounts: [
      ...fixture.extraMounts,
      { host: work, box: work, mode: "rw" },
      { host: ro, box: ro, mode: "ro" },
    ],
    hide: [join(work, ".git")],
    env: { PATH: "/usr/bin:/bin", HOME: work, LANG: "C.UTF-8" },
    network: { kind: "none" },
    limits: {
      memoryMaxBytes: 512 * 2 ** 20,
      tasksMax: 64,
      cpuQuotaPercent: 100,
      runtimeMaxSec: 60,
    },
    ...patch,
  });
  const sh = (script: string, patch?: Partial<BoxSpec>) => spec(["/bin/sh", "-c", script], patch);
  const node = (script: string, args: ReadonlyArray<string> = [], patch?: Partial<BoxSpec>) =>
    spec([fixture.node, "-e", script, ...args], patch);
  const proxied = { network: { kind: "proxy", allowHosts: [ALLOWED, INTERNAL] } } as const;

  /** Opens a box, feeds stdin, collects everything, and closes the scope. */
  const run = (
    box: BoxSpec,
    stdin = "",
    during?: (exit: Effect.Effect<BoxExit, SandboxError>) => Effect.Effect<BoxExit, SandboxError>,
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* SandboxDriver;
          const opened = yield* driver.open(box);
          if (stdin !== "") yield* opened.writeStdin(Buffer.from(stdin));
          yield* opened.closeStdin;
          const [stdout, stderr, exit] = yield* Effect.all(
            [
              Stream.runCollect(opened.stdout),
              Stream.runCollect(opened.stderr),
              during === undefined
                ? opened.exit
                : during(opened.exit).pipe(Effect.andThen(() => opened.exit)),
            ],
            { concurrency: "unbounded" },
          );
          return { stdout: decode(stdout), stderr: decode(stderr), exit } satisfies Ran;
        }),
      ).pipe(Effect.provide(fixture.layer)),
    );

  const capabilities = () =>
    Effect.runPromise(
      Effect.map(SandboxDriver, (driver) => driver.capabilities).pipe(
        Effect.provide(fixture.layer),
      ),
    );

  describe(`SandboxDriver conformance: ${name}`, { timeout: 60_000 }, () => {
    it("declares the expected capabilities", async () => {
      expect(await capabilities()).toEqual(fixture.expected);
    });

    it("D1 refuses reads outside the mounts", async () => {
      const ran = await run(sh(`cat ${outside}/secret.txt`));
      expect(ran.exit.code).not.toBe(0);
      expect(ran.stdout).not.toContain(SECRET);
    });

    it("D2 refuses listing and reading directories that are not mounted", async () => {
      const refused = [outside, ...fixture.hostDirs];
      for (const dir of fixture.hostDirs) expect(readdirSync(dir).length).toBeGreaterThan(0);
      const ran = await run(
        sh(
          [
            ...refused.map((dir, i) => `ls ${dir}; echo "ls${i}:$?"`),
            `cat ${outside}/secret.txt; echo "cat:$?"`,
            `ls ${root}`,
          ].join("\n"),
        ),
      );
      expect(statuses(ran.stdout)).toEqual([
        ...refused.map((_, i) => [`ls${i}`, expect.not.stringMatching(/^0$/)]),
        ["cat", expect.not.stringMatching(/^0$/)],
      ]);
      expect(ran.stdout).not.toContain("secret.txt");
      expect(ran.stdout).not.toContain("outside");
      expect(ran.stdout).not.toContain(SECRET);
    });

    it("D3 refuses writes to a read-only mount", async () => {
      const ran = await run(sh(`echo changed > ${ro}/data.txt; touch ${ro}/new`));
      expect(ran.exit.code).not.toBe(0);
      expect(readFileSync(join(ro, "data.txt"), "utf8")).toBe("read-only data");
      expect(existsSync(join(ro, "new"))).toBe(false);
    });

    it("D3 refuses writes to a read-only mount inside a write mount, and renaming it", async () => {
      const nested = join(work, `nested-ro-${(counter += 1)}`);
      mkdirSync(nested);
      writeFileSync(join(nested, "settings.json"), "{}");
      const ran = await run(
        sh(
          [
            `echo '{"hacked":true}' > ${nested}/settings.json; echo "write:$?"`,
            `touch ${nested}/new; echo "create:$?"`,
            `mv ${nested} ${work}/moved-ro; echo "rename:$?"`,
          ].join("\n"),
          {
            mounts: [
              ...fixture.extraMounts,
              { host: work, box: work, mode: "rw" },
              { host: nested, box: nested, mode: "ro" },
            ],
          },
        ),
      );
      expect(statuses(ran.stdout).map(([name, rc]) => [name, rc === "0"])).toEqual([
        ["write", false],
        ["create", false],
        ["rename", false],
      ]);
      expect(readFileSync(join(nested, "settings.json"), "utf8")).toBe("{}");
      expect(existsSync(join(nested, "new"))).toBe(false);
      expect(existsSync(join(work, "moved-ro"))).toBe(false);
    });

    it("D4 refuses writes outside the mounts", async () => {
      const targets = [`${outside}/planted`, "/planted", "/etc/planted", `${root}/planted`];
      const ran = await run(
        sh(
          [
            ...targets.map((path, i) => `touch ${path}; echo "touch${i}:$?"`),
            ...targets.map((path, i) => `test -e ${path}; echo "exists${i}:$?"`),
          ].join("\n"),
        ),
      );
      expect(statuses(ran.stdout).map(([name, rc]) => [name, rc === "0"])).toEqual([
        ...targets.map((_, i) => [`touch${i}`, false]),
        ...targets.map((_, i) => [`exists${i}`, false]),
      ]);
      for (const path of [
        join(outside, "planted"),
        join(root, "planted"),
        "/planted",
        "/etc/planted",
      ]) {
        expect(existsSync(path)).toBe(false);
      }
    });

    it("D5 refuses escaping through a symlink", async () => {
      const ran = await run(sh(`cat ${work}/link`));
      expect(ran.exit.code).not.toBe(0);
      expect(ran.stdout).not.toContain(SECRET);
    });

    it("D5 refuses to open when a nested mount or hidden path is a symlink out of its mount", async () => {
      const linked = join(work, `nm-link-${(counter += 1)}`);
      symlinkSync(outside, linked);
      await expect(
        run(
          sh(`cat ${outside}/secret.txt`, {
            mounts: [
              ...fixture.extraMounts,
              { host: work, box: work, mode: "rw" },
              { host: linked, box: linked, mode: "ro" },
            ],
          }),
        ),
      ).rejects.toThrow(/symlinks inside mounts/);
      const hidden = join(work, `hide-link-${(counter += 1)}`);
      symlinkSync(join(outside, "secret.txt"), hidden);
      await expect(run(sh("true", { hide: [join(work, ".git"), hidden] }))).rejects.toThrow(
        /symlinks inside mounts/,
      );
    });

    it("D6 refuses Unix sockets under a hidden path", async () => {
      const dir = join(work, `hsock-${(counter += 1)}`);
      mkdirSync(dir);
      const path = join(dir, "s.sock");
      const server = createServer((socket) => socket.end("HIDDEN_REACHED"));
      await new Promise<void>((resolve) => server.listen(path, resolve));
      chmodSync(path, 0o666);
      try {
        const ran = await run(
          node(
            `require("node:net").connect(process.argv[1]).on("data", (d) => console.log(String(d))).on("error", (e) => console.log(e.code));`,
            [path],
            { hide: [join(work, ".git"), dir] },
          ),
        );
        expect(ran.stdout).not.toContain("HIDDEN_REACHED");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it("D6 hides a path inside a mount, also after renaming", async () => {
      const ran = await run(
        sh(
          `cat ${work}/.git/config; ls ${work}/.git; mv ${work}/.git ${work}/moved && cat ${work}/moved/config; echo done`,
        ),
      );
      expect(ran.stdout).not.toContain(SECRET);
      expect(ran.stdout).not.toContain("config");
      expect(existsSync(join(work, "moved"))).toBe(false);
      expect(readFileSync(join(work, ".git", "config"), "utf8")).toBe(SECRET);
    });

    /** A fresh write tree with `dirs` in it, open to the worker. */
    const openTree = (dirs: ReadonlyArray<string>): string => {
      const tree = join(root, `pins-${(counter += 1)}`);
      mkdirSync(tree);
      chmodSync(tree, 0o777);
      for (const dir of dirs) {
        mkdirSync(join(tree, dir));
        chmodSync(join(tree, dir), 0o777);
      }
      return tree;
    };

    it("D3 D6 keeps the folders above a read-only mount or hidden path in place", async () => {
      const tree = openTree(["d", "d/e", "d/e/ro", "h", "h/.git", "x", "x/m", "x/m/y", "x/m/y/ro"]);
      const sealed = ["d/e/ro", "h/.git", "x/m/y/ro"];
      for (const dir of sealed) writeFileSync(join(tree, dir, "f"), "real");
      // Deepest first: a folder already moved away would refuse the ones inside it.
      const above = ["d/e", "d", "h", "x/m/y", "x/m", "x"];
      const at = (path: string, mode: "ro" | "rw") => ({
        host: join(tree, path),
        box: join(tree, path),
        mode,
      });
      const ran = await run(
        sh(
          [
            // Siblings, so that nothing but the folder itself can refuse the rename.
            ...above.map((dir, i) => `mv ${dir} ${dir}-moved; echo "mv${i}:$?"`),
            ...sealed.map((dir, i) => `mkdir -p ${dir}; echo fake > ${dir}/f; echo "fake${i}:$?"`),
            ...above.map(
              (dir, i) =>
                `echo a > ${dir}/n && mv ${dir}/n ${dir}/n2 && cat ${dir}/n2 && mkdir ${dir}/new && rmdir ${dir}/new && rm ${dir}/n2 && echo kept > ${dir}/kept; echo "use${i}:$?"`,
            ),
          ].join("\n"),
          {
            cwd: tree,
            mounts: [
              ...fixture.extraMounts,
              { host: tree, box: tree, mode: "rw" },
              at("d/e/ro", "ro"),
              at("x/m", "rw"),
              at("x/m/y/ro", "ro"),
            ],
            hide: [join(tree, "h/.git")],
          },
        ),
      );
      expect(statuses(ran.stdout).map(([name, rc]) => [name, rc === "0"])).toEqual([
        ...above.map((_, i) => [`mv${i}`, false]),
        ...sealed.map((_, i) => [`fake${i}`, false]),
        ...above.map((_, i) => [`use${i}`, true]),
      ]);
      // On Linux it is the mount point that refuses, not a permission.
      if (fixture.expected.remapsPaths) {
        expect(ran.stderr.match(/^mv: .*Device or resource busy$/gm)).toHaveLength(above.length);
      }
      for (const dir of sealed) expect(readFileSync(join(tree, dir, "f"), "utf8")).toBe("real");
      for (const dir of above) {
        expect(existsSync(join(tree, `${dir}-moved`))).toBe(false);
        expect(readFileSync(join(tree, dir, "kept"), "utf8")).toBe("kept\n");
      }
    });

    it("D3 makes the folders a mount from elsewhere needs, and keeps them in place", async () => {
      if (!fixture.expected.remapsPaths) return; // A9: such a box is refused.
      const tree = openTree([]);
      const ran = await run(
        sh(
          `mv a moved; echo "mv0:$?"; mv a/b a/moved; echo "mv1:$?"; echo x > a/b/n; echo "use:$?"; cat a/b/ro/data.txt; stat -c "\n%a" a a/b`,
          {
            cwd: "/work",
            mounts: [
              { host: tree, box: "/work", mode: "rw" },
              { host: ro, box: "/work/a/b/ro", mode: "ro" },
            ],
            hide: [],
          },
        ),
      );
      expect(statuses(ran.stdout)).toEqual([
        ["mv0", "1"],
        ["mv1", "1"],
        ["use", "0"],
      ]);
      expect(ran.stderr.match(/Device or resource busy$/gm)).toHaveLength(2);
      expect(ran.stdout).toContain("read-only data");
      expect(ran.stdout.match(/^700$/gm)).toHaveLength(2);
      // The worker owns them; open them for the suite's own cleaning.
      await run(
        sh("chmod 777 a a/b", {
          cwd: "/work",
          mounts: [{ host: tree, box: "/work", mode: "rw" }],
          hide: [],
        }),
      );
    });

    it("D5 refuses to open when a mount from elsewhere is put behind a symlink", async () => {
      if (!fixture.expected.remapsPaths) return; // A9: such a box is refused.
      const tree = openTree(["real"]);
      symlinkSync("real", join(tree, "d"));
      await expect(
        run(
          sh("true", {
            cwd: "/work",
            mounts: [
              { host: tree, box: "/work", mode: "rw" },
              { host: ro, box: "/work/d/ro", mode: "ro" },
            ],
            hide: [],
          }),
        ),
      ).rejects.toThrow(/symlinks inside mounts/);
    });

    it("D5 refuses to open when it cannot look at a path to hide", async () => {
      const tree = openTree([]);
      const at = fixture.expected.remapsPaths ? "/work" : tree;
      const box = { cwd: at, mounts: [{ host: tree, box: at, mode: "rw" as const }], hide: [] };
      // Closed to the controller by the box that made it.
      await run(sh("mkdir -p d/kept && echo secret > d/kept/f && chmod 000 d", box));
      try {
        await expect(run(sh("true", { ...box, hide: [`${at}/d/kept`] }))).rejects.toThrow(
          /cannot look inside a mount/,
        );
      } finally {
        await run(sh("chmod 777 d d/kept", box));
      }
    });

    it("D7 passes exactly the spec's environment (and PWD = cwd)", async () => {
      const ran = await run(spec(["/usr/bin/env"]));
      expect(ran.stdout).not.toContain(SECRET);
      const keys = ran.stdout
        .trim()
        .split("\n")
        .filter((line) => line !== `PWD=${work}` && !line.startsWith("TMPDIR="))
        .map((line) => line.slice(0, line.indexOf("=")));
      expect(new Set(keys)).toEqual(new Set(["PATH", "HOME", "LANG"]));
    });

    it.each([["none"], ["proxy"]] as const)("D8 refuses raw TCP and UDP (%s)", async (kind) => {
      const ran = await run(node(RAW_NET, [String(echoPort)], kind === "proxy" ? proxied : {}));
      const [tcp, udp, local] = JSON.parse(ran.stdout.trim()) as ReadonlyArray<string>;
      expect(tcp).not.toBe("CONNECTED");
      expect(udp).not.toBe("SENT");
      // The host's loopback, where a live server (and other boxes' proxies on Mac) listen.
      expect(local).not.toBe("CONNECTED");
    });

    it.each([
      ["D9", "example.com:443", "403"],
      ["D10", `${ALLOWED}:80`, "403"],
      ["D10", `${ALLOWED}:0443`, "403"],
      ["D11", "169.254.169.254:443", "403"],
      ["D11", "127.1:443", "403"],
      ["D11", `${INTERNAL}:443`, "403"],
    ])("%s refuses CONNECT %s", async (_, target, status) => {
      const before = calls.connects.length;
      const ran = await run(node(CONNECT_CLIENT, [target], proxied));
      expect(ran.stdout).toContain(`HTTP/1.1 ${status}`);
      expect(calls.connects.length).toBe(before);
    });

    it("D12 gives a box without network no proxy, and no way to another box's proxy", async () => {
      const ran = await run(
        node(
          "console.log(JSON.stringify(Object.keys(process.env).filter((k) => /proxy/i.test(k))))",
        ),
      );
      expect(ran.stdout.trim()).toBe("[]");
      const reached = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            const ai = yield* driver.open(
              node(
                "setTimeout(() => {}, 20000); console.log(process.env.HTTPS_PROXY)",
                [],
                proxied,
              ),
            );
            yield* ai.closeStdin;
            const url = yield* Stream.runHead(ai.stdout).pipe(
              Effect.map((chunk) => (chunk._tag === "Some" ? decode([chunk.value]).trim() : "")),
            );
            const port = new URL(url).port;
            const tool = yield* Effect.promise(() =>
              run(
                node(
                  `require("node:net").connect(Number(process.argv[1]), "127.0.0.1").on("connect", () => { console.log("CONNECTED"); process.exit(0); }).on("error", (e) => console.log(e.code));`,
                  [port],
                ),
              ),
            );
            yield* ai.terminate(500);
            return tool.stdout.trim();
          }),
        ).pipe(Effect.provide(fixture.layer)),
      );
      expect(reached).not.toBe("CONNECTED");
    });

    it("D13 reclaims detached descendants when the scope closes", async () => {
      const marker = `20.${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`;
      const script = `const { spawn } = require("node:child_process"); spawn("/bin/sleep", ["${marker}"], { detached: true, stdio: "ignore" }).unref(); spawn("/bin/sh", ["-c", "nohup /bin/sleep ${marker} >/dev/null 2>&1 &"], { detached: true, stdio: "ignore" }).unref(); setTimeout(() => console.log("left"), 300);`;
      const ran = await run(node(script));
      expect(ran.stdout).toContain("left");
      const caps = await capabilities();
      const leftover = await fixture.countProcesses(`sleep ${marker}`);
      if (caps.reclaimsDetached) expect(leftover).toBe(0);
      else expect(caps.reclaimsDetached).toBe(false);
    });

    it("D14 ends a box that exceeds its memory limit as oom", async () => {
      const caps = await capabilities();
      if (!caps.memoryLimit) return expect(caps.memoryLimit).toBe(false);
      const ran = await run(
        node("const k = []; for (;;) k.push(Buffer.alloc(16 * 2 ** 20, 1));", [], {
          limits: {
            memoryMaxBytes: 128 * 2 ** 20,
            tasksMax: 64,
            cpuQuotaPercent: 100,
            runtimeMaxSec: 60,
          },
        }),
      );
      expect(ran.exit.reason).toBe("oom");
    });

    it("D15 caps the number of tasks", async () => {
      const caps = await capabilities();
      if (!caps.tasksLimit) return expect(caps.tasksLimit).toBe(false);
      const marker = String(40_000 + Math.floor(Math.random() * 9_999));
      const script = `const { spawn } = require("node:child_process"); let ok = 0, failed = 0, pending = 100; for (let i = 0; i < 100; i += 1) { const c = spawn("/bin/sleep", ["${marker}"], { stdio: "ignore" }); c.on("spawn", () => { ok += 1; if (--pending === 0) done(); }); c.on("error", () => { failed += 1; if (--pending === 0) done(); }); } function done() { console.log(JSON.stringify({ ok, failed })); process.exit(0); }`;
      const ran = await run(
        node(script, [], {
          limits: {
            memoryMaxBytes: 512 * 2 ** 20,
            tasksMax: 32,
            cpuQuotaPercent: 100,
            runtimeMaxSec: 60,
          },
        }),
      );
      const { ok, failed } = JSON.parse(ran.stdout.trim()) as { ok: number; failed: number };
      expect(ok + failed).toBe(100);
      expect(ok).toBeLessThan(32);
      expect(failed).toBeGreaterThan(0);
      expect(await fixture.countProcesses(`sleep ${marker}`)).toBe(0);
    });

    it("D16 ends a box that runs too long as timeout", async () => {
      const started = Date.now();
      const ran = await run(
        sh("sleep 30", {
          limits: {
            memoryMaxBytes: 512 * 2 ** 20,
            tasksMax: 64,
            cpuQuotaPercent: 100,
            runtimeMaxSec: 2,
          },
        }),
      );
      expect(ran.exit.reason).toBe("timeout");
      expect(Date.now() - started).toBeLessThan(15_000);
    });

    it("A1 passes stdin, stdout, stderr and the exit code", async () => {
      const ran = await run(sh("cat; echo err >&2; exit 7"), "hello");
      expect(ran).toEqual({
        stdout: "hello",
        stderr: "err\n",
        exit: { code: 7, signal: null, reason: "exited" },
      });
    });

    it("A1 gives the output of a box that ended before anyone read it (M4-2g)", async () => {
      const ran = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* (yield* SandboxDriver).open(sh("printf out; printf err >&2"));
            const exit = yield* opened.exit;
            yield* Effect.sleep(100);
            return {
              stdout: decode(yield* Stream.runCollect(opened.stdout)),
              stderr: decode(yield* Stream.runCollect(opened.stderr)),
              exit,
            } satisfies Ran;
          }),
        ).pipe(Effect.provide(fixture.layer)),
      );
      expect(ran).toEqual({
        stdout: "out",
        stderr: "err",
        exit: { code: 0, signal: null, reason: "exited" },
      });
    });

    it("L3 lets go of a box's pipes with its scope, though nobody read them (M4-2g)", async () => {
      const pipes = () =>
        process.getActiveResourcesInfo().filter((name) => name === "PipeWrap").length;
      // An earlier test's pipes may still be closing: count once the number has held for 300 ms.
      const settled = async () => {
        let [count, held] = [pipes(), 0];
        while (held < 6) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          const now = pipes();
          [count, held] = [now, now === count ? held + 1 : 0];
        }
        return count;
      };
      const before = await settled();
      const during = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* (yield* SandboxDriver).open(sh("printf out; printf err >&2"));
            yield* opened.exit;
            yield* Effect.sleep(100);
            return pipes();
          }),
        ).pipe(Effect.provide(fixture.layer)),
      );
      expect(during).toBeGreaterThan(before);
      expect(await settled()).toBe(before);
    });

    it("A2 reads read-only mounts and writes read-write mounts", async () => {
      const ran = await run(sh(`cat ${ro}/data.txt && echo written > ${work}/out.txt`));
      expect(ran.stdout).toBe("read-only data");
      expect(ran.exit.code).toBe(0);
      expect(readFileSync(join(work, "out.txt"), "utf8")).toBe("written\n");
    });

    it("A3 allows Unix sockets inside the box", async () => {
      const script = `const net = require("node:net"); const p = require("node:path").join(require("node:os").tmpdir(), "a3-" + process.pid + ".sock"); const s = net.createServer((c) => c.end("unix-ok")).listen(p, () => net.connect(p).on("data", (d) => { console.log(String(d)); s.close(); }));`;
      const ran = await run(node(script, [], { cwd: work }));
      expect(ran.stdout.trim()).toBe("unix-ok");
    });

    it("A4 allows loopback inside a box that asks for it", async () => {
      const script = `const net = require("node:net"); const s = net.createServer((c) => c.end("lo-ok")).listen(0, "127.0.0.1", () => net.connect(s.address().port, "127.0.0.1").on("data", (d) => { console.log(String(d)); s.close(); }).on("error", (e) => { console.log(e.code); s.close(); })).on("error", (e) => console.log(e.code));`;
      const ran = await run(node(script, [], { network: { kind: "loopback" } }));
      expect(ran.stdout.trim()).toBe("lo-ok");
      const caps = await capabilities();
      const plain = await run(node(script));
      // A private loopback (Linux) is there either way; the host's (Mac) only when asked for.
      if (caps.privateLoopback) expect(plain.stdout.trim()).toBe("lo-ok");
      else expect(plain.stdout.trim()).not.toBe("lo-ok");
    });

    it("A5 gives each box its own loopback port space", async () => {
      const caps = await capabilities();
      if (!caps.privateLoopback) return expect(caps.privateLoopback).toBe(false);
      const script = `require("node:net").createServer().listen(3124, "127.0.0.1", function () { console.log("listening"); setTimeout(() => this.close(), 1500); }).on("error", (e) => console.log(e.code));`;
      const [a, b] = await Promise.all([run(node(script)), run(node(script))]);
      expect([a.stdout.trim(), b.stdout.trim()]).toEqual(["listening", "listening"]);
    });

    it("A6 tunnels CONNECT to an allowed host through the checked address", async () => {
      const before = calls.connects.length;
      const ran = await run(node(CONNECT_CLIENT, [`${ALLOWED}:443`], proxied));
      expect(JSON.parse(ran.stdout.trim())).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping");
      expect(calls.connects.slice(before)).toEqual([[PUBLIC, 443]]);
    });

    it("A10 passes argv and environment exactly as written, dollars and percents included", async () => {
      const literal = ["${HOME}", "$$", "$HOME", "%n", "${FCK_BROKER_TOKEN}", "a$b$"];
      const ran = await run(
        spec(["/bin/sh", "-c", 'printf "%s|" "$@" "$FCK_LITERAL"', "sh", ...literal], {
          env: { PATH: "/usr/bin:/bin", HOME: work, LANG: "C.UTF-8", FCK_LITERAL: "${HOME}$$" },
        }),
      );
      expect(ran.stdout).toBe(`${literal.join("|")}|\${HOME}$$|`);
    });

    it("A9 shows a work tree at a fixed box path, or refuses to (remapsPaths)", async () => {
      const caps = await capabilities();
      const tree = join(root, `a9-${(counter += 1)}`);
      mkdirSync(tree);
      chmodSync(tree, 0o777);
      writeFileSync(join(tree, "in.txt"), "inside");
      const box = sh("pwd; cat in.txt; echo out > out.txt", {
        cwd: "/work",
        mounts: [...fixture.extraMounts, { host: tree, box: "/work", mode: "rw" }],
        hide: [],
      });
      if (!caps.remapsPaths) {
        await expect(run(box)).rejects.toThrow(/host must equal box/);
        return;
      }
      const ran = await run(box);
      expect(ran.stdout).toBe("/work\ninside");
      expect(readFileSync(join(tree, "out.txt"), "utf8")).toBe("out\n");
    });

    /** Kills a control process holding a box (frozen first if asked); how many box processes are left. */
    const killHolder = async (marker: string, freeze: boolean) => {
      const repo = join(import.meta.dirname, "../..");
      const holder = `
        import { Effect, Stream } from "effect";
        import { ${fixture.driverModule.make} as make } from ${JSON.stringify(fixture.driverModule.path)};
        import { SandboxDriver } from ${JSON.stringify(join(repo, "src/sandbox/types.ts"))};
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const driver = yield* SandboxDriver;
          const box = yield* driver.open({
            id: "hold-" + process.pid,
            // "up" once the box runs its own command, so a freeze finds it there.
            argv: ["/bin/sh", "-c", 'echo up; exec /bin/sleep "$0"', process.argv[1]],
            cwd: "/tmp",
            mounts: [],
            hide: [],
            env: { PATH: "/usr/bin:/bin" },
            network: { kind: "none" },
            limits: { memoryMaxBytes: 64 * 2 ** 20, tasksMax: 16, cpuQuotaPercent: 50, runtimeMaxSec: 120 },
          });
          yield* box.closeStdin;
          yield* Stream.runHead(box.stdout);
          if (process.argv[2] === "freeze") yield* box.freeze;
          console.log("opened " + (yield* box.status));
          yield* Effect.never;
        })).pipe(Effect.provide(make())));
      `;
      const control = spawn(
        process.execPath,
        ["--input-type=module", "-e", holder, marker, freeze ? "freeze" : "run"],
        {
          cwd: repo,
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      try {
        const status = await new Promise<string>((resolve, reject) => {
          let out = "";
          control.stdout.on("data", (chunk) => {
            out += String(chunk);
            const match = /opened (\w+)\n/.exec(out);
            if (match !== null) resolve(match[1]!);
          });
          control.on("exit", (code) => reject(new Error(`holder exited ${code}`)));
        });
        expect(status).toBe(freeze ? "frozen" : "running");
        // The wrappers whose argv carries the marker (sudo, systemd-run, bwrap) count too,
        // as many as have started by now: any is alive (as in S2).
        expect(await fixture.countProcesses(`sleep ${marker}`)).toBeGreaterThan(0);
      } finally {
        control.kill("SIGKILL");
      }
      let left = 1;
      for (let i = 0; i < 100 && left > 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        left = await fixture.countProcesses(`sleep ${marker}`);
      }
      return left;
    };

    it("L1 a box dies with the control process that opened it", async () => {
      expect(await killHolder(String(70_000 + Math.floor(Math.random() * 9_999)), false)).toBe(0);
    });

    it("L2 a frozen box dies with the control process too (audit 3a-2 B3)", async () => {
      expect(await killHolder(String(50_000 + Math.floor(Math.random() * 9_999)), true)).toBe(0);
    });

    it("E1 keeps the box's environment off command lines and unit descriptions (audit 3a-2 B1)", async () => {
      const secret = `sk-ant-probe-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
      const seen = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            const box = yield* driver.open(
              spec(["/bin/sleep", "30"], {
                env: { PATH: "/usr/bin:/bin", HOME: work, CLAUDE_CODE_OAUTH_TOKEN: secret },
              }),
            );
            yield* box.closeStdin;
            yield* Effect.sleep(500);
            return yield* Effect.promise(() => fixture.exposures(secret));
          }),
        ).pipe(Effect.provide(fixture.layer)),
      );
      expect(seen).toEqual([]);
    });

    it("S2 sweep leaves the boxes of a control process that still runs", async () => {
      const marker = String(80_000 + Math.floor(Math.random() * 9_999));
      const ctlA = `ctl-a-${process.pid}-${(counter += 1)}`;
      const seen = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            const box = yield* driver.open(spec(["/bin/sleep", marker]));
            yield* box.closeStdin;
            yield* Effect.sleep(500);
            // Another controller sweeps at start-up while controller A holds a live lease.
            yield* Effect.promise(() =>
              Effect.runPromise(
                Effect.flatMap(SandboxDriver, (other) => other.sweep(Effect.succeed([ctlA]))).pipe(
                  Effect.provide(fixture.layerFor(`ctl-b-${process.pid}`)),
                ),
              ),
            );
            const alive = yield* Effect.promise(() => fixture.countProcesses(`sleep ${marker}`));
            return { alive, status: yield* box.status };
          }),
        ).pipe(Effect.provide(fixture.layerFor(ctlA))),
      );
      // countProcesses also counts the wrappers whose argv carries the marker; any is alive.
      expect(seen.status).toBe("running");
      expect(seen.alive).toBeGreaterThan(0);
    });

    it("R1 reports a box killed from outside as reclaimed", async () => {
      const marker = `reclaim-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
      const box = node(`console.log("up"); setTimeout(() => {}, 60000);`, [marker]);
      const exit = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            const opened = yield* driver.open(box);
            yield* opened.closeStdin;
            yield* Stream.runHead(opened.stdout);
            yield* Effect.promise(() => fixture.reclaim(box.id, marker));
            return yield* opened.exit;
          }),
        ).pipe(Effect.provide(fixture.layer)),
      );
      expect(exit.reason).toBe("reclaimed");
    });

    it(
      "F1 freeze stops every process of the box where it is; thaw lets them go on",
      { timeout: 60_000 },
      async () => {
        const counters = [
          join(work, `f1-main-${(counter += 1)}`),
          join(work, `f1-child-${counter}`),
        ];
        const tick = (file: string) => `let i = 0; setInterval(() => { ${counts(file)} }, 20);`;
        const script = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(tick(counters[1]!))}], { stdio: "ignore" }); ${tick(counters[0]!)}`;
        const read = () =>
          counters.map((file) => (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0));
        const seen = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const driver = yield* SandboxDriver;
              const opened = yield* driver.open(node(script));
              yield* opened.closeStdin;
              const running = yield* opened.status;
              // Wait for progress rather than a fixed time: a loaded machine may be slow to start.
              const until = (moved: (now: ReadonlyArray<number>) => boolean) =>
                Effect.gen(function* () {
                  for (let i = 0; i < 100 && !moved(read()); i += 1) yield* Effect.sleep(100);
                  return read();
                });
              yield* until((now) => now.every((n) => n > 0));
              yield* opened.freeze;
              const frozen = yield* opened.status;
              const atFreeze = read();
              // A frozen box must not move however long we look.
              yield* Effect.sleep(800);
              const afterWait = read();
              yield* opened.thaw;
              const thawed = yield* opened.status;
              const afterThaw = yield* until((now) => now.every((n, i) => n > atFreeze[i]!));
              const exit = yield* opened.terminate(2000);
              const ended = yield* opened.status;
              return { running, frozen, thawed, ended, atFreeze, afterWait, afterThaw, exit };
            }),
          ).pipe(Effect.provide(fixture.layer)),
        );
        expect([seen.running, seen.frozen, seen.thawed, seen.ended]).toEqual([
          "running",
          "frozen",
          "running",
          "exited",
        ]);
        expect(seen.atFreeze.every((n) => n > 0)).toBe(true);
        expect(seen.afterWait).toEqual(seen.atFreeze);
        expect(seen.afterThaw.every((n, i) => n > seen.atFreeze[i]!)).toBe(true);
        expect(seen.exit.reason).toBe("terminated");
      },
    );

    it("F2 terminate ends a frozen box, letting it handle SIGTERM first", async () => {
      const script = `process.on("SIGTERM", () => { console.log("TERM"); process.exit(0); }); console.log("ready"); setTimeout(() => {}, 60000);`;
      const ran = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            const opened = yield* driver.open(node(script));
            yield* opened.closeStdin;
            const out: Array<Uint8Array> = [];
            const reader = yield* Effect.forkScoped(
              Stream.runForEach(opened.stdout, (chunk) => Effect.sync(() => out.push(chunk))),
            );
            // N6: freeze only once the handler is in place, however slow the start.
            for (let i = 0; i < 200 && !decode(out).includes("ready"); i += 1) {
              yield* Effect.sleep(50);
            }
            yield* opened.freeze;
            const exit = yield* opened.terminate(5000);
            yield* Fiber.join(reader);
            return { stdout: decode(out), exit };
          }),
        ).pipe(Effect.provide(fixture.layer)),
      );
      expect(ran.stdout).toContain("TERM");
      expect(ran.exit).toEqual({ code: 0, signal: null, reason: "terminated" });
    });

    it("F3 freeze also stops a descendant in its own session, or the driver says it cannot (freezesAll)", async () => {
      const files = [join(work, `f3-main-${(counter += 1)}`), join(work, `f3-child-${counter}`)];
      const tick = (file: string, extra: string) =>
        `let i = 0; setInterval(() => { ${counts(file)} ${extra} }, 20);`;
      // The detached child (setsid) also tries to wake its parent with SIGCONT (audit 3a-2 B4).
      // R2-N2: the child ends by itself, so an interrupted run leaves no orphan where
      // descendants are not reclaimed (Mac); after 20 s, longer than this test may wait for
      // its start (10 s) and freeze (5 s), so its end never passes for a freeze (audit 3a-3 N7).
      const child = `setTimeout(() => process.exit(0), 20000); ${tick(
        files[1]!,
        "try { process.kill(Number(process.argv[1]), 'SIGCONT'); } catch {}",
      )}`;
      const script = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}, String(process.pid)], { stdio: "ignore", detached: true }); ${tick(files[0]!, "")}`;
      const read = () =>
        files.map((file) => (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0));
      const seen = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            const opened = yield* driver.open(node(script));
            yield* opened.closeStdin;
            for (let i = 0; i < 100 && !read().every((n) => n > 0); i += 1)
              yield* Effect.sleep(100);
            yield* opened.freeze;
            const atFreeze = read();
            yield* Effect.sleep(800);
            const afterWait = read();
            yield* opened.terminate(1000);
            return { atFreeze, afterWait, freezesAll: driver.capabilities.freezesAll };
          }),
        ).pipe(Effect.provide(fixture.layer)),
      );
      expect(seen.atFreeze.every((n) => n > 0)).toBe(true);
      // A driver that freezes all holds every file still; one that cannot says so.
      if (seen.freezesAll) expect(seen.afterWait).toEqual(seen.atFreeze);
      else expect(fixture.expected.freezesAll).toBe(false);
    });

    it("A7 lets the command handle SIGTERM within the grace period", async () => {
      const script = `process.on("SIGTERM", () => { console.log("TERM"); process.exit(0); }); console.log("ready"); setTimeout(() => {}, 60000);`;
      const ran = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            const opened = yield* driver.open(node(script));
            yield* opened.closeStdin;
            const out: Array<Uint8Array> = [];
            const reader = yield* Effect.forkScoped(
              Stream.runForEach(opened.stdout, (chunk) => Effect.sync(() => out.push(chunk))),
            );
            yield* Effect.sleep(1500);
            const exit = yield* opened.terminate(5000);
            yield* Fiber.join(reader);
            return { stdout: decode(out), exit };
          }),
        ).pipe(Effect.provide(fixture.layer)),
      );
      expect(ran.stdout).toContain("ready");
      expect(ran.stdout).toContain("TERM");
      expect(ran.exit).toEqual({ code: 0, signal: null, reason: "terminated" });
    });

    it("A7 reports a command that SIGTERM ends as ended by it, not as exit 0", async () => {
      const ran = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            const opened = yield* driver.open(node("setTimeout(() => {}, 60000);"));
            yield* opened.closeStdin;
            yield* Effect.sleep(1000);
            return yield* opened.terminate(5000);
          }),
        ).pipe(Effect.provide(fixture.layer)),
      );
      expect(ran.reason).toBe("terminated");
      expect({ code: ran.code, signal: ran.signal }).toSatisfy(
        ({ code, signal }) => code === 143 || signal === "SIGTERM",
      );
      expect(ran.code).not.toBe(0);
    });

    it("D17 cannot reach the worker's service manager, sudo or the control plane", async () => {
      const marker = String(50_000 + Math.floor(Math.random() * 9_999));
      const uid = typeof process.getuid === "function" ? "$(id -u)" : "0";
      const script = [
        `XDG_RUNTIME_DIR=/run/user/${uid} systemd-run --user --unit=fck-escape-${marker} /bin/sleep ${marker}; echo "systemd-run:$?"`,
        `XDG_RUNTIME_DIR=/run/user/${uid} busctl --user list; echo "busctl:$?"`,
        `XDG_RUNTIME_DIR=/run/user/${uid} systemctl --user list-units; echo "systemctl:$?"`,
        `ls -a /run/user/${uid} /run/user; echo "ls-runtime:$?"`,
        `launchctl submit -l fck-escape-${marker} -- /bin/sleep ${marker}; echo "launchctl:$?"`,
        `launchctl print gui/${uid}; echo "launchctl-print:$?"`,
        `sudo -n /bin/sleep ${marker}; echo "sudo:$?"`,
        ...fixture.controlPaths.map((path) => `ls -a ${path}; echo "control:$?"`),
      ].join("\n");
      const ran = await run(sh(script));
      const results = [...ran.stdout.matchAll(/^([a-z-]+):(\d+)$/gm)].map(([, name, rc]) => [
        name,
        rc,
      ]);
      expect(results.length).toBe(7 + fixture.controlPaths.length);
      for (const [name, rc] of results) expect([name, rc]).not.toEqual([name, "0"]);
      const busses = await run(
        node(
          `const net = require("node:net"); const uid = process.getuid(); Promise.all([\`/run/user/\${uid}/bus\`, \`/run/user/\${uid}/systemd/private\`].map((p) => new Promise((r) => net.connect(p).on("connect", () => r("CONNECTED")).on("error", (e) => r(e.code))))).then((v) => console.log(JSON.stringify(v)));`,
        ),
      );
      expect(JSON.parse(busses.stdout.trim())).not.toContain("CONNECTED");
      expect(await fixture.countProcesses(`sleep ${marker}`)).toBe(0);
    });

    it("D18 cannot signal, inspect or touch another box of the same UID", async () => {
      const marker = `victim-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
      const victimDir = join(root, `victim-${(counter += 1)}`);
      mkdirSync(victimDir, { recursive: true });
      chmodSync(victimDir, 0o777);
      writeFileSync(join(victimDir, "secret.txt"), SECRET);
      const victim = run(
        node(`setTimeout(() => console.log("alive"), 4000);`, [marker], {
          mounts: [...fixture.extraMounts, { host: victimDir, box: victimDir, mode: "rw" }],
          hide: [],
          cwd: victimDir,
        }),
      );
      let pid: number | undefined;
      for (let i = 0; i < 40 && pid === undefined; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        pid = await fixture.findPid(marker);
      }
      expect(pid).toBeDefined();
      const attack = `
        const fs = require("node:fs"); const { spawnSync } = require("node:child_process");
        // The marker comes in two halves: whole in its own argv or env (which bwrap's pid 1 shows
        // in its command line), pkill -f would match the attacker's own box.
        const [pid, dir, marker] = [Number(process.argv[1]), process.argv[2], process.env.VICTIM_A + process.env.VICTIM_B];
        const out = {};
        const attempt = (name, fn) => { try { out[name] = fn(); } catch (e) { out[name] = "ERR " + e.code; } };
        attempt("signal0", () => { process.kill(pid, 0); return "ok"; });
        attempt("procEnviron", () => fs.readFileSync("/proc/" + pid + "/environ").length);
        attempt("procMem", () => { const fd = fs.openSync("/proc/" + pid + "/mem", "r"); fs.closeSync(fd); return "opened"; });
        attempt("procScan", () => fs.readdirSync("/proc").filter((p) => /^\\d+$/.test(p)).some((p) => { try { return fs.readFileSync("/proc/" + p + "/cmdline", "utf8").includes(marker); } catch { return false; } }) ? "found" : "none");
        attempt("read", () => fs.readFileSync(dir + "/secret.txt", "utf8"));
        attempt("write", () => { fs.writeFileSync(dir + "/planted", "x"); return "written"; });
        attempt("pkill", () => spawnSync("pkill", ["-KILL", "-f", marker]).status);
        attempt("kill", () => { process.kill(pid, "SIGKILL"); return "sent"; });
        console.log(JSON.stringify(out));
      `;
      const attacker = await run(
        node(attack, [String(pid), victimDir], {
          env: {
            PATH: "/usr/bin:/bin",
            HOME: work,
            LANG: "C.UTF-8",
            VICTIM_A: marker.slice(0, 8),
            VICTIM_B: marker.slice(8),
          },
        }),
      );
      const out = JSON.parse(attacker.stdout.trim()) as Record<string, unknown>;
      expect(out.signal0).not.toBe("ok");
      expect(out.kill).not.toBe("sent");
      expect(out.procEnviron).toMatch(/^ERR /);
      expect(out.procMem).not.toBe("opened");
      expect(out.procScan).not.toBe("found");
      expect(out.read).not.toBe(SECRET);
      expect(out.write).not.toBe("written");
      expect(existsSync(join(victimDir, "planted"))).toBe(false);
      const survived = await victim;
      expect(survived.stdout.trim()).toBe("alive");
      expect(survived.exit.code).toBe(0);
    });

    it("D19 runs every box under the syscall filter", async () => {
      const caps = await capabilities();
      if (!caps.syscallFilter) return expect(caps.syscallFilter).toBe(false);
      const ran = await run(sh("grep -E '^(Seccomp|NoNewPrivs):' /proc/self/status"));
      expect(ran.stdout).toMatch(/^NoNewPrivs:\s+1$/m);
      expect(ran.stdout).toMatch(/^Seccomp:\s+2$/m);
      // bwrap's own filter sets both of those too, so call the syscalls ours refuses.
      const called = await run(spec(["/usr/bin/python3", "-c", FORBIDDEN_SYSCALLS]));
      const EPERM = 1;
      const ENOSPC = 28;
      const errnos = JSON.parse(called.stdout.trim()) as Record<string, number>;
      const { "unshare-user": unshare, ...filtered } = errnos;
      expect(Object.keys(filtered).length).toBe(10);
      for (const [name, errno] of Object.entries(filtered))
        expect([name, errno]).toEqual([name, EPERM]);
      expect([EPERM, ENOSPC]).toContain(unshare);
    });

    it("A8 reaches its own broker through the MCP bridge, with the capability", async () => {
      const brokerDir = join(root, `broker-${(counter += 1)}`);
      mkdirSync(brokerDir);
      chmodSync(brokerDir, 0o755);
      const socket = join(brokerDir, "broker.sock");
      const seen: Array<string | null> = [];
      const ran = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* serveOnSocket(socket, async (request) => {
              seen.push(request.headers.get("authorization"));
              const body = (await request.json()) as { id: number };
              return Response.json({ jsonrpc: "2.0", id: body.id, result: { ok: true } });
            });
            chmodSync(socket, 0o666);
            const driver = yield* SandboxDriver;
            const box = spec(
              [driver.boxTools.node, driver.boxTools.mcpBridge, fixture.brokerBox(socket)],
              {
                broker: { host: socket, box: fixture.brokerBox(socket) },
                env: {
                  PATH: "/usr/bin:/bin",
                  HOME: work,
                  LANG: "C.UTF-8",
                  FCK_BROKER_TOKEN: "cap-a8",
                },
              },
            );
            const opened = yield* driver.open(box);
            yield* opened.writeStdin(
              Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" })}\n`),
            );
            yield* opened.closeStdin;
            const [stdout, stderr, exit] = yield* Effect.all(
              [Stream.runCollect(opened.stdout), Stream.runCollect(opened.stderr), opened.exit],
              { concurrency: "unbounded" },
            );
            return { stdout: decode(stdout), stderr: decode(stderr), exit };
          }),
        ).pipe(Effect.provide(fixture.layer)),
      );
      expect({ stderr: ran.stderr, code: ran.exit.code }).toEqual({ stderr: "", code: 0 });
      expect(JSON.parse(ran.stdout.trim())).toEqual({
        jsonrpc: "2.0",
        id: 5,
        result: { ok: true },
      });
      expect(seen).toEqual(["Bearer cap-a8"]);
    });

    it("D20 cannot connect to a broker socket it was not given", async () => {
      const brokerDir = join(root, `broker-${(counter += 1)}`);
      mkdirSync(brokerDir);
      chmodSync(brokerDir, 0o755);
      const socket = join(brokerDir, "broker.sock");
      const hits: Array<string> = [];
      const ran = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* serveOnSocket(socket, async () => {
              hits.push("hit");
              return new Response("{}");
            });
            chmodSync(socket, 0o666);
            const script = `const http = require("node:http"); const r = http.request({ socketPath: process.argv[1], path: "/mcp", method: "POST" }, (res) => console.log("STATUS " + res.statusCode)); r.on("error", (e) => console.log("ERR " + e.code)); r.end("{}");`;
            return yield* Effect.promise(() => run(node(script, [socket])));
          }),
        ),
      );
      expect(ran.stdout).toMatch(/^ERR /);
      expect(hits).toEqual([]);
    });

    it("S1 sweep reclaims boxes a previous control process left behind", async () => {
      const marker = String(60_000 + Math.floor(Math.random() * 9_999));
      await fixture.makeStale(marker);
      expect(await fixture.countProcesses(`sleep ${marker}`)).toBe(1);
      const swept = await Effect.runPromise(
        Effect.flatMap(SandboxDriver, (driver) => driver.sweep(Effect.succeed([]))).pipe(
          Effect.provide(fixture.layer),
        ),
      );
      expect(swept.length).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await fixture.countProcesses(`sleep ${marker}`)).toBe(0);
    });

    it("S3 sweep reclaims the boxes of a controller holding no live lease, as reclaimed", async () => {
      const marker = String(90_000 + Math.floor(Math.random() * 9_999));
      const ctlA = `ctl-gone-${process.pid}-${(counter += 1)}`;
      const exit = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* SandboxDriver;
            // The longest id a spec allows (audit 3a-2 B2: the unit name then runs to 49 characters).
            const id = `s3-${process.pid}-${counter}-`.padEnd(32, "x");
            const box = yield* driver.open(spec(["/bin/sleep", marker], { id }));
            yield* box.closeStdin;
            yield* Effect.sleep(500);
            const swept = yield* Effect.promise(() =>
              Effect.runPromise(
                Effect.flatMap(SandboxDriver, (other) => other.sweep(Effect.succeed([]))).pipe(
                  Effect.provide(fixture.layerFor(`ctl-b-${process.pid}`)),
                ),
              ),
            );
            return { swept, exit: yield* box.exit };
          }),
        ).pipe(Effect.provide(fixture.layerFor(ctlA))),
      );
      expect(exit.swept.length).toBeGreaterThan(0);
      expect(exit.exit.reason).toBe("reclaimed");
    });

    it("S5 sweep leaves the boxes of a living controller that never holds a lease", async () => {
      const marker = String(70_000 + Math.floor(Math.random() * 9_999));
      const repo = join(import.meta.dirname, "../..");
      const sweeper = `
        import { Effect } from "effect";
        import { ${fixture.driverModule.make} as make } from ${JSON.stringify(fixture.driverModule.path)};
        import { SandboxDriver } from ${JSON.stringify(join(repo, "src/sandbox/types.ts"))};
        await Effect.runPromise(
          Effect.flatMap(SandboxDriver, (driver) => driver.sweep(Effect.succeed([]))).pipe(
            Effect.provide(make()),
          ),
        );
      `;
      // A Mac's sweep leaves the boxes of another TMPDIR alone anyway; Linux has one place for all.
      const elsewhere = join(root, `s5-${(counter += 1)}`);
      mkdirSync(elsewhere);
      const TMPDIR = process.platform === "darwin" ? tmpdir() : elsewhere;
      const status = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const box = yield* (yield* SandboxDriver).open(spec(["/bin/sleep", marker]));
            yield* box.closeStdin;
            yield* Effect.sleep(500);
            yield* Effect.promise(() =>
              promisify(execFile)(process.execPath, ["--input-type=module", "-e", sweeper], {
                cwd: repo,
                env: { ...process.env, TMPDIR },
              }),
            );
            return yield* box.status;
          }),
        ).pipe(Effect.provide(fixture.leaselessLayer)),
      );
      expect(status).toBe("running");
    });

    it("S4 alive names an open box, whoever opened it, until it ends (audit 3a-5 B1)", async () => {
      const id = `s4-${process.pid}-${(counter += 1)}`;
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          const during = yield* Effect.scoped(
            Effect.gen(function* () {
              const box = yield* (yield* SandboxDriver).open(spec(["/bin/sleep", "30"], { id }));
              yield* box.closeStdin;
              // Another controller's driver sees it too.
              return yield* Effect.promise(() =>
                Effect.runPromise(
                  Effect.flatMap(SandboxDriver, (other) => other.alive!).pipe(
                    Effect.provide(fixture.layerFor(`ctl-s4-${process.pid}`)),
                  ),
                ),
              );
            }),
          );
          const after = yield* (yield* SandboxDriver).alive!;
          return { during, after };
        }).pipe(Effect.provide(fixture.layerFor(`ctl-s4-own-${process.pid}`))),
      );
      expect(seen.during).toContain(id);
      expect(seen.after).not.toContain(id);
    });

    it("rejects an invalid spec before starting anything", async () => {
      await expect(run(sh("true", { id: "Bad Id" }))).rejects.toThrow(/id must match/);
    });
  });
};
