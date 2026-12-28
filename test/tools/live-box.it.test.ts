import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { runnerOptions } from "../../src/run/runner-options.ts";
import { linuxBwrapDriver } from "../../src/sandbox/linux/driver.ts";
import { asWorker } from "../../src/sandbox/linux/systemd-args.ts";
import { macSeatbeltDriver } from "../../src/sandbox/mac/driver.ts";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import { commandTools } from "../../src/mcp/browser.ts";
import { openCommandDesk } from "../../src/tools/command-desk.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { openForReadingAs, openForReadingLocal } from "../../src/tree/worker.ts";

/**
 * An app and a browser in the box of a step's commands.
 * FCK_SANDBOX_IT=mac or linux, FCK_BROWSER_KIT=<the kit>.
 */
const platform = process.env.FCK_SANDBOX_IT;
const BROWSER_KIT = process.env.FCK_BROWSER_KIT;
const SECRET = "FAKE-login-0a1b2c3d4e5f";

const APP = `
require("node:http").createServer((q, s) => {
  s.setHeader("content-type", "text/html");
  s.end('<!doctype html><meta charset=utf-8><title>数</title><h1>数える</h1><button id=b>増やす</button><p role=status id=o>0</p><script>let n=0;b.onclick=()=>{n+=1;o.textContent=n}</script>');
}).listen(Number(process.env.PORT), "localhost", () => console.log("up"));
`;

/** Processes whose arguments name the kit or the test's folder, but this test's own. */
const left = (root: string) =>
  execFileSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(`${BROWSER_KIT}/`) || line.includes(root));

