import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { Effect, Layer, Result, Stream } from "effect";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { runnerEnv, startRun } from "../../src/engine/start.ts";
import { compileGraph, step } from "../../src/ir/dsl.ts";
import type { ArtifactRef } from "../../src/schema/types.ts";
import { readRunEvents } from "../../src/store/events.ts";
import { childExit, childStdio } from "../../src/sandbox/process.ts";
import { validateSpec } from "../../src/sandbox/spec.ts";
import {
  type BoxExit,
  type BoxSpec,
  SandboxDriver,
  SandboxError,
} from "../../src/sandbox/types.ts";
import { depsDigestOf, toolchainDigestOf } from "../../src/tools/fingerprint.ts";
import { snapshotToolRunnerLayer } from "../../src/tools/snapshot-runner.ts";
import { TreeDiff, TreeStore } from "../../src/tree/store.ts";
import { withStore } from "../support/harness.ts";

/*
 * The real ToolRunner's shell (REPORT 3b-1) around a stand-in box: what it asks the box
 * for, what it keeps of the output and reads the outcome from, and what it leaves behind.
 * The real box runs in snapshot-runner.it.test.ts (Lima VM).
 */

const root = mkdtempSync(join(tmpdir(), "fck-tools-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A program that exists on this host, as the toolchain's node. */
const NODE = process.execPath;
/** What the stand-in box's node says it is. */
const PROBE =
  '{"version":"v26.15.1","arch":"arm64","platform":"linux","versions":{"node":"26.15.1","v8":"14.1"}}';
/** A mounted tool of the test's own (audit 3b-2 N2: /bin is the driver's, never a mount). */
const TOOLS = join(root, "tools");
const SH = join(TOOLS, "sh");
mkdirSync(TOOLS);
copyFileSync("/bin/sh", SH);
chmodSync(SH, 0o755);
const LOCKFILE = join(root, "pnpm-lock.yaml");
// The scratch is the caller's, made before the runner (it measures its node there).
mkdirSync(join(root, "checks"));
writeFileSync(LOCKFILE, "lockfileVersion: '9.0'\n");

const tool = {
  kind: "tool" as const,
  id: "t",
  checkId: "unit",
  command: ["node", "--test"],
  checkSpecDigest: "d",
  label: "t",
  station: "lab_fast" as const,
  exitCodePortMap: { "0": "pass", "1": "fail", "2": "inconclusive" },
  covers: ["unit"],
  timeoutMs: 2500,
  portJsonSchemas: {},
};

interface Script {
  readonly stdout?: ReadonlyArray<string | Uint8Array>;
  /** What node --test's TAP reporter writes to the runner's file, after its header. */
  readonly tap?: string;
  /** The box points the TAP path at another file holding this (R2-B2). */
  readonly swapTap?: string;
  /** Delays, in ms, before each stream ends (R2-B5). */
  readonly stdoutDelay?: number;
  readonly stderrDelay?: number;
  readonly stderr?: ReadonlyArray<string | Uint8Array>;
  readonly code?: number;
  readonly failStdout?: boolean;
  readonly failStderr?: boolean;
  readonly node?: Partial<typeof tool> & Record<string, unknown>;
  readonly maxOutputBytes?: number;
  readonly drainMs?: number;
  readonly commands?: Record<string, string>;
  readonly path?: ReadonlyArray<string>;
  readonly mounts?: ReadonlyArray<string>;
  /** What the box's node prints when the runner measures it (REPORT 3b-2), and its exit. */
  readonly probe?: string;
  readonly probeCode?: number;
  readonly probeReason?: "exited" | "timeout" | "oom";
  /** The lockfile the runner fingerprints its dependencies by (null: none). */
  readonly lockfile?: string | null;
  readonly driverName?: "linux-bwrap" | "mac-seatbelt";
  readonly scratch?: string;
  /** The box is a real process of this node, which ended before `open` gives it (M4-2g). */
  readonly ended?: string;
  readonly scope?: ReadonlyArray<unknown>;
}

/** The runner over a stand-in box that prints `stdout` and `stderr` and exits with `code`. */
const runnerOf = (script: Script) => {
  const specs: Array<BoxSpec> = [];
  const probes: Array<BoxSpec> = [];
  /** The mode of each probe's work directory when its box opened (audit 3b-2 #1). */
  const probeModes: Array<number> = [];
  const dirs: Array<string> = [];
  const bytes = (s: string | Uint8Array) =>
    typeof s === "string" ? new TextEncoder().encode(s) : s;
  const driver = Layer.succeed(SandboxDriver, {
    name: script.driverName ?? "linux-bwrap",
    capabilities: {} as never,
    boxTools: { node: NODE, mcpBridge: "" },
    sweep: () => Effect.succeed([]),
    open: (spec) =>
      Effect.suspend(() => {
        // The real drivers refuse such a spec (audit 3b-2 N2).
        const problems = validateSpec(spec);
        if (problems.length > 0) {
          return Effect.fail(
            new SandboxError({ kind: "InvalidSpec", message: problems.join("; ") }),
          );
        }
        if (script.ended !== undefined && spec.argv[1] !== "-p") {
          const child = spawn(NODE, ["-e", script.ended], { stdio: "pipe" });
          const stdio = childStdio(child);
          return Effect.promise(async () => {
            const { code } = await childExit(child);
            await new Promise((resolve) => setTimeout(resolve, 50));
            return {
              ...stdio,
              exit: Effect.succeed<BoxExit>({ code, signal: null, reason: "exited" }),
              terminate: () => Effect.die("not called"),
              freeze: Effect.die("not called"),
              thaw: Effect.die("not called"),
              status: Effect.succeed("exited" as const),
            };
          });
        }
        return Effect.sync(() => {
          // The runner measures the box's node before any check (REPORT 3b-2).
          if (spec.argv[1] === "-p") {
            probes.push(spec);
            probeModes.push(statSync(spec.cwd).mode & 0o7777);
            return {
              writeStdin: () => Effect.void,
              closeStdin: Effect.void,
              stdout: Stream.make(new TextEncoder().encode(script.probe ?? PROBE)),
              stderr: Stream.empty,
              exit: Effect.succeed({
                code: script.probeCode ?? 0,
                signal: null,
                reason: script.probeReason ?? ("exited" as const),
              }),
              terminate: () => Effect.die("not called"),
              freeze: Effect.die("not called"),
              thaw: Effect.die("not called"),
              status: Effect.succeed("exited" as const),
            };
          }
          specs.push(spec);
          const destination = spec.argv.find((arg) =>
            arg.startsWith("--test-reporter-destination=/"),
          );
          const tapPath = destination?.slice("--test-reporter-destination=".length);
          if (tapPath !== undefined && script.tap !== undefined) {
            writeFileSync(tapPath, `TAP version 13\n${script.tap}`);
          }
          if (tapPath !== undefined && script.swapTap !== undefined) {
            const other = `${tapPath}.other`;
            writeFileSync(other, `TAP version 13\n${script.swapTap}`);
            rmSync(tapPath);
            symlinkSync(other, tapPath);
          }
          const delayed = (stream: Stream.Stream<Uint8Array>, ms: number | undefined) =>
            ms === undefined
              ? stream
              : Stream.concat(stream, Stream.fromEffect(Effect.sleep(ms)).pipe(Stream.drain));
          return {
            writeStdin: () => Effect.void,
            closeStdin: Effect.void,
            stdout: script.failStdout
              ? Stream.fail(new SandboxError({ kind: "LaunchFailed", message: "pipe broke" }))
              : delayed(Stream.fromIterable((script.stdout ?? []).map(bytes)), script.stdoutDelay),
            stderr: script.failStderr
              ? Stream.fail(new SandboxError({ kind: "LaunchFailed", message: "stderr broke" }))
              : delayed(Stream.fromIterable((script.stderr ?? []).map(bytes)), script.stderrDelay),
            exit: Effect.succeed({
              code: script.code ?? 0,
              signal: null,
              reason: "exited" as const,
            }),
            terminate: () => Effect.die("not called"),
            freeze: Effect.die("not called"),
            thaw: Effect.die("not called"),
            status: Effect.succeed("exited" as const),
          };
        });
      }),
  });
  const trees = Layer.succeed(TreeStore, {
    pin: () => Effect.die("not called"),
    materialize: (_tree, dir) =>
      Effect.sync(() => {
        dirs.push(dir);
        mkdirSync(dir, { recursive: true });
      }),
    snapshot: () => Effect.die("not called"),
    withFile: () => Effect.die("not called"),
  });
  const layer = snapshotToolRunnerLayer({
    toolchain: {
      commands: script.commands ?? { node: NODE, sh: SH },
      path: script.path ?? [dirname(NODE), "/usr/bin", "/bin"],
      mounts: script.mounts ?? [TOOLS],
    },
    lockfile: script.lockfile === undefined ? LOCKFILE : script.lockfile,
    scratch: script.scratch ?? join(root, "checks"),
    reports: join(root, "reports"),
    maxOutputBytes: script.maxOutputBytes ?? 1 << 20,
    ...(script.drainMs === undefined ? {} : { drainMs: script.drainMs }),
  }).pipe(Layer.provide(Layer.mergeAll(driver, trees, Layer.succeed(TreeDiff, {} as never))));
  return { layer, specs, probes, probeModes, dirs };
};

/** Runs one check with a box that prints `stdout` and `stderr` and exits with `code`. */
const run = (script: Script) => {
  const { layer: runner, specs, probes, probeModes, dirs } = runnerOf(script);
  return Effect.runPromise(
    Effect.gen(function* () {
      const tools = yield* ToolRunner;
      const outcome = yield* Effect.result(
        tools.check({
          scope: script.scope ?? [],
          nodeId: "t",
          node: { ...tool, ...script.node } as never,
          treeSha: "a".repeat(40),
          baseTreeSha: "b".repeat(40),
        } as never),
      );
      return { outcome, specs, probes, probeModes, dirs, fingerprint: yield* tools.fingerprint };
    }).pipe(Effect.provide(runner)),
  );
};

const success = (outcome: Result.Result<unknown, unknown>) =>
  Result.getOrThrow(outcome as Result.Result<never, never>) as {
    readonly _tag: string;
    readonly port?: string;
    readonly failure?: string;
    readonly report?: { readonly uri: string; readonly byteSize: number };
  };
const reason = (outcome: Result.Result<unknown, unknown>) =>
  Result.isFailure(outcome) ? (outcome.failure as { reason: string }).reason : "ran";
const reportOf = (outcome: Result.Result<unknown, unknown>) =>
  readFileSync(fileURLToPath(success(outcome).report!.uri), "utf8");

describe("snapshotToolRunnerLayer", () => {
  it("runs the command by the toolchain's path, read-only with its mounts, with no network, in the check's time", async () => {
    const { specs, fingerprint } = await run({ tap: "# pass 1\n" });
    expect(specs).toHaveLength(1);
    const [spec] = specs;
    const observations = join(
      dirname(spec!.cwd),
      spec!.cwd.split("/").at(-1)!.replace("check-", "observe-"),
    );
    expect(spec!.argv).toEqual([
      NODE,
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      "--test-reporter=tap",
      `--test-reporter-destination=${observations}/tap.txt`,
      "--test",
    ]);
    expect(spec!.mounts).toEqual([
      { host: TOOLS, box: TOOLS, mode: "ro" },
      { host: spec!.cwd, box: spec!.cwd, mode: "ro" },
      // The TAP file alone, not its directory (review #17, #23).
      { host: `${observations}/tap.txt`, box: `${observations}/tap.txt`, mode: "rw" },
    ]);
    expect(spec!.network).toEqual({ kind: "none" });
    expect(spec!.env).toEqual({
      PATH: `${dirname(NODE)}:/usr/bin:/bin`,
      HOME: "/tmp",
      LANG: "C.UTF-8",
    });
    expect(spec!.limits.runtimeMaxSec).toBe(3);
    // The judging rules' version is part of the digest (R2-B4); the rest is measured (3b-2).
    expect(fingerprint).toEqual({
      toolchainDigest: toolchainDigestOf({
        driver: `linux-bwrap ${process.arch}`,
        commands: {
          node: { path: NODE, identity: `node ${PROBE}` },
          sh: {
            path: SH,
            identity: `sha256 ${createHash("sha256").update(readFileSync(SH)).digest("hex")}`,
          },
        },
        path: [dirname(NODE), "/usr/bin", "/bin"],
        mounts: [TOOLS],
      }),
      depsDigest: depsDigestOf(readFileSync(LOCKFILE)),
    });
    expect(fingerprint.toolchainDigest).toMatch(/\+judge-6$/);
  });

  it("tells a check in a map its item, the nearest map's key as it is (M4-1b-4)", async () => {
    const key = "-a b\n$(x)日本.ts";
    const scope = [
      { kind: "map", node: "outer", key: "o" },
      { kind: "map", node: "each", key },
      { kind: "loop", node: "l", iteration: 1, humanRound: 0 },
    ];
    const { specs } = await run({ tap: "# pass 1\n", scope });
    expect(specs[0]!.env).toEqual({
      PATH: `${dirname(NODE)}:/usr/bin:/bin`,
      HOME: "/tmp",
      LANG: "C.UTF-8",
      FCK_ITEM: key,
    });
  });

  it("keeps the output as the report, cut in the middle, reads stderr too, and removes the work tree", async () => {
    const { outcome, dirs } = await run({
      stdout: ["# tests 1\n", "x".repeat(40), "# fail 1\n"],
      tap: "# fail 1\n",
      code: 1,
      maxOutputBytes: 20,
    });
    expect(success(outcome).port).toBe("fail");
    expect(reportOf(outcome)).toBe(
      "# tests 1\n\n[fcktory: 39 bytes of output were cut here]\nx# fail 1\n",
    );
    const stderr = await run({ stderr: ["oops\n"], tap: "# pass 1\n" });
    expect(reportOf(stderr.outcome)).toBe("oops\n");
    expect(dirs).toHaveLength(1);
    expect(existsSync(dirs[0]!)).toBe(false);
    expect(readdirSync(join(root, "checks"))).toEqual([]);
  });

  it("judges zero tests by its own TAP file only, never by the log (audit B1, B4)", async () => {
    const zero = await run({ tap: "# tests 0\n# pass 0\n", stdout: ["ℹ pass 1\n"] });
    expect(success(zero.outcome)).toMatchObject({ _tag: "failed", failure: "check_inconclusive" });
    const silent = await run({ tap: "" });
    expect(success(silent.outcome)).toMatchObject({
      _tag: "failed",
      failure: "check_inconclusive",
    });
    // A long log, or a test printing a summary-like line, changes nothing.
    const long = await run({
      tap: "# tests 1\n# pass 1\n",
      stdout: ["x".repeat(100), "\n# tests 0\n# pass 0\n"],
      maxOutputBytes: 40,
    });
    expect(success(long.outcome).port).toBe("pass");
    // A command that is not node --test is not observed.
    const sh = await run({ node: { command: ["sh", "-c", "true"] } });
    expect(success(sh.outcome).port).toBe("pass");
    expect(sh.specs[0]!.argv).toEqual([SH, "-c", "true"]);
  });

  it("keeps the bytes the check printed, split characters and invalid UTF-8 alike (audit B7)", async () => {
    const snow = Buffer.from("☃", "utf8");
    const printed = [snow.subarray(0, 1), snow.subarray(1), Buffer.from([0xff, 0xfe, 0x0a])];
    const { outcome } = await run({ stdout: printed, tap: "# pass 1\n" });
    const report = success(outcome).report!;
    expect(readFileSync(fileURLToPath(report.uri))).toEqual(Buffer.concat(printed));
    expect(report.byteSize).toBe(6);
    expect((report as unknown as { mimeType: string }).mimeType).toBe("application/octet-stream");
  });

  it("reports all a check printed, though it ended before anyone read (M4-2g)", async () => {
    const { outcome } = await run({
      node: { command: ["sh"] },
      ended: 'process.stdout.write("o".repeat(30000)); process.exitCode = 1;',
    });
    expect(success(outcome).port).toBe("fail");
    expect(reportOf(outcome)).toBe("o".repeat(30_000));
  });

  describe("a secret the check printed (M4 S8)", () => {
    // Put together here, so that no file has one: none of them is real.
    const TOKEN = `ghp_${"Ab1".repeat(12)}`;
    const KEY = {
      begin: "-----BEGIN PRIVATE KEY-----\n",
      body: `${"QUJD".repeat(16)}\n`.repeat(20),
      end: "-----END PRIVATE KEY-----\n",
    };
    const whole = KEY.begin + KEY.body + KEY.end;
    /** The report's bytes, once they are what its reference says of them. */
    const bytesOf = (outcome: Result.Result<unknown, unknown>) => {
      const report = success(outcome).report as unknown as ArtifactRef;
      const bytes = readFileSync(fileURLToPath(report.uri));
      expect(report.byteSize).toBe(bytes.length);
      expect(report.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(report.artifactId).toContain(report.sha256.slice(0, 16));
      return bytes;
    };
    const kept = async (script: Script) =>
      bytesOf((await run({ tap: "# pass 1\n", ...script })).outcome).toString("utf8");

    it("is not in its report, whichever stream it was on and however it is cut into chunks", async () => {
      expect(await kept({ stdout: [`a ${TOKEN.slice(0, 9)}`, `${TOKEN.slice(9)} b\n`] })).toBe(
        "a … b\n",
      );
      expect(await kept({ stderr: [`a ${TOKEN} b\n`] })).toBe("a … b\n");
      expect(await kept({ stdout: [`a\n${whole}b\n`] })).toBe("a\n…\nb\n");
      expect(await kept({ stderr: [`a\n${whole}b\n`] })).toBe("a\n…\nb\n");
      // The check ended before the key did.
      expect(await kept({ stdout: [`a\n${KEY.begin}${KEY.body}`] })).toBe("a\n…");
      expect(await kept({ stderr: [`a\n${KEY.begin}${KEY.body}`] })).toBe("a\n…");
    });

    it("is found behind characters that hide it", async () => {
      const hidden = `${TOKEN.slice(0, 9)}\u200b${TOKEN.slice(9)}`;
      expect(await kept({ stdout: [`☃ ${hidden} b\n`] })).toBe("☃ … b\n");
    });

    it("is found right after a colour, or a line's end as text has it (audit S8-1)", async () => {
      const [red, off] = ["\u001b[31m", "\u001b[39m"];
      expect(await kept({ stdout: [`${red}${TOKEN}${off}\n`], stderr: [`"a\\n${TOKEN}"\n`] })).toBe(
        `${red}…${off}\n"a\\n…"\n`,
      );
    });

    it("is found so where a cut goes through a character, whose bytes stay", async () => {
      const hidden = `${TOKEN.slice(0, 9)}\u200b${TOKEN.slice(9)}`;
      const long = "☃".repeat(40_000);
      const all = Buffer.from(`${hidden}${long}${hidden}`);
      const [half, gone] = [Buffer.byteLength(hidden) + 60, Buffer.from("…")];
      // Each way three bytes can be cut, on both sides, of the text kept and of its margin.
      for (const shift of [0, 1, 2]) {
        const size = half + shift;
        const { outcome } = await run({
          stdout: [all],
          tap: "# pass 1\n",
          maxOutputBytes: 2 * size,
        });
        const snow = Buffer.from(long);
        expect(bytesOf(outcome)).toEqual(
          Buffer.concat([
            gone,
            snow.subarray(0, 60 + shift),
            Buffer.from(`\n[fcktory: ${all.length - 2 * size} bytes of output were cut here]\n`),
            snow.subarray(-60 - shift),
            gone,
          ]),
        );
      }
    });

    it("goes out of bytes that are no UTF-8, which stay as they were", async () => {
      const [before, after] = [
        Buffer.from([0xff, 0xfe, 0x80, 0x20]),
        Buffer.from([0x20, 0x9f, 0xc3, 0x28, 0xff, 0x41, 0x42, 0x43, 0x44]),
      ];
      const { outcome } = await run({
        stdout: [before, TOKEN, after],
        tap: "# pass 1\n",
      });
      expect(bytesOf(outcome)).toEqual(Buffer.concat([before, Buffer.from("…"), after]));
    });

    it("leaves no part of itself where the output is cut", async () => {
      const line = "z".repeat(99);
      // The cut goes through the secret at each side of what is left out, and the size is kept.
      const max = 400;
      for (const secret of [TOKEN, whole, KEY.begin + KEY.body]) {
        for (const into of [1, 5, 30, 39]) {
          const printed = "h".repeat(200 - into - 1) + "\n" + secret + "\n" + line.repeat(900);
          const first = await kept({ stdout: [printed], maxOutputBytes: max });
          const [head] = first.split("\n[fcktory: ");
          expect(head).toMatch(new RegExp(`^h{${200 - into - 1}}\\n…?$`));
          expect(first).not.toMatch(/ghp_|QUJD|BEGIN/);
          expect(first.endsWith(`]\n${"z".repeat(200)}`)).toBe(true);
        }
      }
      for (const secret of [TOKEN, whole]) {
        for (const into of [1, 5, 25, 35]) {
          const rest = "t".repeat(200 - into - 1);
          const last = await kept({
            stdout: [`${line.repeat(900)}\n${secret.trimEnd()}\n${rest}`],
            maxOutputBytes: max,
          });
          expect(last.endsWith(`cut here]\n\n${rest}`)).toBe(true);
          expect(last).not.toMatch(/Ab1|QUJD|END/);
        }
      }
      // A secret longer than half of what is kept, printed bit by bit.
      const small = await kept({
        stdout: Array.from(Buffer.from(`${"h".repeat(20)} ${TOKEN} ${line}`), (byte) =>
          Buffer.of(byte),
        ),
        maxOutputBytes: 50,
      });
      expect(small).toMatch(/^h{20} \n\[fcktory: \d+ bytes of output were cut here\]\nz{25}$/);
      // Little is left out: one secret is at both sides.
      const both = await kept({
        stdout: [`${"h".repeat(190)} ${whole.trimEnd()} ${"t".repeat(190)}`],
        maxOutputBytes: max,
      });
      expect(both).toMatch(/^h{190} …?\n\[fcktory: \d+ bytes of output were cut here\]\n t{190}$/);
    });

    it("does not change what a plain output keeps, at the limit and past it", async () => {
      const max = 1 << 20;
      const text = "ok 12 - adds two numbers ☃ in src/a/b/c.ts:12:4\n".repeat(24_000);
      const all = Buffer.from(text);
      expect(all.length).toBeGreaterThan(max);
      const chunks = (bytes: Buffer) =>
        Array.from({ length: Math.ceil(bytes.length / 65_536) }, (_, i) =>
          bytes.subarray(i * 65_536, (i + 1) * 65_536),
        );
      const at = await run({ stdout: chunks(all.subarray(0, max)), tap: "# pass 1\n" });
      expect(bytesOf(at.outcome).equals(all.subarray(0, max))).toBe(true);
      const past = await run({ stdout: chunks(all), tap: "# pass 1\n" });
      const note = `\n[fcktory: ${all.length - max} bytes of output were cut here]\n`;
      const expected = [all.subarray(0, max / 2), Buffer.from(note), all.subarray(-max / 2)];
      expect(bytesOf(past.outcome).equals(Buffer.concat(expected))).toBe(true);
    });

    it("changes neither the outcome nor what the TAP file is read for", async () => {
      const plain = { node: { command: ["tool"] }, commands: { node: NODE, tool: SH } };
      for (const [code, port] of [
        [0, "pass"],
        [1, "fail"],
        [2, "inconclusive"],
      ] as const)
        for (const out of ["fine", TOKEN, whole])
          expect(success((await run({ stdout: [out], code, ...plain })).outcome)).toMatchObject({
            port,
          });
      // The summary stands behind a key with no end, in the file only the runner reads.
      const tap = `# ${KEY.begin}# pass 1\n`;
      expect(success((await run({ stdout: [tap], tap })).outcome)).toMatchObject({ port: "pass" });
      expect(success((await run({ stdout: [tap], tap: "# pass 0\n" })).outcome)).toMatchObject({
        failure: "check_inconclusive",
      });
    });
  });

  it("refuses node --test with reporters of its own", async () => {
    const { outcome, specs } = await run({
      node: { command: ["node", "--test", "--test-reporter=dot"] },
    });
    expect(reason(outcome)).toBe(
      "check 'unit': the runner sets node --test's reporters and form ('--test-reporter=dot')",
    );
    expect(specs).toEqual([]);
  });

  it("refuses a command the toolchain does not name (own names only) or does not have, and opens no box", async () => {
    for (const name of ["python3", "toString", "constructor"]) {
      const { outcome, specs } = await run({ node: { command: [name, "-m", "pytest"] } });
      expect(reason(outcome)).toBe(`check 'unit': the toolchain has no command '${name}'`);
      expect(specs).toEqual([]);
    }
  });

  it("refuses a check whose .git it cannot give yet, and an output that breaks", async () => {
    const git = await run({ node: { gitMetadata: "sanitized_ro_head" } });
    expect(reason(git.outcome)).toBe(
      "check 'unit': gitMetadata 'sanitized_ro_head' is not supported yet",
    );
    expect(git.specs).toEqual([]);
    const broke = await run({ failStdout: true, code: 0, tap: "# pass 1\n" });
    expect(reason(broke.outcome)).toBe("tool box output: pipe broke");
  });
  it("keeps the output of a check that ran and failed as its report too (review #6)", async () => {
    const { outcome } = await run({ stdout: ["boom\n"], code: 7, tap: "" });
    expect(success(outcome)).toMatchObject({ _tag: "failed", failure: "check_unmapped_exit" });
    expect(reportOf(outcome)).toBe("boom\n");
  });
  it("refuses a node that never started, or a command that is no executable file (R2-B3)", async () => {
    // No TAP header: the launcher failed, whatever the exit code and the map say.
    const silent = await run({
      node: { exitCodePortMap: { "0": "pass", default: "pass" } as never },
      code: 1,
    });
    expect(reason(silent.outcome)).toBe("check 'unit': node --test did not start");
    const plain = join(root, "plain-file");
    writeFileSync(plain, "#!/bin/sh\n");
    chmodSync(plain, 0o644);
    const notExec = await run({ commands: { node: plain } });
    expect(reason(notExec.outcome)).toBe(
      `check 'unit': the toolchain's 'node' is neither the driver's node nor an executable file in its mounts: ${plain}`,
    );
    expect(notExec.specs).toEqual([]);
    const missing = await run({ commands: { node: "/no/such/node" } });
    expect(reason(missing.outcome)).toBe(
      "check 'unit': the toolchain's 'node' is neither the driver's node nor an executable file in its mounts: /no/such/node",
    );
  });

  it("reads the TAP file it made, not one the box pointed its path at (R2-B2)", async () => {
    const { outcome } = await run({ tap: "# pass 0\n", swapTap: "# pass 5\n" });
    expect(success(outcome)).toMatchObject({ _tag: "failed", failure: "check_inconclusive" });
  });

  it("refuses node test options in another form or place (R2-B1)", async () => {
    for (const command of [
      ["node", "--test=true"],
      ["node", "--test_reporter=dot", "--test"],
      ["node", "--require", "setup.js", "--test"],
    ]) {
      const { outcome, specs } = await run({ node: { command }, tap: "# pass 1\n" });
      expect(reason(outcome)).toMatch(/^check 'unit': /);
      expect(specs).toEqual([]);
    }
  });

  it("gives both streams one deadline from the box's exit (R2-B5)", async () => {
    const { outcome } = await run({
      tap: "# pass 1\n",
      stdoutDelay: 150,
      stderrDelay: 300,
      drainMs: 200,
    });
    expect(reason(outcome)).toBe("check 'unit': its output did not end with its box");
  });

  it("keeps exactly the limit for an odd or one-byte limit (R2-N1)", async () => {
    const one = await run({ stdout: ["abc"], tap: "# pass 1\n", maxOutputBytes: 1 });
    expect(reportOf(one.outcome)).toBe("\n[fcktory: 2 bytes of output were cut here]\nc");
    const three = await run({ stdout: ["abcdefg"], tap: "# pass 1\n", maxOutputBytes: 3 });
    expect(reportOf(three.outcome)).toBe("a\n[fcktory: 4 bytes of output were cut here]\nfg");
  });
  it("reads the whole TAP file, a coverage table after its summary included (review #19, #26)", async () => {
    const coverage = `# start of coverage report\n${"# file.js | 100 | 100 | 100 |\n".repeat(4000)}# end of coverage report\n`;
    const { outcome } = await run({ tap: `# tests 1\n# pass 1\n${coverage}` });
    expect(success(outcome).port).toBe("pass");
    const huge = await run({ tap: "x".repeat(17 << 20) });
    expect(reason(huge.outcome)).toMatch(
      /^observation: Error: the TAP file has \d+ bytes, more than 16777216$/,
    );
  });

  it("runs only the driver's node or a command inside the toolchain's mounts (review #25)", async () => {
    const outside = join(root, "outside-tool");
    writeFileSync(outside, "#!/bin/sh\n");
    chmodSync(outside, 0o755);
    const { outcome, specs } = await run({ commands: { node: outside } });
    expect(reason(outcome)).toBe(
      `check 'unit': the toolchain's 'node' is neither the driver's node nor an executable file in its mounts: ${outside}`,
    );
    expect(specs).toEqual([]);
  });

  it("refuses a stderr that breaks (review #27)", async () => {
    const { outcome } = await run({ failStderr: true, tap: "# pass 1\n" });
    expect(reason(outcome)).toBe("tool box output: stderr broke");
  });
});

describe("the runner's fingerprint (REPORT 3b-2)", () => {
  it("measures the box's node in a box of its own, hashes a mounted command, reads the lockfile", async () => {
    const { probes, fingerprint } = await run({ tap: "# pass 1\n" });
    expect(probes).toHaveLength(1);
    const [probe] = probes;
    expect(probe!.argv.slice(0, 2)).toEqual([NODE, "-p"]);
    expect(probe!.network).toEqual({ kind: "none" });
    expect(probe!.env.PATH).toBe(`${dirname(NODE)}:/usr/bin:/bin`);
    expect(probe!.mounts).toContainEqual({ host: TOOLS, box: TOOLS, mode: "ro" });
    // Its work directory is gone with it.
    expect(existsSync(probe!.cwd)).toBe(false);
    const again = await run({ tap: "# pass 1\n" });
    expect(again.fingerprint).toEqual(fingerprint);
  });

  it("changes with the node's version, the table, the PATH, the mounts or the lockfile", async () => {
    const lock2 = join(root, "lock-2.yaml");
    writeFileSync(lock2, "lockfileVersion: '9.1'\n");
    const base = await run({});
    const variants = await Promise.all([
      run({
        probe:
          '{"version":"v26.16.0","arch":"arm64","platform":"linux","versions":{"node":"26.16.0"}}',
      }),
      run({ commands: { node: NODE } }),
      run({ commands: { node: NODE, bash: SH } }),
      run({ path: ["/usr/bin", "/bin"] }),
      run({ mounts: [TOOLS, join(root, "reports")] }),
    ]);
    for (const variant of variants) {
      expect(variant.fingerprint.toolchainDigest).not.toBe(base.fingerprint.toolchainDigest);
      expect(variant.fingerprint.depsDigest).toBe(base.fingerprint.depsDigest);
    }
    const deps = await run({ lockfile: lock2 });
    expect(deps.fingerprint.toolchainDigest).toBe(base.fingerprint.toolchainDigest);
    expect(deps.fingerprint.depsDigest).not.toBe(base.fingerprint.depsDigest);
    expect((await run({ lockfile: null })).fingerprint.depsDigest).toBe("no-deps");
  });

  it("builds no runner whose node cannot be measured or whose lockfile cannot be read", async () => {
    const failure = (script: Script) =>
      Effect.runPromise(
        Effect.flip(
          Effect.gen(function* () {
            return yield* (yield* ToolRunner).fingerprint;
          }).pipe(Effect.provide(runnerOf(script).layer)),
        ),
      ).then((error) => (error as { reason: string }).reason);
    expect(await failure({ probeCode: 1 })).toBe("the box's node: its probe exited with 1");
    expect(await failure({ probe: "" })).toBe("the box's node: its probe printed nothing");
    expect(await failure({ lockfile: join(root, "no-such-lock.yaml") })).toMatch(/^lockfile: /);
  });
});

describe("a run on the runner that drives it (REPORT 3b-3) and its reused proofs", () => {
  const checkTool = {
    kind: "tool" as const,
    id: "t",
    checkId: "unit",
    command: ["node", "--test"] as const,
    label: "t",
    station: "lab_fast" as const,
    exitCodePortMap: { "0": "pass", "1": "fail" },
    covers: ["unit"],
    timeoutMs: 2500,
  };
  const others = Layer.mergeAll(
    Layer.succeed(AiExecutor, {
      run: () => Effect.die("not called"),
      seal: () => Effect.die("not called"),
    }),
    Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
    Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
    Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
    Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
    Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
  );

  it("records the runner's env, reuses a pass on the same toolchain, never on another", async () => {
    const graph = await Effect.runPromise(compileGraph(step(checkTool)));
    const lock2 = join(root, "lock-flow.yaml");
    writeFileSync(lock2, "lockfileVersion: '9.2'\n");
    const tap = "# pass 1\n";
    const runners = {
      one: runnerOf({ tap }),
      two: runnerOf({ tap }),
      node: runnerOf({
        tap,
        probe:
          '{"version":"v27.0.0","arch":"arm64","platform":"linux","versions":{"node":"27.0.0"}}',
      }),
      deps: runnerOf({ tap, lockfile: lock2 }),
      table: runnerOf({ tap, path: ["/usr/bin", "/bin"] }),
    };
    const out = await withStore(
      Effect.gen(function* () {
        const go = (runId: keyof typeof runners) =>
          Effect.gen(function* () {
            const env = yield* runnerEnv("b".repeat(40));
            yield* startRun({
              runId,
              graph,
              cast: {},
              policy: { visibility: "private" },
              mode: "live",
              env,
            });
            yield* drive(runId, "live");
            const log = yield* Effect.orDie(readRunEvents(runId, 0));
            const proof = log.find((e) => e.type === "proof.issued")!;
            return {
              env,
              recorded: (log[0]!.data as { env: unknown }).env,
              seq: proof.seq,
              reusedFrom: (proof.data as { reusedFrom?: unknown }).reusedFrom,
              checks: runners[runId].specs.length,
            };
          }).pipe(Effect.provide(Layer.merge(Layer.fresh(runners[runId].layer), others)));
        const results = {
          one: yield* go("one"),
          two: yield* go("two"),
          node: yield* go("node"),
          deps: yield* go("deps"),
          table: yield* go("table"),
        };
        // A run started on one runner is refused by another (drive checks the env first).
        yield* startRun({
          runId: "mismatch",
          graph,
          cast: {},
          policy: { visibility: "private" },
          mode: "live",
          env: results.one.env,
        });
        const refused = yield* Effect.flip(
          drive("mismatch", "live").pipe(
            Effect.provide(
              Layer.merge(Layer.fresh(runnerOf({ tap, lockfile: lock2 }).layer), others),
            ),
          ),
        );
        // Audit 3b-2 N3: the toolchain alone differing is refused too.
        yield* startRun({
          runId: "mismatch-toolchain",
          graph,
          cast: {},
          policy: { visibility: "private" },
          mode: "live",
          env: results.one.env,
        });
        const refusedToolchain = yield* Effect.flip(
          drive("mismatch-toolchain", "live").pipe(
            Effect.provide(
              Layer.merge(Layer.fresh(runnerOf({ tap, path: ["/usr/bin", "/bin"] }).layer), others),
            ),
          ),
        );
        return { results, refused, refusedToolchain };
      }),
    );
    const { one, two, node, deps, table } = out.results;
    expect(one.recorded).toEqual(one.env);
    // The env is the run's base tree and the runner's own digests (audit 3b-2 #5).
    expect(one.env.baseTreeSha).toBe("b".repeat(40));
    expect(one.env.depsDigest).toBe(depsDigestOf(readFileSync(LOCKFILE)));
    expect(one.env.toolchainDigest).toMatch(/^toolchain-[0-9a-f]{64}\+judge-6$/);
    expect(one).toMatchObject({ checks: 1, reusedFrom: undefined });
    expect(two).toMatchObject({ checks: 0, reusedFrom: { runId: "one", seq: one.seq } });
    for (const other of [node, deps, table]) {
      expect(other).toMatchObject({ checks: 1, reusedFrom: undefined });
    }
    expect(out.refused).toMatchObject({ _tag: "RunRefused" });
    expect(out.refusedToolchain).toMatchObject({ _tag: "RunRefused" });
    expect((out.refused as { reason: string }).reason).toMatch(
      /^run 'mismatch' recorded toolchain /,
    );
  });
});

describe("the runner's fingerprint, audit 3b-2", () => {
  it("lets the box's group into the probe's work directory, whatever the umask (#1)", async () => {
    const previous = process.umask(0o077);
    try {
      const { probeModes } = await run({ tap: "# pass 1\n" });
      expect(probeModes).toHaveLength(1);
      expect(probeModes[0]! & 0o050).toBe(0o050);
    } finally {
      process.umask(previous);
    }
  });

  it("runs checks with the toolchain it fingerprinted, whatever the caller changes later (#2)", async () => {
    const path = [dirname(NODE), "/usr/bin", "/bin"];
    const mounts = [TOOLS];
    const commands: Record<string, string> = { node: NODE };
    const { layer, specs } = runnerOf({ tap: "# pass 1\n", path, mounts, commands });
    await Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* ToolRunner;
        path.unshift("/custom/bin");
        mounts.push("/opt");
        commands.node = SH;
        yield* tools.check({
          scope: [],
          nodeId: "t",
          node: tool as never,
          treeSha: "a".repeat(40),
          baseTreeSha: "b".repeat(40),
        } as never);
      }).pipe(Effect.provide(layer)),
    );
    expect(specs[0]!.argv[0]).toBe(NODE);
    expect(specs[0]!.env.PATH).toBe(`${dirname(NODE)}:/usr/bin:/bin`);
    expect(specs[0]!.mounts.map((m) => m.host)).not.toContain("/opt");
  });

  it("tells the drivers apart when no command is the driver's node (#3)", async () => {
    const commands = { sh: SH };
    const linux = await run({ commands, driverName: "linux-bwrap" });
    const mac = await run({ commands, driverName: "mac-seatbelt" });
    expect(linux.probes).toEqual([]);
    expect(mac.fingerprint.toolchainDigest).not.toBe(linux.fingerprint.toolchainDigest);
  });

  it("neither hashes nor runs a command whose path is not clean (#4)", async () => {
    const commands = { node: NODE, sh: `${TOOLS}/../tools/sh` };
    const { fingerprint, outcome, specs } = await run({
      commands,
      node: { command: ["sh", "-c", "exit 0"] },
    });
    expect(fingerprint.toolchainDigest).toBe(
      toolchainDigestOf({
        driver: `linux-bwrap ${process.arch}`,
        commands: {
          node: { path: NODE, identity: `node ${PROBE}` },
          sh: { path: `${TOOLS}/../tools/sh`, identity: "unusable" },
        },
        path: [dirname(NODE), "/usr/bin", "/bin"],
        mounts: [TOOLS],
      }),
    );
    expect(reason(outcome)).toBe(
      `check 'unit': the toolchain's 'sh' is neither the driver's node nor an executable file in its mounts: ${TOOLS}/../tools/sh`,
    );
    expect(specs).toEqual([]);
  });
});

