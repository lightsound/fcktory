import { spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";

export type Outcome =
  | { readonly ok: true; readonly detail: string }
  | { readonly ok: false; readonly detail: string };

export interface Run {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error: string | undefined;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOutputFiles {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error: string | undefined;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly readTail: (maxBytes?: number) => Run;
}

export const USAGE =
  "usage: node scripts/verify.ts [fast | diff [--base <ref>] | nightly [--base <ref>] | cold [--strict-core]]";

type VerifyCommand =
  | { readonly kind: "default" }
  | { readonly kind: "fast" }
  | { readonly kind: "diff"; readonly base: string | undefined }
  | { readonly kind: "nightly"; readonly base: string | undefined }
  | {
      readonly kind: "cold";
      readonly inWorktree: boolean;
      readonly strictCore: boolean;
    };

const optionalBase = (rest: ReadonlyArray<string>): { readonly ref?: string } | undefined => {
  if (rest.length === 0) return {};
  if (rest.length === 2 && rest[0] === "--base" && rest[1] !== undefined && rest[1].length > 0) {
    return { ref: rest[1] };
  }
  return undefined;
};

export const parseVerifyArgs = (args: ReadonlyArray<string>): VerifyCommand | undefined => {
  const [mode, ...rest] = args;
  if (mode === undefined) return { kind: "default" };
  if (mode === "fast" && rest.length === 0) return { kind: "fast" };
  if (mode === "diff" || mode === "nightly") {
    const option = optionalBase(rest);
    if (option === undefined) return undefined;
    return { kind: mode, base: option.ref };
  }
  if (mode === "cold") {
    let inWorktree = false;
    let strictCore = false;
    for (const arg of rest) {
      if (arg === "--in-worktree") {
        if (inWorktree) return undefined;
        inWorktree = true;
      } else if (arg === "--strict-core") {
        if (strictCore) return undefined;
        strictCore = true;
      } else {
        return undefined;
      }
    }
    return { kind: "cold", inWorktree, strictCore };
  }
  return undefined;
};

export const formatSpawnError = (error: Error | undefined): string | undefined => {
  if (error === undefined) return undefined;
  const code = (error as NodeJS.ErrnoException).code;
  return code !== undefined && !error.message.includes(code)
    ? `${code}: ${error.message}`
    : error.message;
};

export const runErrorDetail = (
  run: Pick<Run, "error" | "signal">,
  command: string,
): string | undefined => {
  if (run.error !== undefined) return `${command} failed to execute: ${run.error}`;
  if (run.signal !== null) return `${command} terminated by signal ${run.signal}`;
  return undefined;
};

/**
 * Formats the tail of a command's stdout/stderr while always preserving `run.error` and `run.signal`
 * even when output exceeds `lines`.
 */
export const tailRun = (run: Run, lines = 15): string => {
  const meta = [run.error, run.signal !== null ? `signal=${run.signal}` : undefined].filter(
    (part): part is string => part !== undefined && part.length > 0,
  );
  const output = [run.stdout, run.stderr]
    .filter((part) => part.length > 0)
    .join("\n")
    .trim();
  const tailLines = output.length > 0 ? output.split("\n").slice(-lines) : [];
  return [...meta, ...tailLines].join("\n");
};

const DEFAULT_TAIL_BYTES = 64 * 1024;

/**
 * Reads at most `maxBytes` from the end of a file without ever loading the entire file into a JS
 * string (avoiding `ERR_STRING_TOO_LONG` on >512 MiB outputs), skipping any split leading UTF-8
 * continuation bytes.
 */
export const readFileTail = (path: string, maxBytes = DEFAULT_TAIL_BYTES): string => {
  if (!existsSync(path) || maxBytes <= 0) return "";
  const size = statSync(path).size;
  if (size === 0) return "";
  const toRead = Math.min(size, maxBytes);
  const start = size - toRead;
  const buffer = Buffer.allocUnsafe(toRead);
  const fd = openSync(path, "r");
  let bytesRead = 0;
  try {
    while (bytesRead < toRead) {
      const n = readSync(fd, buffer, bytesRead, toRead - bytesRead, start + bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
  } finally {
    closeSync(fd);
  }
  let offset = 0;
  if (start > 0) {
    while (offset < bytesRead && offset < 3 && (buffer[offset]! & 0xc0) === 0x80) {
      offset += 1;
    }
  }
  return buffer.subarray(offset, bytesRead).toString("utf8");
};

/**
 * How to start the mutator, past pnpm's launcher in `node_modules/.bin`: that sets NODE_PATH to every
 * package pnpm hoists out of sight, where the mutator finds another package's TypeScript 6 and checks
 * each mutant's types with it. Without it, it takes the `tsrs` that `vp check` uses: the same
 * verdicts, 14 times as fast.
 */
export const mutatorCommand = (
  root: string,
  env: NodeJS.ProcessEnv,
): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
} => ({
  command: process.execPath,
  args: [join(root, "node_modules/@mizchi/mutator/dist/cli.js")],
  env: { ...env, NODE_PATH: undefined },
});

/**
 * Runs a subprocess with stdout and stderr redirected to temporary files rather than pipes.
 * Keeps the output files alive for the duration of `use` so callers can stream-parse arbitrarily
 * large stdout (>512 MiB) without hitting `maxBuffer`, pipe truncation, or `ERR_STRING_TOO_LONG`.
 */
export const withCommandOutputFiles = <A>(
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv },
  use: (files: CommandOutputFiles) => A,
): A => {
  const dir = mkdtempSync(join(tmpdir(), "fcktory-cmd-"));
  const stdoutPath = join(dir, "stdout.txt");
  const stderrPath = join(dir, "stderr.txt");
  let outFd: number | undefined;
  let errFd: number | undefined;
  try {
    outFd = openSync(stdoutPath, "w");
    errFd = openSync(stderrPath, "w");
    const result = spawnSync(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", outFd, errFd],
    });
    closeSync(outFd);
    outFd = undefined;
    closeSync(errFd);
    errFd = undefined;
    const error = formatSpawnError(result.error);
    return use({
      status: result.status,
      signal: result.signal,
      error,
      stdoutPath,
      stderrPath,
      readTail: (maxBytes = DEFAULT_TAIL_BYTES) => ({
        status: result.status,
        signal: result.signal,
        error,
        stdout: readFileTail(stdoutPath, maxBytes),
        stderr: readFileTail(stderrPath, maxBytes),
      }),
    });
  } finally {
    if (outFd !== undefined) closeSync(outFd);
    if (errFd !== undefined) closeSync(errFd);
    rmSync(dir, { recursive: true, force: true });
  }
};

interface AgentGap {
  readonly key?: string;
  readonly file: string;
  readonly line: number;
  readonly gap: string;
}

export interface AgentReport {
  readonly version?: number;
  readonly scope: string;
  readonly score?: number | null;
  readonly counts: Readonly<Record<string, number>>;
  readonly gaps: ReadonlyArray<AgentGap>;
  readonly warnings: ReadonlyArray<unknown>;
}

type ParseAgentResult =
  | { readonly ok: true; readonly report: AgentReport; readonly rawJson: string }
  | { readonly ok: false; readonly reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAgentReport = (value: unknown): value is AgentReport => {
  if (!isRecord(value)) return false;
  if (typeof value.scope !== "string") return false;
  if (!isRecord(value.counts)) return false;
  for (const count of Object.values(value.counts)) {
    if (typeof count !== "number") return false;
  }
  return Array.isArray(value.gaps) && Array.isArray(value.warnings);
};

interface ByteSource {
  readonly size: number;
  readonly readAt: (offset: number, target: Buffer) => number;
}

const SKIP_KEYS = new Set(["selectionReasons"]);
const AGENT_MARKER_KEYS = new Set([
  "version",
  "shard",
  "estimate",
  "scope",
  "counts",
  "gaps",
  "warnings",
]);
const MAX_CAPTURED_OBJECT_BYTES = 128 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const MAX_PRIMITIVE_BYTES = 1024;
const MAX_JSON_DEPTH = 16_384;
const MAX_DEAD_STARTS = 262_144;
const MIN_FALLBACK_BACKTRACK_BYTES = 16 * 1024 * 1024;

const isJsonDelimiter = (b: number): boolean =>
  b === -1 ||
  b === 0x20 ||
  b === 0x09 ||
  b === 0x0a ||
  b === 0x0d ||
  b === 0x2c ||
  b === 0x7d ||
  b === 0x5d;

const isHexDigit = (b: number): boolean =>
  (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);

const isValidJsonEscape = (b: number): boolean =>
  b === 0x22 ||
  b === 0x5c ||
  b === 0x2f ||
  b === 0x62 ||
  b === 0x66 ||
  b === 0x6e ||
  b === 0x72 ||
  b === 0x74 ||
  b === 0x75;

const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const JSON_NUMBER_PREFIX_RE =
  /^-?(?:(?:0|[1-9]\d*)(?:\.(?:\d+(?:[eE][+-]?\d*)?)?|[eE][+-]?\d*)?)?$/;

const EXPECT_VALUE = 0;
const EXPECT_ARRAY_FIRST_OR_END = 1;
const EXPECT_OBJECT_KEY_OR_END = 2;
const EXPECT_OBJECT_KEY = 3;
const EXPECT_OBJECT_COLON = 4;
const EXPECT_AFTER_VALUE = 5;

class ByteCursor {
  private readonly source: ByteSource;
  private readonly buf: Buffer;
  private bufStart = 0;
  private bufLen = 0;
  public pos = 0;

  private capturing = false;
  private captureOverflowed = false;
  private captureLimit = 0;
  private captureBytes = 0;
  private captureChunks: Array<Buffer> = [];
  private captureBufStart = 0;

  public constructor(source: ByteSource, chunkSize: number) {
    this.source = source;
    this.buf = Buffer.allocUnsafe(Math.max(256, chunkSize));
  }

  public get size(): number {
    return this.source.size;
  }

  private flushCapture(localEnd: number): void {
    if (!this.capturing) return;
    const len = localEnd - this.captureBufStart;
    if (len <= 0) return;
    if (this.captureBytes + len > this.captureLimit) {
      this.capturing = false;
      this.captureOverflowed = true;
      this.captureChunks.length = 0;
      this.captureBytes = 0;
      return;
    }
    this.captureChunks.push(Buffer.from(this.buf.subarray(this.captureBufStart, localEnd)));
    this.captureBytes += len;
    this.captureBufStart = localEnd;
  }

  private beginCapture(maxBytes: number): void {
    this.ensureAvailable();
    this.capturing = true;
    this.captureOverflowed = false;
    this.captureLimit = Math.max(0, maxBytes);
    this.captureBytes = 0;
    this.captureChunks = [];
    this.captureBufStart = this.pos - this.bufStart;
  }

  private endCapture():
    | { readonly overflowed: true; readonly bytes: 0 }
    | { readonly overflowed: false; readonly text: string; readonly bytes: number } {
    if (this.capturing) {
      this.flushCapture(this.pos - this.bufStart);
      this.capturing = false;
    }
    if (this.captureOverflowed) {
      this.captureOverflowed = false;
      this.captureChunks.length = 0;
      this.captureBytes = 0;
      return { overflowed: true, bytes: 0 };
    }
    const text = Buffer.concat(this.captureChunks, this.captureBytes).toString("utf8");
    const bytes = this.captureBytes;
    this.captureChunks.length = 0;
    this.captureBytes = 0;
    return { overflowed: false, text, bytes };
  }

  private abortCapture(): void {
    this.capturing = false;
    this.captureOverflowed = false;
    this.captureChunks.length = 0;
    this.captureBytes = 0;
    this.captureBufStart = 0;
  }

  private refill(): boolean {
    if (this.capturing) {
      this.flushCapture(this.pos - this.bufStart);
    }
    if (this.pos >= this.source.size) {
      this.bufStart = this.pos;
      this.bufLen = 0;
      this.captureBufStart = 0;
      return false;
    }
    this.bufStart = this.pos;
    this.bufLen = this.source.readAt(this.pos, this.buf);
    this.captureBufStart = 0;
    return this.bufLen > 0;
  }

  private ensureAvailable(): boolean {
    if (this.pos >= this.bufStart && this.pos < this.bufStart + this.bufLen) return true;
    return this.refill();
  }

  public seek(offset: number): void {
    this.abortCapture();
    this.pos = Math.max(0, Math.min(offset, this.source.size));
  }

  public peek(): number {
    if (!this.ensureAvailable()) return -1;
    return this.buf[this.pos - this.bufStart]!;
  }

  public next(): number {
    if (!this.ensureAvailable()) return -1;
    const byte = this.buf[this.pos - this.bufStart]!;
    this.pos += 1;
    return byte;
  }

  public findNextByte(target: number): boolean {
    while (this.ensureAvailable()) {
      const localStart = this.pos - this.bufStart;
      const idx = this.buf.indexOf(target, localStart);
      if (idx !== -1 && idx < this.bufLen) {
        this.pos = this.bufStart + idx;
        return true;
      }
      this.pos = this.bufStart + this.bufLen;
    }
    return false;
  }

  public skipWhitespace(): void {
    while (this.ensureAvailable()) {
      let local = this.pos - this.bufStart;
      while (local < this.bufLen) {
        const b = this.buf[local]!;
        if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
          this.pos = this.bufStart + local;
          return;
        }
        local += 1;
      }
      this.pos = this.bufStart + this.bufLen;
    }
  }

  private consumeJsonString():
    | { readonly kind: "ok" }
    | { readonly kind: "unterminated" }
    | { readonly kind: "invalid"; readonly reason: string } {
    if (this.peek() !== 0x22) {
      return { kind: "invalid", reason: "expected JSON string" };
    }
    let started = false;
    let escaped = false;
    let unicodeRemaining = 0;

    while (this.ensureAvailable()) {
      let local = this.pos - this.bufStart;
      if (!started) {
        started = true;
        local += 1;
      }
      while (local < this.bufLen) {
        const b = this.buf[local]!;
        if (unicodeRemaining > 0) {
          if (!isHexDigit(b)) {
            this.pos = this.bufStart + local;
            return { kind: "invalid", reason: "invalid unicode escape in JSON string" };
          }
          unicodeRemaining -= 1;
        } else if (escaped) {
          if (!isValidJsonEscape(b)) {
            this.pos = this.bufStart + local;
            return { kind: "invalid", reason: "invalid escape sequence in JSON string" };
          }
          escaped = false;
          if (b === 0x75) unicodeRemaining = 4;
        } else if (b === 0x5c) {
          escaped = true;
        } else if (b === 0x22) {
          this.pos = this.bufStart + local + 1;
          return { kind: "ok" };
        } else if (b < 0x20) {
          this.pos = this.bufStart + local;
          return { kind: "invalid", reason: "unescaped control character in JSON string" };
        }
        local += 1;
      }
      this.pos = this.bufStart + this.bufLen;
    }
    return { kind: "unterminated" };
  }

  private consumeJsonPrimitive():
    | { readonly kind: "ok"; readonly text: string }
    | { readonly kind: "unterminated" }
    | { readonly kind: "invalid"; readonly reason: string } {
    const bytes: Array<number> = [];
    while (true) {
      const b = this.peek();
      if (isJsonDelimiter(b)) break;
      if (bytes.length >= MAX_PRIMITIVE_BYTES) {
        return { kind: "invalid", reason: "invalid JSON primitive literal" };
      }
      bytes.push(this.next());
    }
    if (bytes.length === 0) return { kind: "invalid", reason: "unexpected token in JSON value" };
    const text = Buffer.from(bytes).toString("utf8");
    if (text === "true" || text === "false" || text === "null" || JSON_NUMBER_RE.test(text)) {
      return { kind: "ok", text };
    }
    if (
      this.peek() === -1 &&
      ("true".startsWith(text) ||
        "false".startsWith(text) ||
        "null".startsWith(text) ||
        JSON_NUMBER_PREFIX_RE.test(text))
    ) {
      return { kind: "unterminated" };
    }
    return { kind: "invalid", reason: `invalid JSON literal "${text.slice(0, 24)}"` };
  }

  public scanJsonString(
    capture: boolean,
    maxCaptureBytes: number,
  ):
    | {
        readonly kind: "ok";
        readonly text?: string;
        readonly bytes: number;
        readonly overflowed: boolean;
      }
    | { readonly kind: "unterminated" }
    | { readonly kind: "invalid"; readonly reason: string } {
    if (capture) this.beginCapture(maxCaptureBytes);
    const res = this.consumeJsonString();
    if (res.kind !== "ok") {
      if (capture) this.abortCapture();
      return res;
    }
    if (!capture) return { kind: "ok", bytes: 0, overflowed: false };
    const captured = this.endCapture();
    if (captured.overflowed) return { kind: "ok", bytes: 0, overflowed: true };
    return { kind: "ok", text: captured.text, bytes: captured.bytes, overflowed: false };
  }

  public scanJsonPrimitive():
    | { readonly kind: "ok"; readonly text: string }
    | { readonly kind: "unterminated" }
    | { readonly kind: "invalid"; readonly reason: string } {
    return this.consumeJsonPrimitive();
  }

  /**
   * Strictly validates and scans a JSON container (`{...}` or `[...]`) without recursion.
   * When `capture` is false (or once `maxCaptureBytes` is exceeded), zero memory is retained while
   * continuing strict validation so multi-hundred-MB fields like `selectionReasons` skip in O(1)
   * memory and malformed leading logs fail immediately on their first invalid token.
   */
  public scanStrictContainer(
    capture: boolean,
    maxCaptureBytes: number,
    openObjectPositions: Array<number>,
  ):
    | {
        readonly kind: "ok";
        readonly text?: string;
        readonly bytes: number;
        readonly overflowed: boolean;
      }
    | { readonly kind: "unterminated" }
    | { readonly kind: "depthExceeded"; readonly reason: string }
    | { readonly kind: "invalid"; readonly reason: string } {
    const first = this.peek();
    if (first !== 0x7b && first !== 0x5b) {
      return { kind: "invalid", reason: "expected '{' or '['" };
    }
    if (capture) this.beginCapture(maxCaptureBytes);

    const frames: Array<number> = [];
    let state: number;
    if (first === 0x7b) {
      openObjectPositions.push(this.pos);
      frames.push(1);
      state = EXPECT_OBJECT_KEY_OR_END;
    } else {
      frames.push(0);
      state = EXPECT_ARRAY_FIRST_OR_END;
    }
    this.next();

    const fail = <T extends { readonly kind: string }>(result: T): T => {
      if (capture) this.abortCapture();
      return result;
    };

    while (true) {
      this.skipWhitespace();
      const b = this.peek();
      if (b === -1) return fail({ kind: "unterminated" });

      if (state === EXPECT_OBJECT_KEY_OR_END) {
        if (b === 0x7d) {
          this.next();
          frames.pop();
          openObjectPositions.pop();
          if (frames.length === 0) break;
          state = EXPECT_AFTER_VALUE;
          continue;
        }
        if (b !== 0x22) return fail({ kind: "invalid", reason: "expected property name" });
        const str = this.consumeJsonString();
        if (str.kind !== "ok") return fail(str);
        state = EXPECT_OBJECT_COLON;
        continue;
      }

      if (state === EXPECT_OBJECT_KEY) {
        if (b !== 0x22) return fail({ kind: "invalid", reason: "expected property name" });
        const str = this.consumeJsonString();
        if (str.kind !== "ok") return fail(str);
        state = EXPECT_OBJECT_COLON;
        continue;
      }

      if (state === EXPECT_OBJECT_COLON) {
        if (b !== 0x3a) return fail({ kind: "invalid", reason: "expected ':'" });
        this.next();
        state = EXPECT_VALUE;
        continue;
      }

      if (state === EXPECT_ARRAY_FIRST_OR_END) {
        if (b === 0x5d) {
          this.next();
          frames.pop();
          if (frames.length === 0) break;
          state = EXPECT_AFTER_VALUE;
          continue;
        }
        state = EXPECT_VALUE;
      }

      if (state === EXPECT_VALUE) {
        if (b === 0x7b) {
          if (frames.length >= MAX_JSON_DEPTH) {
            return fail({ kind: "depthExceeded", reason: "JSON nesting depth exceeded" });
          }
          openObjectPositions.push(this.pos);
          frames.push(1);
          this.next();
          state = EXPECT_OBJECT_KEY_OR_END;
          continue;
        }
        if (b === 0x5b) {
          if (frames.length >= MAX_JSON_DEPTH) {
            return fail({ kind: "depthExceeded", reason: "JSON nesting depth exceeded" });
          }
          frames.push(0);
          this.next();
          state = EXPECT_ARRAY_FIRST_OR_END;
          continue;
        }
        if (b === 0x22) {
          const str = this.consumeJsonString();
          if (str.kind !== "ok") return fail(str);
          state = EXPECT_AFTER_VALUE;
          continue;
        }
        const prim = this.consumeJsonPrimitive();
        if (prim.kind !== "ok") return fail(prim);
        state = EXPECT_AFTER_VALUE;
        continue;
      }

      const inObject = frames[frames.length - 1] === 1;
      if (b === 0x2c) {
        this.next();
        state = inObject ? EXPECT_OBJECT_KEY : EXPECT_VALUE;
        continue;
      }
      if (inObject && b === 0x7d) {
        this.next();
        frames.pop();
        openObjectPositions.pop();
        if (frames.length === 0) break;
        state = EXPECT_AFTER_VALUE;
        continue;
      }
      if (!inObject && b === 0x5d) {
        this.next();
        frames.pop();
        if (frames.length === 0) break;
        state = EXPECT_AFTER_VALUE;
        continue;
      }
      return fail({
        kind: "invalid",
        reason: inObject ? "expected ',' or '}'" : "expected ',' or ']'",
      });
    }

    if (!capture) return { kind: "ok", bytes: 0, overflowed: false };
    const captured = this.endCapture();
    if (captured.overflowed) return { kind: "ok", bytes: 0, overflowed: true };
    return { kind: "ok", text: captured.text, bytes: captured.bytes, overflowed: false };
  }
}

const readJsonValue = (
  cursor: ByteCursor,
  capture: boolean,
  maxCaptureBytes: number,
  openObjectPositions: Array<number>,
):
  | {
      readonly kind: "ok";
      readonly value?: unknown;
      readonly capturedBytes: number;
      readonly overflowed: boolean;
    }
  | { readonly kind: "unterminated" }
  | { readonly kind: "depthExceeded"; readonly reason: string }
  | { readonly kind: "invalid"; readonly reason: string } => {
  const first = cursor.peek();
  if (first === -1) return { kind: "unterminated" };
  if (first === 0x22) {
    const str = cursor.scanJsonString(capture, maxCaptureBytes);
    if (str.kind !== "ok") return str;
    if (!capture || str.overflowed) {
      return { kind: "ok", capturedBytes: 0, overflowed: str.overflowed };
    }
    try {
      return {
        kind: "ok",
        value: JSON.parse(str.text!),
        capturedBytes: str.bytes,
        overflowed: false,
      };
    } catch (error) {
      return { kind: "invalid", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  if (first === 0x7b || first === 0x5b) {
    const container = cursor.scanStrictContainer(capture, maxCaptureBytes, openObjectPositions);
    if (container.kind !== "ok") return container;
    if (!capture || container.overflowed) {
      return { kind: "ok", capturedBytes: 0, overflowed: container.overflowed };
    }
    try {
      return {
        kind: "ok",
        value: JSON.parse(container.text!),
        capturedBytes: container.bytes,
        overflowed: false,
      };
    } catch (error) {
      return { kind: "invalid", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const primitive = cursor.scanJsonPrimitive();
  if (primitive.kind !== "ok") return primitive;
  if (!capture) return { kind: "ok", capturedBytes: 0, overflowed: false };
  if (primitive.text.length > maxCaptureBytes) {
    return { kind: "ok", capturedBytes: 0, overflowed: true };
  }
  try {
    return {
      kind: "ok",
      value: JSON.parse(primitive.text),
      capturedBytes: primitive.text.length,
      overflowed: false,
    };
  } catch (error) {
    return { kind: "invalid", reason: error instanceof Error ? error.message : String(error) };
  }
};

type TopLevelObjectResult =
  | { readonly kind: "object"; readonly value: Record<string, unknown> }
  | {
      readonly kind: "tooLarge";
      readonly reason: string;
      readonly sawAgentKey: boolean;
    }
  | {
      readonly kind: "unterminated";
      readonly sawAgentKey: boolean;
      readonly unclosedObjectPositions: ReadonlyArray<number>;
    }
  | {
      readonly kind: "invalid";
      readonly reason: string;
      readonly sawAgentKey: boolean;
      readonly depthExceeded: boolean;
      readonly unclosedObjectPositions: ReadonlyArray<number>;
    };

const tryParseTopLevelObject = (cursor: ByteCursor): TopLevelObjectResult => {
  const startPos = cursor.pos;
  if (cursor.next() !== 0x7b) {
    return {
      kind: "invalid",
      reason: "expected '{'",
      sawAgentKey: false,
      depthExceeded: false,
      unclosedObjectPositions: [],
    };
  }
  const openObjectPositions: Array<number> = [startPos];
  let captured: Record<string, unknown> = {};
  let remainingCaptureBytes = MAX_CAPTURED_OBJECT_BYTES;
  let captureOverflowed = false;
  let sawAgentKey = false;
  cursor.skipWhitespace();
  if (cursor.peek() === 0x7d) {
    cursor.next();
    return { kind: "object", value: captured };
  }
  if (cursor.peek() === -1) {
    return { kind: "unterminated", sawAgentKey, unclosedObjectPositions: openObjectPositions };
  }

  while (true) {
    if (cursor.peek() !== 0x22) {
      return {
        kind: "invalid",
        reason: "expected property name",
        sawAgentKey,
        depthExceeded: false,
        unclosedObjectPositions: openObjectPositions,
      };
    }
    const keyScan = cursor.scanJsonString(true, MAX_KEY_BYTES);
    if (keyScan.kind === "unterminated") {
      return { kind: "unterminated", sawAgentKey, unclosedObjectPositions: openObjectPositions };
    }
    if (keyScan.kind !== "ok") {
      return {
        kind: "invalid",
        reason: keyScan.reason,
        sawAgentKey,
        depthExceeded: false,
        unclosedObjectPositions: openObjectPositions,
      };
    }
    if (keyScan.overflowed) {
      return {
        kind: "invalid",
        reason: "JSON property name exceeded size limit",
        sawAgentKey,
        depthExceeded: false,
        unclosedObjectPositions: openObjectPositions,
      };
    }
    let key: string;
    try {
      key = JSON.parse(keyScan.text!) as string;
    } catch (error) {
      return {
        kind: "invalid",
        reason: error instanceof Error ? error.message : String(error),
        sawAgentKey,
        depthExceeded: false,
        unclosedObjectPositions: openObjectPositions,
      };
    }

    cursor.skipWhitespace();
    const colon = cursor.peek();
    if (colon === -1) {
      return { kind: "unterminated", sawAgentKey, unclosedObjectPositions: openObjectPositions };
    }
    if (colon !== 0x3a) {
      return {
        kind: "invalid",
        reason: "expected ':'",
        sawAgentKey,
        depthExceeded: false,
        unclosedObjectPositions: openObjectPositions,
      };
    }
    cursor.next();
    cursor.skipWhitespace();

    if (AGENT_MARKER_KEYS.has(key)) sawAgentKey = true;
    const capture = !captureOverflowed && !SKIP_KEYS.has(key);
    const val = readJsonValue(cursor, capture, remainingCaptureBytes, openObjectPositions);
    if (val.kind === "unterminated") {
      return { kind: "unterminated", sawAgentKey, unclosedObjectPositions: openObjectPositions };
    }
    if (val.kind === "depthExceeded") {
      return {
        kind: "invalid",
        reason: val.reason,
        sawAgentKey,
        depthExceeded: true,
        unclosedObjectPositions: [startPos],
      };
    }
    if (val.kind === "invalid") {
      return {
        kind: "invalid",
        reason: val.reason,
        sawAgentKey,
        depthExceeded: false,
        unclosedObjectPositions: openObjectPositions,
      };
    }
    if (val.overflowed) {
      captureOverflowed = true;
      remainingCaptureBytes = 0;
      captured = {};
    } else if (capture) {
      remainingCaptureBytes -= val.capturedBytes;
      Object.defineProperty(captured, key, {
        value: val.value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }

    cursor.skipWhitespace();
    const sep = cursor.peek();
    if (sep === -1) {
      return { kind: "unterminated", sawAgentKey, unclosedObjectPositions: openObjectPositions };
    }
    if (sep === 0x7d) {
      cursor.next();
      if (captureOverflowed) {
        return {
          kind: "tooLarge",
          reason: "captured JSON field exceeded size limit",
          sawAgentKey,
        };
      }
      return { kind: "object", value: captured };
    }
    if (sep !== 0x2c) {
      return {
        kind: "invalid",
        reason: "expected ',' or '}'",
        sawAgentKey,
        depthExceeded: false,
        unclosedObjectPositions: openObjectPositions,
      };
    }
    cursor.next();
    cursor.skipWhitespace();
    if (cursor.peek() === -1) {
      return { kind: "unterminated", sawAgentKey, unclosedObjectPositions: openObjectPositions };
    }
  }
};

const toCanonicalAgentReport = (value: AgentReport): AgentReport => ({
  ...(typeof value.version === "number" ? { version: value.version } : {}),
  scope: value.scope,
  ...(typeof value.score === "number" || value.score === null ? { score: value.score } : {}),
  counts: value.counts,
  gaps: value.gaps,
  warnings: value.warnings,
});

const parseAgentFromSource = (source: ByteSource, chunkSize: number): ParseAgentResult => {
  const cursor = new ByteCursor(source, chunkSize);
  cursor.skipWhitespace();
  if (cursor.peek() === -1) {
    return { ok: false, reason: "no agent JSON output (stdout was empty)" };
  }

  let sawAnyBrace = false;
  let agentTooLargeReason: string | undefined;
  let agentUnterminated = false;
  let agentInvalidReason: string | undefined;
  let anyUnterminated = false;
  let anyTooLargeReason: string | undefined;
  let sawShapeMismatch = false;
  let genericInvalidReason: string | undefined;

  const deadStarts = new Set<number>();
  const maxFallbackBacktrackBytes = Math.max(MIN_FALLBACK_BACKTRACK_BYTES, source.size * 2);
  let fallbackBacktrackedBytes = 0;

  while (cursor.findNextByte(0x7b)) {
    const startPos = cursor.pos;
    if (deadStarts.has(startPos)) {
      cursor.seek(startPos + 1);
      continue;
    }
    sawAnyBrace = true;
    const attempt = tryParseTopLevelObject(cursor);
    if (attempt.kind === "object") {
      if (isAgentReport(attempt.value)) {
        const report = toCanonicalAgentReport(attempt.value);
        return { ok: true, report, rawJson: JSON.stringify(attempt.value, null, 2) };
      }
      sawShapeMismatch = true;
      continue;
    }
    if (attempt.kind === "tooLarge") {
      if (attempt.sawAgentKey) {
        agentTooLargeReason ??= attempt.reason;
      } else {
        anyTooLargeReason ??= attempt.reason;
      }
      continue;
    }

    let overflowedDeadStarts = false;
    for (const pos of attempt.unclosedObjectPositions) {
      if (deadStarts.size < MAX_DEAD_STARTS) {
        deadStarts.add(pos);
      } else {
        overflowedDeadStarts = true;
      }
    }

    if (attempt.kind === "unterminated") {
      if (attempt.sawAgentKey) {
        agentUnterminated = true;
      } else {
        anyUnterminated = true;
      }
    } else if (attempt.sawAgentKey) {
      agentInvalidReason ??= attempt.reason;
    } else {
      genericInvalidReason ??= attempt.reason;
    }

    const rewindDistance = Math.max(0, cursor.pos - (startPos + 1));
    if (overflowedDeadStarts || (attempt.kind === "invalid" && attempt.depthExceeded)) {
      if (fallbackBacktrackedBytes + rewindDistance > maxFallbackBacktrackBytes) {
        break;
      }
      fallbackBacktrackedBytes += rewindDistance;
    }
    cursor.seek(startPos + 1);
  }

  if (!sawAnyBrace) {
    return { ok: false, reason: `no agent JSON output (bytes=${source.size})` };
  }
  const detail =
    agentTooLargeReason ??
    (agentUnterminated ? "unterminated JSON object" : undefined) ??
    agentInvalidReason ??
    (anyUnterminated ? "unterminated JSON object" : undefined) ??
    anyTooLargeReason ??
    (sawShapeMismatch ? "JSON object does not match AgentReport shape" : undefined) ??
    genericInvalidReason ??
    "unterminated JSON object";
  return {
    ok: false,
    reason: `invalid or truncated agent JSON output (bytes=${source.size}, detail=${detail})`,
  };
};

const DEFAULT_STREAM_CHUNK_BYTES = 1024 * 1024;

/**
 * Streams and validates the `mutator --reporter agent` JSON document directly from a file without
 * reading the whole file into a JS string (preventing `ERR_STRING_TOO_LONG` when >512 MiB
 * `selectionReasons` bloat the output).
 */
export const parseAgentReportFile = (
  filePath: string,
  options?: { readonly chunkSize?: number },
): ParseAgentResult => {
  if (!existsSync(filePath)) {
    return { ok: false, reason: "no agent JSON output (stdout was empty)" };
  }
  const size = statSync(filePath).size;
  if (size === 0) {
    return { ok: false, reason: "no agent JSON output (stdout was empty)" };
  }
  const fd = openSync(filePath, "r");
  try {
    const source: ByteSource = {
      size,
      readAt: (offset, target) => readSync(fd, target, 0, target.length, offset),
    };
    return parseAgentFromSource(source, options?.chunkSize ?? DEFAULT_STREAM_CHUNK_BYTES);
  } finally {
    closeSync(fd);
  }
};

/**
 * Extracts and validates the `mutator --reporter agent` JSON document from an in-memory string.
 * Shares the exact same top-level streaming scanner as `parseAgentReportFile`.
 */
export const parseAgentReport = (stdout: string): ParseAgentResult => {
  const buffer = Buffer.from(stdout, "utf8");
  const source: ByteSource = {
    size: buffer.length,
    readAt: (offset, target) => {
      const end = Math.min(buffer.length, offset + target.length);
      return buffer.copy(target, 0, offset, end);
    },
  };
  return parseAgentFromSource(
    source,
    Math.min(DEFAULT_STREAM_CHUNK_BYTES, Math.max(256, buffer.length)),
  );
};

export const MUTATION_STATUSES = [
  "Killed",
  "Timeout",
  "Survived",
  "NoCoverage",
  "Pending",
  "RuntimeError",
  "CompileError",
  "Ignored",
] as const;

type MutationStatus = (typeof MUTATION_STATUSES)[number];
type StatusCounts = Readonly<Record<MutationStatus, number>>;

interface MutationJsonLocation {
  readonly start: { readonly line: number; readonly column: number };
  readonly end?: { readonly line: number; readonly column: number };
}

interface MutationJsonMutant {
  readonly id?: string;
  readonly mutatorName?: string;
  readonly replacement?: string;
  readonly location?: MutationJsonLocation;
  readonly status: string;
  readonly statusReason?: string;
}

interface MutationJsonFile {
  readonly source?: string;
  readonly mutants: ReadonlyArray<MutationJsonMutant>;
}

export interface MutationJsonReport {
  readonly files: Readonly<Record<string, MutationJsonFile>>;
}

interface ListedMutant {
  readonly file: string;
  readonly line: number | undefined;
  readonly column: number | undefined;
  readonly status: string;
  readonly id: string | undefined;
  readonly mutatorName: string | undefined;
  readonly replacement: string | undefined;
  readonly statusReason: string | undefined;
}

interface FileBreakdown {
  readonly file: string;
  readonly counts: StatusCounts;
  readonly total: number;
}

interface PartitionSummary {
  readonly counts: StatusCounts;
  readonly unknownStatuses: Readonly<Record<string, number>>;
  readonly total: number;
  readonly files: ReadonlyArray<FileBreakdown>;
  readonly undetected: ReadonlyArray<ListedMutant>;
  readonly abnormal: ReadonlyArray<ListedMutant>;
}

interface ColdSummary {
  readonly runtimeSourceCount: number;
  readonly missing: ReadonlyArray<string>;
  readonly core: PartitionSummary;
  readonly nonCore: PartitionSummary;
  readonly total: {
    readonly counts: StatusCounts;
    readonly unknownStatuses: Readonly<Record<string, number>>;
    readonly total: number;
  };
}

const emptyCounts = (): Record<MutationStatus, number> => ({
  Killed: 0,
  Timeout: 0,
  Survived: 0,
  NoCoverage: 0,
  Pending: 0,
  RuntimeError: 0,
  CompileError: 0,
  Ignored: 0,
});

const isKnownStatus = (status: string): status is MutationStatus =>
  (MUTATION_STATUSES as ReadonlyArray<string>).includes(status);

const addCounts = (
  target: Record<MutationStatus, number>,
  source: StatusCounts,
): Record<MutationStatus, number> => {
  for (const status of MUTATION_STATUSES) {
    target[status] += source[status];
  }
  return target;
};

const incrementBucket = (bucket: Record<string, number>, key: string, delta: number): void => {
  const next = (Object.hasOwn(bucket, key) ? bucket[key]! : 0) + delta;
  Object.defineProperty(bucket, key, {
    value: next,
    enumerable: true,
    configurable: true,
    writable: true,
  });
};

const mergeUnknownStatuses = (
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): Record<string, number> => {
  const merged: Record<string, number> = {};
  for (const [status, count] of Object.entries(a)) {
    incrementBucket(merged, status, count);
  }
  for (const [status, count] of Object.entries(b)) {
    incrementBucket(merged, status, count);
  }
  return merged;
};

export const inCore = (source: string, globs: ReadonlyArray<string>): boolean =>
  globs.some((glob) => matchesGlob(source, glob));

const stringifyScalar = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return `${value}`;
  }
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") return "<function>";
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(value) ?? "<object>";
    } catch {
      return "<object>";
    }
  }
  return "<unknown>";
};

const normalizeStatus = (value: unknown): string => {
  if (typeof value === "string") return value.length > 0 ? value : "<empty>";
  if (value === undefined) return "<missing>";
  if (value === null) return "<null>";
  return stringifyScalar(value);
};

const optionalText = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return undefined;
  return stringifyScalar(value);
};

const optionalNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const toListedMutant = (file: string, mutant: unknown, status: string): ListedMutant => {
  if (!isRecord(mutant)) {
    return {
      file,
      line: undefined,
      column: undefined,
      status,
      id: undefined,
      mutatorName: undefined,
      replacement: undefined,
      statusReason: undefined,
    };
  }
  const start =
    isRecord(mutant.location) && isRecord(mutant.location.start)
      ? mutant.location.start
      : undefined;
  return {
    file,
    line: optionalNumber(start?.line),
    column: optionalNumber(start?.column),
    status,
    id: optionalText(mutant.id),
    mutatorName: optionalText(mutant.mutatorName),
    replacement: optionalText(mutant.replacement),
    statusReason: optionalText(mutant.statusReason),
  };
};

const sortFilesByUndetected = (files: ReadonlyArray<FileBreakdown>): ReadonlyArray<FileBreakdown> =>
  files.toSorted((a, b) => {
    const diff =
      b.counts.Survived + b.counts.NoCoverage - (a.counts.Survived + a.counts.NoCoverage);
    return diff !== 0 ? diff : a.file.localeCompare(b.file);
  });

const sortListedMutants = (mutants: ReadonlyArray<ListedMutant>): ReadonlyArray<ListedMutant> =>
  mutants.toSorted((a, b) => {
    const fileCmp = a.file.localeCompare(b.file);
    if (fileCmp !== 0) return fileCmp;
    const lineDiff = (a.line ?? 0) - (b.line ?? 0);
    if (lineDiff !== 0) return lineDiff;
    const colDiff = (a.column ?? 0) - (b.column ?? 0);
    if (colDiff !== 0) return colDiff;
    return (a.id ?? "").localeCompare(b.id ?? "");
  });

/** The runtime sources a cold run is to cover: the safety core. */
export const coldSources = (
  runtimeSources: ReadonlyArray<string>,
  globs: ReadonlyArray<string>,
): ReadonlyArray<string> => runtimeSources.filter((source) => inCore(source, globs));

export const summarizeColdReport = (
  report: MutationJsonReport,
  runtimeSources: ReadonlyArray<string>,
  globs: ReadonlyArray<string>,
): ColdSummary => {
  const coreCounts = emptyCounts();
  const nonCoreCounts = emptyCounts();
  const coreUnknown: Record<string, number> = {};
  const nonCoreUnknown: Record<string, number> = {};
  const coreFiles: Array<FileBreakdown> = [];
  const nonCoreFiles: Array<FileBreakdown> = [];
  const coreUndetected: Array<ListedMutant> = [];
  const nonCoreUndetected: Array<ListedMutant> = [];
  const coreAbnormal: Array<ListedMutant> = [];
  const nonCoreAbnormal: Array<ListedMutant> = [];
  let coreTotal = 0;
  let nonCoreTotal = 0;

  for (const [file, entry] of Object.entries(report.files)) {
    const counts = emptyCounts();
    const isCoreFile = inCore(file, globs);
    for (const mutant of entry.mutants) {
      const status = isRecord(mutant) ? normalizeStatus(mutant.status) : "<invalid-mutant>";
      if (isKnownStatus(status)) {
        counts[status] += 1;
        if (status === "Survived" || status === "NoCoverage") {
          (isCoreFile ? coreUndetected : nonCoreUndetected).push(
            toListedMutant(file, mutant, status),
          );
        } else if (status === "RuntimeError" || status === "Pending") {
          (isCoreFile ? coreAbnormal : nonCoreAbnormal).push(toListedMutant(file, mutant, status));
        }
      } else {
        const unknownBucket = isCoreFile ? coreUnknown : nonCoreUnknown;
        incrementBucket(unknownBucket, status, 1);
        (isCoreFile ? coreAbnormal : nonCoreAbnormal).push(toListedMutant(file, mutant, status));
      }
    }
    const breakdown: FileBreakdown = { file, counts, total: entry.mutants.length };
    if (isCoreFile) {
      addCounts(coreCounts, counts);
      coreTotal += entry.mutants.length;
      coreFiles.push(breakdown);
    } else {
      addCounts(nonCoreCounts, counts);
      nonCoreTotal += entry.mutants.length;
      nonCoreFiles.push(breakdown);
    }
  }

  const totalCounts = addCounts(addCounts(emptyCounts(), coreCounts), nonCoreCounts);
  const totalUnknown = mergeUnknownStatuses(coreUnknown, nonCoreUnknown);
  const missing = runtimeSources.filter((source) => !Object.hasOwn(report.files, source));

  return {
    runtimeSourceCount: runtimeSources.length,
    missing,
    core: {
      counts: coreCounts,
      unknownStatuses: coreUnknown,
      total: coreTotal,
      files: sortFilesByUndetected(coreFiles),
      undetected: sortListedMutants(coreUndetected),
      abnormal: sortListedMutants(coreAbnormal),
    },
    nonCore: {
      counts: nonCoreCounts,
      unknownStatuses: nonCoreUnknown,
      total: nonCoreTotal,
      files: sortFilesByUndetected(nonCoreFiles),
      undetected: sortListedMutants(nonCoreUndetected),
      abnormal: sortListedMutants(nonCoreAbnormal),
    },
    total: {
      counts: totalCounts,
      unknownStatuses: totalUnknown,
      total: coreTotal + nonCoreTotal,
    },
  };
};

const formatCountsInline = (counts: StatusCounts): string =>
  MUTATION_STATUSES.map((status) => `${status} ${counts[status]}`).join(", ");

const detectionRateText = (counts: StatusCounts): string => {
  const detected = counts.Killed + counts.Timeout;
  const scored = detected + counts.Survived + counts.NoCoverage;
  return scored === 0
    ? "n/a"
    : `${((detected / scored) * 100).toFixed(1)}% (${detected}/${scored})`;
};

export const evaluateColdSummary = (
  summary: ColdSummary,
  options: {
    readonly strictCore: boolean;
    readonly reportPath: string;
  },
): Outcome => {
  const hardFailures: Array<string> = [];
  const totalCounts = summary.total.counts;
  const killed = totalCounts.Killed + totalCounts.Timeout;
  const unknownEntries = Object.entries(summary.total.unknownStatuses).toSorted(([a], [b]) =>
    a.localeCompare(b),
  );
  if (totalCounts.RuntimeError > 0) hardFailures.push(`RuntimeError ${totalCounts.RuntimeError}`);
  if (totalCounts.Pending > 0) hardFailures.push(`Pending ${totalCounts.Pending}`);
  if (unknownEntries.length > 0) {
    const unknownTotal = unknownEntries.reduce((sum, [, count]) => sum + count, 0);
    hardFailures.push(
      `unknown mutant statuses (${unknownTotal}): ${unknownEntries.map(([status, count]) => `${status} ${count}`).join(", ")}`,
    );
  }
  if (summary.missing.length > 0) {
    hardFailures.push(
      `missing runtime sources (${summary.missing.length}): ${summary.missing.join(", ")}`,
    );
  }
  if (summary.core.files.length === 0) {
    hardFailures.push("no safety-core files matched mutation-core.json");
  }
  if (killed === 0) hardFailures.push("no mutant was killed (Killed + Timeout === 0)");

  const breakdownLine = [
    `core (${summary.core.files.length} files, ${detectionRateText(summary.core.counts)}): ${formatCountsInline(summary.core.counts)}`,
    `non-core (${summary.nonCore.files.length} files, ${detectionRateText(summary.nonCore.counts)}): ${formatCountsInline(summary.nonCore.counts)}`,
    `report: ${options.reportPath}`,
  ].join(" | ");

  if (hardFailures.length > 0) {
    return {
      ok: false,
      detail: `${hardFailures.join("; ")}; ${breakdownLine}`,
    };
  }

  const coreUndetected = summary.core.counts.Survived + summary.core.counts.NoCoverage;
  if (options.strictCore && coreUndetected > 0) {
    return {
      ok: false,
      detail: `--strict-core failed: core Survived ${summary.core.counts.Survived}, NoCoverage ${summary.core.counts.NoCoverage}; ${breakdownLine}`,
    };
  }

  const reviewNote =
    coreUndetected > 0
      ? ` [台帳照合が必要: core Survived ${summary.core.counts.Survived}, NoCoverage ${summary.core.counts.NoCoverage}]`
      : " [core undetected 0]";

  return {
    ok: true,
    detail: `${summary.runtimeSourceCount} runtime sources (the safety core only), ${summary.total.total} mutants${reviewNote}; ${breakdownLine}`,
  };
};

const oneLine = (text: string, max = 80): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const formatFileSection = (heading: string, partition: PartitionSummary): ReadonlyArray<string> => {
  const lines = [`## ${heading}（${partition.files.length} files）`];
  if (partition.files.length === 0) {
    lines.push("  (none)");
    return lines;
  }
  for (const file of partition.files) {
    lines.push(`  ${file.file}: ${formatCountsInline(file.counts)}`);
  }
  return lines;
};

const formatMutantLines = (
  heading: string,
  mutants: ReadonlyArray<ListedMutant>,
): ReadonlyArray<string> => {
  const lines = [`## ${heading}（${mutants.length}）`];
  if (mutants.length === 0) {
    lines.push("  (none)");
    return lines;
  }
  for (const mutant of mutants) {
    const location =
      mutant.line !== undefined
        ? `${mutant.file}:${mutant.line}${mutant.column !== undefined ? `:${mutant.column}` : ""}`
        : mutant.file;
    const parts = [
      `  ${location}`,
      mutant.status.padEnd(12),
      mutant.id !== undefined ? `id=${mutant.id}` : undefined,
      mutant.mutatorName !== undefined ? `mutator=${mutant.mutatorName}` : undefined,
      mutant.replacement !== undefined
        ? `replacement=${JSON.stringify(oneLine(mutant.replacement))}`
        : undefined,
      mutant.statusReason !== undefined ? `reason=${oneLine(mutant.statusReason)}` : undefined,
    ].filter((part): part is string => part !== undefined);
    lines.push(parts.join("  "));
  }
  return lines;
};

export const formatColdReport = (
  summary: ColdSummary,
  meta: {
    readonly timestamp: string;
    readonly head: string;
    readonly strictCore: boolean;
  },
): string => {
  const abnormal = sortListedMutants([...summary.core.abnormal, ...summary.nonCore.abnormal]);
  const lines: Array<string> = [
    `verify cold ${meta.timestamp}`,
    `head ${meta.head}`,
    `mode ${meta.strictCore ? "strict-core" : "core"}`,
    `runtime sources: ${summary.runtimeSourceCount} (missing: ${summary.missing.length})`,
    "",
    `total [${summary.total.total}]: ${formatCountsInline(summary.total.counts)}`,
    `core (安全の中核) [${summary.core.total}, ${detectionRateText(summary.core.counts)}]: ${formatCountsInline(summary.core.counts)}`,
    `non-core (中核の外) [${summary.nonCore.total}, ${detectionRateText(summary.nonCore.counts)}]: ${formatCountsInline(summary.nonCore.counts)}`,
  ];

  if (summary.missing.length > 0) {
    lines.push("", `## missing runtime sources（${summary.missing.length}）`);
    for (const file of summary.missing) lines.push(`  ${file}`);
  }

  lines.push(
    "",
    ...formatFileSection("安全の中核（core）ファイル別内訳", summary.core),
    "",
    ...formatMutantLines("安全の中核（core）生き残り・未カバー一覧", summary.core.undetected),
    "",
    ...formatFileSection("中核の外（non-core）ファイル別内訳", summary.nonCore),
    "",
    ...formatMutantLines("中核の外（non-core）生き残り・未カバー一覧", summary.nonCore.undetected),
  );

  if (abnormal.length > 0) {
    lines.push(
      "",
      ...formatMutantLines(
        "異常終了・未完了・未知ステータス（RuntimeError / Pending / Unknown）一覧",
        abnormal,
      ),
    );
  }

  return `${lines.join("\n")}\n`;
};

/** Removes a stale `.mutator/report/mutation.json` before `mutator` runs so an early failure cannot reuse it. */
export const clearStaleMutationReport = (reportPath: string): void => {
  rmSync(reportPath, { force: true });
};

const COLD_REPORT_PATTERN = /^cold-\d{4}-\d{2}-\d{2}\.txt$/;

export const copyColdReports = (
  worktreeMutatorDir: string,
  rootMutatorDir: string,
): ReadonlyArray<string> => {
  if (!existsSync(worktreeMutatorDir)) return [];
  const names = readdirSync(worktreeMutatorDir)
    .filter((name) => COLD_REPORT_PATTERN.test(name))
    .toSorted();
  if (names.length === 0) return [];
  mkdirSync(rootMutatorDir, { recursive: true });
  for (const name of names) {
    copyFileSync(join(worktreeMutatorDir, name), join(rootMutatorDir, name));
  }
  return names;
};

interface FinalizeColdWorktreeOptions {
  readonly childStatus: number;
  readonly worktreeMutatorDir: string;
  readonly rootMutatorDir: string;
  readonly worktreePath: string;
  readonly cleanup: () => void;
  readonly log: (message: string) => void;
  readonly errorLog: (message: string) => void;
}

interface FinalizeColdWorktreeResult {
  readonly exitCode: number;
  readonly copied: ReadonlyArray<string>;
  readonly preservedWorktree: boolean;
}

/**
 * Copies cold reports out of the temporary worktree before cleanup.
 * If copying fails, preserves the worktree and returns exit code 1 so a completed baseline run is
 * never lost; if the child exited 0 without producing any cold report, also returns exit code 1.
 */
export const finalizeColdWorktree = (
  options: FinalizeColdWorktreeOptions,
): FinalizeColdWorktreeResult => {
  let copied: ReadonlyArray<string> = [];
  let copyFailed = false;
  try {
    copied = copyColdReports(options.worktreeMutatorDir, options.rootMutatorDir);
    for (const name of copied) {
      options.log(`verify(cold): saved report to .mutator/${name}`);
    }
  } catch (error) {
    copyFailed = true;
    options.errorLog(
      `verify(cold): failed to copy cold report (preserving worktree at ${options.worktreePath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (copyFailed) {
    return { exitCode: 1, copied, preservedWorktree: true };
  }
  options.cleanup();
  if (options.childStatus === 0 && copied.length === 0) {
    options.errorLog(
      `verify(cold): child exited 0 but no cold report was found in ${options.worktreeMutatorDir}`,
    );
    return { exitCode: 1, copied, preservedWorktree: false };
  }
  return { exitCode: options.childStatus, copied, preservedWorktree: false };
};
