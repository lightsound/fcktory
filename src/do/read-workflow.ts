import { isUtf8 } from "node:buffer";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Fiber, Option, Stream } from "effect";
import type { CliError } from "effect/cli";
import { messageOf, refuse } from "../spec/spec-parts.ts";
import { redactStrings } from "../sandbox/claude/secret-scan.ts";
import { linuxBwrapDriver } from "../sandbox/linux/driver.ts";
import { sharedGid } from "../sandbox/linux/shared-group.ts";
import { macSeatbeltDriver } from "../sandbox/mac/driver.ts";
import { canonicalizeWithMissingTail } from "../sandbox/paths.ts";
import { isCleanAbsolute, isWithin } from "../sandbox/spec.ts";
import { SandboxDriver } from "../sandbox/types.ts";
import { inline, unhidden } from "../surface/name.ts";
import { resolveDoHome } from "./home.ts";
import type { Recipe } from "./kit.ts";
import { decodeRecipe, recipeDigest } from "./recipe.ts";

/*
 * Loads an owner-authored workflow `.ts` file inside an isolated read-only, network-free sandbox
 * box (10s / 256 MiB limit), extracts a single random-marked JSON line, and validates it strictly
 * on the host without ever importing or evaluating the file outside the box.
 */

const MAX_TS_BYTES = 128 * 1024;
const MAX_MARKER_LINE_BYTES = 256 * 1024;
const MAX_TOTAL_OUTPUT_BYTES = 1024 * 1024;
const MAX_ERROR_LINES = 20;
const MAX_ERROR_LINE_CHARS = 500;
const RUNTIME_MAX_SEC = 10;
const MEMORY_MAX_BYTES = 256 * 1024 * 1024;
const TASKS_MAX = 32;
const DRAIN_MS = 2_000;

const KIT_SOURCE = fileURLToPath(new URL("./kit.ts", import.meta.url));

const RESERVED_BOX = [
  "/proc",
  "/dev",
  "/usr",
  "/etc",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/opt/fck",
  "/run/fck",
] as const;

const isMountable = (path: string): boolean =>
  isCleanAbsolute(path) &&
  path !== "/" &&
  !RESERVED_BOX.some((reserved) => isWithin(path, reserved));

const normMac = (path: string): string => path.toLowerCase();

/**
 * Pure macOS mount selector for the Node runtime inside the read-only workflow box.
 * Refuses when `dirname(dirname(nodePath))` is the user's home, an ancestor of home, or contains
 * `doHome`; otherwise narrows mounts to the runtime's own startup directories (`bin` and `lib`,
 * or Homebrew's runtime directories).
 */
export const resolveMacNodeMountDirs = (input: {
  readonly nodePath: string;
  readonly homeDir: string;
  readonly doHome: string;
  readonly exists?: (path: string) => boolean;
  readonly listDir?: (path: string) => ReadonlyArray<string>;
}):
  | { readonly ok: true; readonly dirs: ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string } => {
  const { nodePath, homeDir, doHome } = input;
  const exists = input.exists ?? existsSync;
  const listDir = input.listDir ?? ((p: string) => readdirSync(p));
  if (!isCleanAbsolute(nodePath) || !isCleanAbsolute(homeDir) || !isCleanAbsolute(doHome)) {
    return { ok: false, reason: "node・ホーム・do home のパスが不正なため箱を開けません" };
  }
  const binDir = dirname(nodePath);
  const prefix = dirname(binDir);
  const p = normMac(prefix);
  const h = normMac(homeDir);
  const d = normMac(doHome);

  if (isWithin(h, p)) {
    return {
      ok: false,
      reason: `Node の場所（${inline(prefix)}）がホームディレクトリまたはその上の階層に当たるため、箱への公開を断りました`,
    };
  }
  if (isWithin(d, p)) {
    return {
      ok: false,
      reason: `Node の場所（${inline(prefix)}）が fcktory のデータ置き場（${inline(doHome)}）を含むため、箱への公開を断りました`,
    };
  }

  let candidates: ReadonlyArray<string>;
  if (isWithin(p, "/opt/homebrew")) {
    const etc = "/opt/homebrew/etc";
    const openssl = exists(etc)
      ? listDir(etc)
          .filter((name) => name.startsWith("openssl"))
          .map((name) => join(etc, name))
      : [];
    candidates = [
      "/opt/homebrew/Cellar",
      "/opt/homebrew/opt",
      "/opt/homebrew/lib",
      ...openssl,
      ...(isWithin(normMac(binDir), "/opt/homebrew/cellar") ||
      isWithin(normMac(binDir), "/opt/homebrew/opt")
        ? []
        : [binDir]),
    ];
  } else {
    candidates = [...new Set([binDir, join(prefix, "lib")])];
  }

  const dirs = candidates.filter((dir) => exists(dir) && isMountable(dir));
  for (const dir of dirs) {
    const n = normMac(dir);
    if (isWithin(h, n) || isWithin(d, n)) {
      return {
        ok: false,
        reason: `Node の公開先（${inline(dir)}）がホームまたは fcktory のデータ置き場を含むため断りました`,
      };
    }
  }
  return { ok: true, dirs };
};

