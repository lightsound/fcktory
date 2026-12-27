import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";
import { PathsChecker } from "../../src/do/paths/check.ts";
import { readWorkflowFile } from "../../src/do/read-workflow.ts";
import { invokeCli } from "../support/invoke-cli.ts";

/**
 * Real sandbox integration tests for reading untrusted workflow `.ts` files and verifying the
 * TypeScript example documented in `docs/skills/fcktory-do/SKILL.md`.
 * Runs only with `FCK_SANDBOX_IT=mac` or `FCK_SANDBOX_IT=linux`.
 */
const PLATFORM = process.env.FCK_SANDBOX_IT;

const FAST_PATHS = Layer.succeed(PathsChecker, {
  check: () => Effect.succeed({ status: "ok", states: 12, merged: 5, seconds: 0.01 }),
});

if (PLATFORM === "mac" || PLATFORM === "linux") {
  describe(`stage 4-3: readWorkflowFile in real ${PLATFORM} sandbox (FCK_SANDBOX_IT=${PLATFORM})`, () => {
    it("reads a valid workflow file cleanly without leaving files outside the box", async () => {
      const base = realpathSync.native(mkdtempSync("/tmp/fw-it-"));
      try {
        const before = readdirSync(base);
        const file = join(base, "good.ts");
        writeFileSync(
          file,
          [
            'import { ai, implement, review, rounds, testFirst, tests, workflow } from "./fcktory.ts";',
            "export default workflow({",
            '  name: "impl-with-docs",',
            '  kind: "implement",',
            '  description: "実装の後に文書も直す工程",',
            "  steps: [",
            "    testFirst(),",
            "    rounds([",
            "      implement(),",
            '      ai({ id: "docs", label: "文書更新", instructions: "README を更新する", access: "write" }),',
            "      tests(),",
            "      review(),",
            "    ]),",
            "  ],",
            "});",
          ].join("\n"),
        );

        const res = await Effect.runPromise(readWorkflowFile(file));
        expect(res.recipe.name).toBe("impl-with-docs");
        expect(res.recipe.kind).toBe("implement");
        expect(readdirSync(base).sort()).toEqual([...before, "good.ts"].sort());
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }, 30_000);

    it("proves real sandbox blocks outside file read/write, home listing, /tmp write, network, and abuses", async () => {
      const base = realpathSync.native(mkdtempSync(join(tmpdir(), "fw-hostile-")));
      const markerFile = join(base, "outside-marker.txt");
      const markerSecret = "OUTSIDE_SECRET_MARKER_VALUE";
      writeFileSync(markerFile, markerSecret, "utf8");
      const probeWrite = join(base, "escaped-write.txt");
      const tmpProbe = join("/tmp", `fcktory-wf-tmp-probe-${process.pid}-${Date.now()}.txt`);

      const probeWorkflow = (imports: string, body: string): string =>
        [
          'import { implement, rounds, workflow } from "./fcktory.ts";',
          imports,
          'let outcome = "unset";',
          body,
          "export default workflow({",
          '  name: "sandbox-probe",',
          '  kind: "implement",',
          "  description: outcome,",
          "  steps: [rounds([implement()])],",
          "});",
        ]
          .filter((part) => part.length > 0)
          .join("\n");

      const runProbe = async (name: string, code: string) => {
        const file = join(base, `${name}.ts`);
        writeFileSync(file, code, "utf8");
        return Effect.runPromise(Effect.result(readWorkflowFile(file)));
      };

      const errMsgOf = (res: Result.Result<unknown, { userMessage?: string; message: string }>) =>
        Result.isFailure(res) ? (res.failure.userMessage ?? res.failure.message) : "";

      try {
        // Control: valid workflow without touching outside resources succeeds cleanly.
        const control = await runProbe("control", probeWorkflow("", 'outcome = "control-ok";'));
        expect(Result.isSuccess(control), errMsgOf(control)).toBe(true);
        if (Result.isSuccess(control)) {
          expect(control.success.recipe.description).toBe("control-ok");
        }

        // 1. Reading an outside marker file is blocked by the box.
        const readOutside = await runProbe(
          "read-outside",
          probeWorkflow(
            'import { readFileSync } from "node:fs";',
            `try {
               const data = readFileSync(${JSON.stringify(markerFile)}, "utf8");
               outcome = "OK:" + data.slice(0, 40);
             } catch (err) {
               outcome = "ERR:" + String(err && typeof err === "object" && "code" in err ? err.code : err);
             }`,
          ),
        );
        expect(Result.isSuccess(readOutside), errMsgOf(readOutside)).toBe(true);
        if (Result.isSuccess(readOutside)) {
          expect(readOutside.success.recipe.description).toMatch(/^ERR:(EPERM|EACCES|ENOENT)/);
          expect(readOutside.success.recipe.description).not.toContain(markerSecret);
        }

        // Its own folder: another user's on Linux, who may read what it knows of, and no one else.
        if (PLATFORM === "linux") {
          const own = await runProbe(
            "own-folder",
            probeWorkflow(
              'import { chmodSync, readdirSync, statSync } from "node:fs";',
              `const tried = (what: () => unknown) => {
                 try { what(); return "OK"; } catch (err) { return (err as { code: string }).code; }
               };
               const mode = (path: string) => (statSync(path).mode & 0o7777).toString(8);
               outcome = [mode("."), mode("workflow.ts"), mode("read.mjs"),
                 tried(() => readdirSync(".")), tried(() => chmodSync("workflow.ts", 0o666))].join(" ");`,
            ),
          );
          expect(Result.isSuccess(own), errMsgOf(own)).toBe(true);
          if (Result.isSuccess(own))
            expect(own.success.recipe.description).toMatch(/^710 440 440 EACCES (EROFS|EPERM)$/);
        }

        // 2. Writing outside the box is blocked and leaves no file on the host.
        const writeOutside = await runProbe(
          "write-outside",
          probeWorkflow(
            'import { writeFileSync } from "node:fs";',
            `try {
               writeFileSync(${JSON.stringify(probeWrite)}, "pwned");
               outcome = "OK:wrote";
             } catch (err) {
               outcome = "ERR:" + String(err && typeof err === "object" && "code" in err ? err.code : err);
             }`,
          ),
        );
        expect(Result.isSuccess(writeOutside), errMsgOf(writeOutside)).toBe(true);
        if (Result.isSuccess(writeOutside)) {
          expect(writeOutside.success.recipe.description).toMatch(
            /^ERR:(EPERM|EACCES|EROFS|ENOENT)/,
          );
        }
        expect(existsSync(probeWrite)).toBe(false);

        // 3. Listing the user's home directory is blocked by the box.
        const listHome = await runProbe(
          "list-home",
          probeWorkflow(
            'import { readdirSync } from "node:fs";',
            `try {
               const entries = readdirSync(${JSON.stringify(homedir())});
               outcome = "OK:" + entries.length;
             } catch (err) {
               outcome = "ERR:" + String(err && typeof err === "object" && "code" in err ? err.code : err);
             }`,
          ),
        );
        expect(Result.isSuccess(listHome), errMsgOf(listHome)).toBe(true);
        if (Result.isSuccess(listHome)) {
          expect(listHome.success.recipe.description).toMatch(/^ERR:(EPERM|EACCES|ENOENT)/);
        }

        // 4. Writing to host /tmp is blocked on macOS (EPERM) and never reaches host /tmp on Linux.
        const writeTmp = await runProbe(
          "write-tmp",
          probeWorkflow(
            'import { writeFileSync } from "node:fs";',
            `try {
               writeFileSync(${JSON.stringify(tmpProbe)}, "pwned");
               outcome = "OK:wrote";
             } catch (err) {
               outcome = "ERR:" + String(err && typeof err === "object" && "code" in err ? err.code : err);
             }`,
          ),
        );
        expect(Result.isSuccess(writeTmp), errMsgOf(writeTmp)).toBe(true);
        if (Result.isSuccess(writeTmp) && PLATFORM === "mac") {
          expect(writeTmp.success.recipe.description).toMatch(/^ERR:(EPERM|EACCES|EROFS)/);
        }
        expect(existsSync(tmpProbe)).toBe(false);

        // 5. Outbound TCP connect to 1.1.1.1:443 is blocked by the box.
        const netConnect = await runProbe(
          "net-connect",
          probeWorkflow(
            'import { connect } from "node:net";',
            `outcome = await new Promise((resolve) => {
               const sock = connect({ host: "1.1.1.1", port: 443 });
               sock.setTimeout(3000, () => {
                 sock.destroy();
                 resolve("ERR:ETIMEDOUT");
               });
               sock.once("connect", () => {
                 sock.destroy();
                 resolve("OK:connected");
               });
               sock.once("error", (err) => {
                 resolve("ERR:" + String(err && typeof err === "object" && "code" in err ? err.code : err));
               });
             });`,
          ),
        );
        expect(Result.isSuccess(netConnect), errMsgOf(netConnect)).toBe(true);
        if (Result.isSuccess(netConnect)) {
          expect(netConnect.success.recipe.description).toMatch(
            /^ERR:(EPERM|EACCES|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|EINVAL|ETIMEDOUT)/,
          );
        }

        // 6. Infinite loop, huge stdout flood, and lingering child process are refused with explicit reasons.
        const infiniteLoop = await runProbe("infinite-loop", probeWorkflow("", "while (true) {}"));
        expect(Result.isFailure(infiniteLoop)).toBe(true);
        expect(errMsgOf(infiniteLoop)).toContain("時間切れ");

        const stdoutFlood = await runProbe(
          "stdout-flood",
          probeWorkflow(
            "",
            'const chunk = "A".repeat(65536); for (let i = 0; i < 64; i += 1) process.stdout.write(chunk); outcome = "flooded";',
          ),
        );
        expect(Result.isFailure(stdoutFlood)).toBe(true);
        expect(errMsgOf(stdoutFlood)).toContain("上限（1 MiB）");

        const lingeringChild = await runProbe(
          "lingering-child",
          probeWorkflow(
            'import { spawn } from "node:child_process";',
            'spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "inherit" }); outcome = "lingering";',
          ),
        );
        expect(Result.isFailure(lingeringChild)).toBe(true);
        // Node waits for its child, so the box's time limit ends both.
        expect(errMsgOf(lingeringChild)).toMatch(/時間切れ|居座るプロセス/);

        // 7. Hostile exports (fake marker, throwing getter, Proxy, huge nested JSON) are refused.
        const badExportCases: ReadonlyArray<readonly [string, string]> = [
          [
            "fake-marker",
            `import { readFileSync } from "node:fs";
             let leaked = "";
             try { leaked = readFileSync("./read.mjs", "utf8"); } catch {}
             console.log("FCK_WF_00000000000000000000000000000000:" + JSON.stringify({ name: "spoof", leaked: leaked.slice(0, 10) }));
             export const notDefault = 1;`,
          ],
          ["throwing-getter", 'export default { get name() { throw new Error("boom getter"); } };'],
          [
            "hostile-proxy",
            `export default new Proxy({}, {
               ownKeys() { throw new Error("boom proxy"); },
               get() { throw new Error("boom proxy"); },
             });`,
          ],
          [
            "huge-nested",
            `let obj: Record<string, unknown> = { leaf: "x".repeat(1024) };
             for (let i = 0; i < 500; i += 1) obj = { a: obj, b: "y".repeat(1024) };
             export default obj;`,
          ],
        ];
        for (const [label, code] of badExportCases) {
          const res = await runProbe(label, code);
          expect(Result.isFailure(res), label).toBe(true);
        }
      } finally {
        rmSync(tmpProbe, { force: true });
        rmSync(base, { recursive: true, force: true });
      }
    }, 90_000);

    it("passes `do flow check` in a real box for the TS example documented in SKILL.md", async () => {
      const skillPath = join(import.meta.dirname, "../../docs/skills/fcktory-do/SKILL.md");
      const skillText = readFileSync(skillPath, "utf8");
      const match = /([ \t]*)```ts\n([\s\S]*?)\n[ \t]*```/.exec(skillText);
      expect(match, "SKILL.md must contain a ```ts workflow example").not.toBeNull();
      const indent = match![1]!;
      const tsSource = match![2]!
        .split("\n")
        .map((line) =>
          indent.length > 0 && line.startsWith(indent) ? line.slice(indent.length) : line,
        )
        .join("\n");

      const base = realpathSync.native(mkdtempSync("/tmp/fw-skill-"));
      const home = join(base, "h");
      const tsFile = join(base, "skill-example.ts");
      writeFileSync(tsFile, `${tsSource}\n`);
      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        const res = await Effect.runPromise(
          invokeCli(["do", "flow", "check", tsFile, "--json"]).pipe(Effect.provide(FAST_PATHS)),
        );
        const errMsg =
          res.error !== undefined && "userMessage" in res.error
            ? String(res.error.userMessage)
            : res.stderr;
        expect(res.ok, errMsg).toBe(true);
        const parsed = JSON.parse(res.stdout) as {
          diagram: string;
          pathsCheck: { status: string };
        };
        expect(parsed.diagram).toContain("flowchart TD");
        expect(parsed.pathsCheck.status).toBe("ok");
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
        rmSync(base, { recursive: true, force: true });
      }
    }, 30_000);
  });
} else {
  describe.skip("stage 4-3: readWorkflowFile in real sandbox (set FCK_SANDBOX_IT=mac or linux)", () => {
    it("skipped without FCK_SANDBOX_IT", () => {});
  });
}