describe("the runner's fingerprint, audit 3b-2 (Gemini, round 1)", () => {
  const exec = (path: string, body = "#!/bin/sh\nexit 0\n") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    chmodSync(path, 0o755);
    return path;
  };
  const digestOfRun = async (script: Script) => (await run(script)).fingerprint.toolchainDigest;
  const checkWith = (layer: ReturnType<typeof runnerOf>["layer"], command: ReadonlyArray<string>) =>
    Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          return yield* (yield* ToolRunner).check({
            scope: [],
            nodeId: "t",
            node: { ...tool, command } as never,
            treeSha: "a".repeat(40),
            baseTreeSha: "b".repeat(40),
          } as never);
        }).pipe(Effect.provide(layer)),
      ),
    );

  it("treats a command behind a symlink as unusable, in or out of the mounts (B1)", async () => {
    const mount = join(root, "b1-mount");
    const outside = exec(join(root, "b1-outside", "checker"), "#!/bin/sh\nexit 1\n");
    const inside = exec(join(mount, "real"));
    mkdirSync(join(mount, "sub"), { recursive: true });
    symlinkSync(outside, join(mount, "out-link"));
    symlinkSync(inside, join(mount, "in-link"));
    symlinkSync(dirname(outside), join(mount, "dir-link"));
    for (const program of [
      join(mount, "out-link"),
      join(mount, "in-link"),
      join(mount, "dir-link", "checker"),
    ]) {
      const { fingerprint, outcome, specs } = await run({
        commands: { node: NODE, checker: program },
        mounts: [mount],
        node: { command: ["checker"], exitCodePortMap: { "0": "pass", default: "pass" } as never },
      });
      expect(fingerprint.toolchainDigest).toBe(
        toolchainDigestOf({
          driver: `linux-bwrap ${process.arch}`,
          commands: {
            node: { path: NODE, identity: `node ${PROBE}` },
            checker: { path: program, identity: "unusable" },
          },
          path: [dirname(NODE), "/usr/bin", "/bin"],
          mounts: [mount],
        }),
      );
      expect(reason(outcome)).toMatch(/is neither the driver's node nor an executable file/);
      expect(specs).toEqual([]);
    }
  });

  it("never runs a command it measured as unusable, even when it becomes runnable (B2)", async () => {
    const mount = join(root, "b2-mount");
    const lint = join(mount, "lint");
    mkdirSync(mount, { recursive: true });
    writeFileSync(lint, "#!/bin/sh\nexit 0\n");
    chmodSync(lint, 0o644);
    const { layer, specs } = runnerOf({
      commands: { node: NODE, lint },
      mounts: [mount],
    });
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* ToolRunner;
        chmodSync(lint, 0o755);
        return yield* Effect.result(
          runner.check({
            scope: [],
            nodeId: "t",
            node: { ...tool, command: ["lint"] } as never,
            treeSha: "a".repeat(40),
            baseTreeSha: "b".repeat(40),
          } as never),
        );
      }).pipe(Effect.provide(layer)),
    );
    expect(reason(out)).toBe(
      `check 'unit': the toolchain's 'lint' is neither the driver's node nor an executable file in its mounts: ${lint}`,
    );
    expect(specs).toEqual([]);
  });

  it("observes the driver's node under any name (B3)", async () => {
    const { layer, specs } = runnerOf({ commands: { node26: NODE }, code: 0 });
    // No TAP is written: an unobserved run would pass on exit 0.
    expect(reason(await checkWith(layer, ["node26", "--test"]))).toBe(
      "check 'unit': node --test did not start",
    );
    expect(specs[0]!.argv).toContain("--test-reporter=tap");
    expect(reason(await checkWith(layer, ["node26", "--require", "x.js", "--test"]))).toMatch(
      /^check 'unit': /,
    );
    expect(specs).toHaveLength(1);
  });

  it("builds no runner whose node printed no well-formed facts (B5), too much, or ended otherwise (N3)", async () => {
    const failure = (script: Script) =>
      Effect.runPromise(
        Effect.flip(
          Effect.gen(function* () {
            return yield* (yield* ToolRunner).fingerprint;
          }).pipe(Effect.provide(runnerOf(script).layer)),
        ),
      ).then((error) => (error as { reason: string }).reason);
    for (const probe of [
      "not-json-at-all{",
      '{"version":"v26.15.1","arch":"arm64","platform":"linux"}',
      "v26.15.1",
    ]) {
      expect(await failure({ probe })).toMatch(/^the box's node: its probe printed /);
    }
    expect(await failure({ probe: `{"pad":"${"x".repeat(64 << 10)}"}` })).toBe(
      "the box's node: its probe printed more than 65536 bytes",
    );
    expect(await failure({ probeReason: "timeout" })).toBe(
      "the box's node: its probe ended by timeout",
    );
  });

  it("builds no runner on a PATH the work tree could be searched through, or unclean mounts (B6)", async () => {
    const failure = (script: Script) =>
      Effect.runPromise(
        Effect.flip(
          Effect.gen(function* () {
            return yield* (yield* ToolRunner).fingerprint;
          }).pipe(Effect.provide(runnerOf(script).layer)),
        ),
      ).then((error) => (error as { reason: string }).reason);
    for (const path of [[""], ["."], ["/usr/bin:"], ["/usr/bin", "bin"], ["/usr/../bin"], []]) {
      expect(await failure({ path })).toMatch(/^toolchain: /);
    }
    for (const mounts of [["tools"], ["/"], [`${TOOLS}/`]]) {
      expect(await failure({ mounts })).toMatch(/^toolchain: /);
    }
  });

  it("reads only a regular lockfile of bounded size (N1)", async () => {
    const failure = (lockfile: string) =>
      Effect.runPromise(
        Effect.flip(
          Effect.gen(function* () {
            return yield* (yield* ToolRunner).fingerprint;
          }).pipe(Effect.provide(runnerOf({ lockfile }).layer)),
        ),
      ).then((error) => (error as { reason: string }).reason);
    const huge = join(root, "huge-lock.yaml");
    writeFileSync(huge, "");
    truncateSync(huge, (64 << 20) + 1);
    expect(await failure("/dev/null")).toBe(`lockfile: /dev/null is not a regular file`);
    expect(await failure(root)).toBe(`lockfile: ${root} is not a regular file`);
    expect(await failure(huge)).toBe(`lockfile: ${huge} has more than 67108864 bytes`);
  });

  it("changes with a mounted command's content, not with its probe skipped (N3)", async () => {
    const mount = join(root, "n3-mount");
    const check = exec(join(mount, "check"), "#!/bin/sh\nexit 0\n");
    const script = { commands: { check }, mounts: [mount] };
    const before = await run(script);
    expect(before.probes).toEqual([]);
    exec(check, "#!/bin/sh\nexit 1\n");
    expect(await digestOfRun(script)).not.toBe(before.fingerprint.toolchainDigest);
  });
});