const orderMounts = (mounts: ReadonlyArray<string>): ReadonlyArray<string> => {
  const unique = [...new Set(mounts.filter(isMountable))];
  return unique.toSorted((a, b) => (isWithin(b, a) ? -1 : isWithin(a, b) ? 1 : 0));
};

/**
 * Tiny ESM runner placed inside the disposable box directory. Reads the random marker from stdin
 * before importing `./workflow.ts` so untrusted workflow code cannot read the marker from disk,
 * argv, or env, nor tamper with the bound stdout/JSON references.
 */
const READ_ENTRY_MJS = `import { readFileSync, writeSync } from "node:fs";
const marker = readFileSync(0, "utf8").trim();
const stringify = JSON.stringify;
const byteLength = Buffer.byteLength;
const bytesOf = Buffer.from.bind(Buffer);
const pause = Atomics.wait.bind(Atomics, new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
const hasOwn = Object.hasOwn;
const writeErr = (msg) => writeSync(2, msg + "\\n");
try {
  const mod = await import("./workflow.ts");
  if (!hasOwn(mod, "default") || mod.default === undefined) {
    writeErr("default export がありません（export default workflow({ ... }) を書いてください）");
    process.exit(2);
  }
  let json;
  try {
    json = stringify(mod.default);
  } catch (err) {
    writeErr("default export を JSON に変換できません: " + (err instanceof Error ? err.message : String(err)));
    process.exit(3);
  }
  if (typeof json !== "string") {
    writeErr("default export を JSON に変換できません（オブジェクトを返してください）");
    process.exit(3);
  }
  if (byteLength(json, "utf8") > ${MAX_MARKER_LINE_BYTES}) {
    writeErr("default export の JSON が上限（256 KiB）を超えています");
    process.exit(4);
  }
  // A file that logged anything has left stdout non-blocking: a full pipe is then an EAGAIN.
  const line = bytesOf("\\n" + marker + json + "\\n");
  for (let at = 0; at < line.length; ) {
    try {
      at += writeSync(1, line, at);
    } catch (err) {
      if (err?.code !== "EAGAIN") throw err;
      pause();
    }
  }
} catch (err) {
  writeErr(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
}
`;

interface ReadWorkflowResult {
  readonly recipe: Recipe;
  readonly source: string;
  readonly digest: string;
}

const readTsSource = (file: string): Effect.Effect<string, CliError.UserError> =>
  Effect.gen(function* () {
    if (!file.endsWith(".ts")) {
      return yield* refuse(`工程ファイルは .ts ファイルを指定してください: ${inline(file)}`);
    }
    const bytes = yield* Effect.try({
      try: () => {
        const fd = openSync(
          file,
          constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
        );
        try {
          const st = fstatSync(fd);
          if (!st.isFile()) throw new Error("普通のファイルではありません");
          if (st.size > MAX_TS_BYTES) {
            throw new Error(`サイズが上限（128 KiB）を超えています（${st.size} バイト）`);
          }
          return readFileSync(fd);
        } finally {
          closeSync(fd);
        }
      },
      catch: (error) =>
        refuse(
          `工程ファイル ${inline(file)} を読めません（symlink やディレクトリは不可）: ${messageOf(error)}`,
          error,
        ),
    });
    if (!isUtf8(bytes)) {
      return yield* refuse(`工程ファイル ${inline(file)} が正しい UTF-8 ではありません`);
    }
    return bytes.toString("utf8");
  });