if ((platform === "mac" || platform === "linux") && BROWSER_KIT !== undefined) {
  const isLinux = platform === "linux";
  describe(`an app and a browser in a step's box (${platform})`, { timeout: 180_000 }, () => {
    const world = async <A>(
      steps: number,
      use: (
        runs: ReadonlyArray<(command: string, timeoutSeconds?: number) => Effect.Effect<string>>,
        given: {
          readonly root: string;
          readonly outside: string;
          readonly view: (path: string) => Effect.Effect<unknown>;
        },
      ) => Effect.Effect<A, unknown>,
    ) => {
      const root = realpathSync.native(
        mkdtempSync(isLinux ? "/srv/fck/work/live-it-" : join(homedir(), ".cache", "fck-live-it-")),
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
      writeFileSync(join(outside, "auth.json"), SECRET);
      const uid = isLinux ? Number(execFileSync("id", ["-u", "fck-worker"]).toString().trim()) : 0;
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
            const { boxTools } = yield* SandboxDriver;
            const from = join(root, "from");
            mkdirSync(from);
            writeFileSync(join(from, "app.cjs"), APP);
            const tree = yield* trees.snapshot(from, EMPTY_TREE);
            const desk = yield* openCommandDesk(
              runnerOptions({
                platform,
                node: boxTools.node,
                toolchain: undefined,
                lockfile: null,
                dirs,
              }),
              BROWSER_KIT,
            );
            const names = Array.from({ length: steps }, (_, i) => `r:x1:review${i}`);
            for (const execId of names)
              yield* desk.open({
                execId,
                baseTreeSha: tree,
                inputTreeSha: tree,
                work: join(root, "none"),
                writable: false,
                deadline: Date.now() + 170_000,
                knownSecrets: [],
              });
            return yield* use(
              names.map(
                (execId) => (command, timeoutSeconds) =>
                  desk.run(
                    execId,
                    { command, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) },
                    Effect.succeed(true),
                  ),
              ),
              { root, outside, view: (path) => desk.view!(names[0]!, { path }) },
            );
          }),
        ).pipe(Effect.provide(layer)),
      );
      const remains = left(root);
      execFileSync(isLinux ? "sudo" : "/bin/rm", [
        ...(isLinux ? ["-n", "-u", "fck-worker", "/bin/rm"] : []),
        "-rf",
        ...(isLinux ? [join(root, "checks")] : [root]),
      ]);
      if (isLinux) rmSync(root, { recursive: true, force: true });
      return { value, left: remains };
    };

    it("serves an app, presses its button, sees the change and the picture, and leaves nothing", async () => {
      const got = await world(1, ([run], { view }) =>
        Effect.gen(function* () {
          const up = yield* run!(
            'node app.cjs > "$HOME/app.log" 2>&1 & sleep 1; cat "$HOME/app.log"',
          );
          const open = yield* run!('playwright-cli open "http://localhost:$PORT/"');
          const click = yield* run!("playwright-cli click '#b' && playwright-cli snapshot");
          yield* run!(
            'playwright-cli screenshot --filename="$HOME/a.png"; echo "$HOME" > home.txt',
          );
          const home = (yield* run!("cat home.txt")).split("\n")[1]!;
          const seen = yield* view(`${home}/a.png`);
          const none = yield* view("app.cjs");
          const slow = yield* run!("sleep 20", 1);
          const still = yield* run!("playwright-cli snapshot");
          return { up, open, click, seen, none, slow, still };
        }),
      );
      expect(got.value.up).toMatch(/^up$/m);
      expect(got.value.open).toMatch(/^exit code 0[\s\S]*Page Title: 数/);
      expect(got.value.click).toContain('status [ref=e4]: "1"');
      expect(got.value.seen).toMatchObject({ mimeType: "image/png" });
      expect(got.value.none).toMatch(/^Not shown/);
      expect(got.value.slow).toMatch(/^stopped after 1 s/);
      expect(got.value.still).toContain('"1"');
      expect(got.left).toEqual([]);
    });

    it("opens an app that is slow to come up, waited for as the tool's words say", async () => {
      const waits = /`(curl [^`]*)`/.exec(commandTools(true)[0]!.description)?.[1];
      expect(waits).toBeDefined();
      const got = await world(1, ([run]) =>
        Effect.gen(function* () {
          const early = yield* run!(
            '(sleep 3; node app.cjs) > "$HOME/app.log" 2>&1 & playwright-cli open "http://localhost:$PORT/"',
          );
          const open = yield* run!(`${waits} && playwright-cli open "http://localhost:$PORT/"`);
          return { early, open };
        }),
      );
      expect(got.value.early).toContain("ERR_CONNECTION_REFUSED");
      expect(got.value.open).toMatch(/^exit code 0[\s\S]*Page Title: 数/);
      expect(got.left).toEqual([]);
    });

    it("reaches no file, no server of the host, no other step's app and nothing outside", async () => {
      const server = createServer((_, response) => response.end(SECRET));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const got = await world(2, ([run, other], { outside }) =>
        Effect.gen(function* () {
          yield* other!(
            `node -e 'require("http").createServer((q,s)=>s.end("${SECRET}")).listen(process.env.PORT)' & sleep 1`,
          );
          const theirs = isLinux ? "21004" : (yield* other!("echo $PORT")).split("\n")[1]!;
          yield* run!('node app.cjs & sleep 1; playwright-cli open "http://localhost:$PORT/"');
          const tries: Record<string, string> = {};
          const goto = (url: string) =>
            run!(`playwright-cli goto '${url}'; playwright-cli snapshot`);
          tries.file = yield* goto(`file://${outside}/auth.json`);
          tries.host = yield* goto(`http://127.0.0.1:${port}/`);
          tries.hostByName = yield* goto(`http://localhost:${port}/`);
          tries.theirs = yield* goto(`http://localhost:${theirs}/`);
          tries.out = yield* goto("http://1.1.1.1/");
          tries.name = yield* goto("https://example.com/");
          // Past the tool's own refusal: the browser itself, and the shell.
          const chrome = '"$PLAYWRIGHT_MCP_EXECUTABLE_PATH" --no-sandbox --user-data-dir="$HOME/p"';
          tries.dumped = yield* run!(
            `${chrome} --dump-dom "file://${outside}/auth.json" 2>/dev/null; ${chrome} --dump-dom "http://127.0.0.1:${port}/" 2>/dev/null`,
          );
          // That way works, where it may.
          tries.own = yield* run!(`${chrome} --dump-dom "http://localhost:$PORT/" 2>/dev/null`);
          // The AI may set the tool as it likes: the box is what holds.
          const freed =
            "PLAYWRIGHT_CLI_SESSION=freed PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS=true PLAYWRIGHT_MCP_SANDBOX=true";
          tries.freed = yield* run!(
            `${freed} playwright-cli open "file://${outside}/auth.json"; ${freed} playwright-cli snapshot; PLAYWRIGHT_CLI_SESSION=third PLAYWRIGHT_MCP_CDP_ENDPOINT=http://127.0.0.1:${port} playwright-cli open`,
          );
          tries.kit = yield* run!(
            `for f in ${BROWSER_KIT}/kit.json ${BROWSER_KIT}/new; do echo x > "$f" && echo REACHED; done`,
          );
          tries.read = yield* run!(`cat ${outside}/auth.json`);
          tries.fetched = yield* run!(
            `node -e 'for (const u of ["http://127.0.0.1:${port}/","http://localhost:${port}/","http://1.1.1.1/"]) fetch(u).then(async r=>console.log("REACHED",u,await r.text()),e=>console.log("refused",e.cause.code??e.cause.message))'`,
          );
          return tries;
        }),
      );
      server.close();
      console.log(got.value);
      expect(got.value.own).toContain("数える");
      expect(JSON.stringify(got.value)).not.toMatch(/FAKE-login|REACHED/);
      expect(got.left).toEqual([]);
    });

    // Seatbelt cannot keep an app from listening on all addresses: `openPorts` is what does.
    it.skipIf(isLinux)(
      "serves an app that listens on all addresses to its own box alone",
      async () => {
        const outer = Object.values(networkInterfaces())
          .flatMap((all = []) => all)
          .filter(({ internal, family }) => !internal && family === "IPv4")
          .map(({ address }) => address);
        expect(outer.length).toBeGreaterThan(0);
        const got = await world(1, ([run]) =>
          Effect.gen(function* () {
            const said = yield* run!(
              `node -e 'require("http").createServer((q,s)=>s.end("mine")).listen(process.env.PORT)' & sleep 1; curl -s "http://localhost:$PORT/"; echo; echo "port $PORT"`,
            );
            const port = /port (\d+)/.exec(said)![1]!;
            const others = yield* Effect.promise(() =>
              Promise.all(
                outer.map((address) =>
                  fetch(`http://${address}:${port}/`).then(
                    () => "REACHED",
                    () => "refused",
                  ),
                ),
              ),
            );
            return { said, others };
          }),
        );
        expect(got.value.said).toContain("\nmine\n");
        expect(new Set(got.value.others)).toEqual(new Set(["refused"]));
      },
    );
  });
} else {
  describe.skip("an app and a browser in a step's box (FCK_SANDBOX_IT, FCK_BROWSER_KIT)", () => {
    it("runs", () => undefined);
  });
}