describe("the runner's fingerprint, audit 3b-2 round 1 addendum", () => {
  const checkOf = (layer: ReturnType<typeof runnerOf>["layer"], change: () => void) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* ToolRunner;
        change();
        return yield* Effect.result(
          runner.check({
            scope: [],
            nodeId: "t",
            node: { ...tool, command: ["lint"] } as never,
            treeSha: "a".repeat(40),
            baseTreeSha: "b".repeat(40),
          } as never),
        );
      }).pipe(Effect.provide(layer)),
    );

  it("runs a mounted command only while it is still the file it measured (B2)", async () => {
    const mount = join(root, "b2a-mount");
    mkdirSync(mount, { recursive: true });
    const lint = join(mount, "lint");
    const other = join(mount, "other");
    const fresh = (body: string) => {
      rmSync(lint, { force: true });
      writeFileSync(lint, body);
      chmodSync(lint, 0o755);
    };
    writeFileSync(other, "#!/bin/sh\nexit 1\n");
    chmodSync(other, 0o755);
    const changes: ReadonlyArray<() => void> = [
      () => rmSync(lint),
      () => {
        rmSync(lint);
        symlinkSync(other, lint);
      },
      () => writeFileSync(lint, "#!/bin/sh\nexit 1\n"),
      () => chmodSync(lint, 0o644),
    ];
    for (const change of changes) {
      fresh("#!/bin/sh\nexit 0\n");
      const { layer, specs } = runnerOf({ commands: { lint }, mounts: [mount] });
      expect(reason(await checkOf(layer, change))).toBe(
        `check 'unit': the toolchain's 'lint' is neither the driver's node nor an executable file in its mounts: ${lint}`,
      );
      expect(specs).toEqual([]);
    }
    fresh("#!/bin/sh\nexit 0\n");
    const { layer, specs } = runnerOf({ commands: { lint }, mounts: [mount] });
    expect(success(await checkOf(layer, () => {})).port).toBe("pass");
    expect(specs).toHaveLength(1);
  });

  it("builds no runner on a scratch that is not there (B4)", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        Effect.gen(function* () {
          return yield* (yield* ToolRunner).fingerprint;
        }).pipe(Effect.provide(runnerOf({ scratch: join(root, "no-such-scratch") }).layer)),
      ),
    );
    expect((error as { reason: string }).reason).toMatch(/^the box's node: .*ENOENT/);
    expect(existsSync(join(root, "no-such-scratch"))).toBe(false);
  });

  it("copies the toolchain when it is given, not when the layer is built (N1)", async () => {
    const path = [dirname(NODE), "/usr/bin", "/bin"];
    const { layer, specs } = runnerOf({ tap: "# pass 1\n", path });
    path.unshift("/custom/bin");
    await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* ToolRunner).check({
          scope: [],
          nodeId: "t",
          node: tool as never,
          treeSha: "a".repeat(40),
          baseTreeSha: "b".repeat(40),
        } as never);
      }).pipe(Effect.provide(layer)),
    );
    expect(specs[0]!.env.PATH).toBe(`${dirname(NODE)}:/usr/bin:/bin`);
  });
});