const sanitizeErrorTail = (lines: ReadonlyArray<string>): string => {
  const cleaned = lines
    .slice(-MAX_ERROR_LINES)
    .map((line) => {
      const redacted = redactStrings(line, []);
      const safe = unhidden(redacted);
      return safe.length > MAX_ERROR_LINE_CHARS ? `${safe.slice(0, MAX_ERROR_LINE_CHARS)}…` : safe;
    })
    .filter((line) => line.length > 0);
  return cleaned.length === 0 ? "" : `\n--- エラー出力（末尾最大 20 行）---\n${cleaned.join("\n")}`;
};

const makeLineCollector = (onLine: (line: string, lineBytes: number) => void) => {
  let carry = Buffer.alloc(0);
  const push = (chunk: Uint8Array) => {
    const buf = carry.length === 0 ? Buffer.from(chunk) : Buffer.concat([carry, chunk]);
    let start = 0;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 0x0a) {
        const slice = buf.subarray(start, i);
        const trimmed =
          slice.length > 0 && slice[slice.length - 1] === 0x0d
            ? slice.subarray(0, slice.length - 1)
            : slice;
        onLine(trimmed.toString("utf8"), trimmed.length);
        start = i + 1;
      }
    }
    const rest = buf.subarray(start);
    // Keep carry bounded if a hostile process writes a huge line without newlines.
    carry =
      rest.length > MAX_MARKER_LINE_BYTES + 256
        ? Buffer.from(rest.subarray(0, MAX_MARKER_LINE_BYTES + 256))
        : Buffer.from(rest);
  };
  const flush = () => {
    if (carry.length > 0) {
      onLine(carry.toString("utf8"), carry.length);
      carry = Buffer.alloc(0);
    }
  };
  return { push, flush };
};

/**
 * A Linux box runs as another user: its group, which has no one else in it, may read the files and
 * pass through the folder, not list it. The folder last: until then nobody else gets to them.
 */
const letBoxRead = (dir: string) => {
  const gid = sharedGid();
  if (gid === undefined) return;
  for (const [path, mode] of [
    ...readdirSync(dir).map((name) => [join(dir, name), 0o440] as const),
    [dir, 0o710] as const,
  ]) {
    chownSync(path, -1, gid);
    chmodSync(path, mode);
  }
};

const runWithDriver = (
  driver: SandboxDriver["Service"],
  file: string,
  source: string,
): Effect.Effect<ReadWorkflowResult, CliError.UserError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const preparing = <A>(make: () => A) =>
        Effect.try({
          try: make,
          catch: (error) =>
            refuse(`工程ファイルの読み込み準備に失敗しました: ${messageOf(error)}`, error),
        });
      // The folder alone: it is removed as well where what goes in it cannot be made.
      const made = yield* Effect.acquireRelease(
        preparing(() => mkdtempSync(join(tmpdir(), "fcktory-wf-"))),
        (dir) =>
          Effect.sync(() => {
            try {
              rmSync(dir, { recursive: true, force: true });
            } catch {
              // Best-effort cleanup of disposable temp dir.
            }
          }),
      );
      const workDir = yield* preparing(() => {
        const dir = realpathSync.native(made);
        chmodSync(dir, 0o700);
        const kitText = readFileSync(KIT_SOURCE, "utf8");
        writeFileSync(join(dir, "package.json"), '{"type":"module"}\n', { mode: 0o400 });
        writeFileSync(join(dir, "fcktory.ts"), kitText, { mode: 0o400 });
        writeFileSync(join(dir, "workflow.ts"), source, { mode: 0o400 });
        writeFileSync(join(dir, "read.mjs"), READ_ENTRY_MJS, { mode: 0o400 });
        if (driver.name === "linux-bwrap") letBoxRead(dir);
        return dir;
      });

      const marker = `FCK_WF_${randomBytes(16).toString("hex")}:`;
      const markerByteLen = Buffer.byteLength(marker, "utf8");
      const nodePath = driver.boxTools.node;
      let nodeMounts: ReadonlyArray<string> = [];
      if (driver.name === "mac-seatbelt") {
        const doHomeRaw = yield* resolveDoHome();
        const canon = (path: string) =>
          canonicalizeWithMissingTail(path, (p) => realpathSync.native(p));
        const resolved = resolveMacNodeMountDirs({
          nodePath: canon(nodePath),
          homeDir: canon(homedir()),
          doHome: canon(doHomeRaw),
        });
        if (!resolved.ok) return yield* refuse(resolved.reason);
        nodeMounts = resolved.dirs;
      }
      const mountDirs = orderMounts([...nodeMounts, workDir]);

      const box = yield* driver
        .open({
          id: `wf-read-${randomBytes(6).toString("hex")}`,
          argv: [nodePath, "--max-old-space-size=128", join(workDir, "read.mjs")],
          cwd: workDir,
          mounts: mountDirs.map((path) => ({ host: path, box: path, mode: "ro" as const })),
          hide: [],
          env: {
            PATH: `${dirname(nodePath)}:/usr/bin:/bin`,
            HOME: "/tmp",
            LANG: "C.UTF-8",
          },
          network: { kind: "none" },
          limits: {
            memoryMaxBytes: MEMORY_MAX_BYTES,
            tasksMax: TASKS_MAX,
            cpuQuotaPercent: 100,
            runtimeMaxSec: RUNTIME_MAX_SEC,
          },
        })
        .pipe(
          Effect.mapError((error) => refuse(`箱の起動に失敗しました: ${messageOf(error)}`, error)),
        );

      yield* box
        .writeStdin(Buffer.from(`${marker}\n`, "utf8"))
        .pipe(
          Effect.mapError((error) =>
            refuse(`箱への入力に失敗しました: ${messageOf(error)}`, error),
          ),
        );
      yield* box.closeStdin;

      let totalBytes = 0;
      let overflow = false;
      let markerTooLarge = false;
      const markerPayloads: Array<string> = [];
      const stdoutTail: Array<string> = [];
      const stderrTail: Array<string> = [];

      const pushTail = (tail: Array<string>, line: string) => {
        if (line.length === 0) return;
        tail.push(line.slice(0, MAX_ERROR_LINE_CHARS * 2));
        if (tail.length > MAX_ERROR_LINES) tail.shift();
      };

      const outCollector = makeLineCollector((line, lineBytes) => {
        if (line.startsWith(marker)) {
          const payloadBytes = lineBytes - markerByteLen;
          if (payloadBytes > MAX_MARKER_LINE_BYTES) {
            markerTooLarge = true;
          } else {
            markerPayloads.push(line.slice(marker.length));
          }
        } else {
          pushTail(stdoutTail, line);
        }
      });
      const errCollector = makeLineCollector((line) => pushTail(stderrTail, line));

      const onChunk = (collector: ReturnType<typeof makeLineCollector>) => (chunk: Uint8Array) =>
        Effect.gen(function* () {
          totalBytes += chunk.length;
          if (totalBytes > MAX_TOTAL_OUTPUT_BYTES) {
            if (!overflow) {
              overflow = true;
              yield* Effect.ignore(box.terminate(500));
            }
            return;
          }
          collector.push(chunk);
        });

      const outFiber = yield* Effect.forkScoped(
        Stream.runForEach(box.stdout, onChunk(outCollector)),
      );
      const errFiber = yield* Effect.forkScoped(
        Stream.runForEach(box.stderr, onChunk(errCollector)),
      );

      const exit = yield* box.exit.pipe(
        Effect.mapError((error) =>
          refuse(`箱の終了待機に失敗しました: ${messageOf(error)}`, error),
        ),
      );

      const drained = yield* Effect.forEach([outFiber, errFiber], (f) => Fiber.join(f)).pipe(
        Effect.timeoutOrElse({
          duration: DRAIN_MS,
          orElse: () => Effect.fail("drain_timeout" as const),
        }),
        Effect.result,
      );
      outCollector.flush();
      errCollector.flush();

      const errorTail = sanitizeErrorTail(stderrTail.length > 0 ? stderrTail : stdoutTail);

      if (overflow) {
        return yield* refuse(
          `工程ファイル ${inline(file)} の出力が上限（1 MiB）を超えたため中止しました${errorTail}`,
        );
      }
      if (drained._tag === "Failure") {
        yield* Effect.ignore(box.terminate(500));
        return yield* refuse(
          `工程ファイル ${inline(file)} の出力が終了しませんでした（居座るプロセスが残った可能性があります）${errorTail}`,
        );
      }
      if (exit.reason === "timeout") {
        return yield* refuse(
          `工程ファイル ${inline(file)} の読み込みが時間切れ（${RUNTIME_MAX_SEC} 秒）になりました${errorTail}`,
        );
      }
      if (exit.reason === "oom") {
        return yield* refuse(
          `工程ファイル ${inline(file)} の読み込みがメモリ上限を超えました${errorTail}`,
        );
      }
      if (exit.reason !== "exited" || exit.code !== 0) {
        const detail =
          exit.reason === "exited" ? `終了コード ${exit.code}` : `終了理由 ${exit.reason}`;
        return yield* refuse(
          `工程ファイル ${inline(file)} の読み込みに失敗しました（${detail}）${errorTail}`,
        );
      }
      if (markerTooLarge) {
        return yield* refuse(`工程ファイル ${inline(file)} の出力が上限（256 KiB）を超えています`);
      }
      if (markerPayloads.length === 0) {
        return yield* refuse(
          `工程ファイル ${inline(file)} から有効な工程データを受け取れませんでした（default export を確認してください）${errorTail}`,
        );
      }
      if (markerPayloads.length > 1) {
        return yield* refuse(
          `工程ファイル ${inline(file)} の出力に印の行が複数（${markerPayloads.length} 行）ありました`,
        );
      }

      const parsed = yield* Effect.try({
        try: () => JSON.parse(markerPayloads[0]!) as unknown,
        catch: (error) =>
          refuse(
            `工程ファイル ${inline(file)} の出力を JSON として読めません: ${messageOf(error)}`,
            error,
          ),
      });
      const recipe = yield* decodeRecipe(parsed, file);
      return { recipe, source, digest: recipeDigest(recipe) };
    }),
  );

/**
 * Reads and validates a workflow `.ts` file inside an isolated read-only, network-free sandbox
 * box. Uses an ambient `SandboxDriver` if provided (e.g. in unit tests), or the platform driver.
 */
export const readWorkflowFile = (
  file: string,
): Effect.Effect<ReadWorkflowResult, CliError.UserError> =>
  Effect.gen(function* () {
    const source = yield* readTsSource(file);
    const ambient = Option.getOrUndefined(yield* Effect.serviceOption(SandboxDriver));
    if (ambient !== undefined) {
      return yield* runWithDriver(ambient, file, source);
    }
    const options = { controllerId: `do-wf-${randomBytes(4).toString("hex")}`, leaseless: true };
    const driverLayer =
      process.platform === "darwin"
        ? macSeatbeltDriver(options)
        : process.platform === "linux"
          ? linuxBwrapDriver(options)
          : yield* refuse(`no sandbox driver for ${process.platform}`);
    return yield* Effect.scoped(
      SandboxDriver.use((driver) => runWithDriver(driver, file, source)).pipe(
        Effect.provide(driverLayer),
        Effect.mapError((error) =>
          error._tag === "SandboxError"
            ? refuse(`箱の用意に失敗しました: ${error.message}`, error)
            : error,
        ),
      ),
    );
  });
