import { type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { Context, Data, Effect } from "effect";

/*
 * gitleaks, the second search for secrets in what a box made (#34): its rules know the keys of
 * many more services than ours (secret-scan.ts). One version, known by its hashes, and whatever
 * goes wrong with it is an error: a tree nobody could search is never accepted.
 */

export class GitleaksError extends Data.TaggedError("GitleaksError")<{
  readonly message: string;
}> {}

const VERSION = "8.30.1";
const RELEASE = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}`;

/** The SHA-256 of a release's archive, and of the program in it. */
interface Pin {
  readonly archive: string;
  readonly binary: string;
}

const PINS: Readonly<Record<string, Pin>> = {
  "darwin-arm64": {
    archive: "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
    binary: "ba52fb1bfabbcde42f032afad3d6e0b19dff8ed105229a16e7caa338bbc0e84f",
  },
  "darwin-x64": {
    archive: "dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709",
    binary: "cee01fea7173f1b779dff188e1c26ecbcb4027d394acc573b23aaf0be260e291",
  },
  "linux-arm64": {
    archive: "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
    binary: "00e91bbe655bd7c47753e8cfe61cb76ea1a5d7e7702fe161ee40102b46b3823b",
  },
  "linux-x64": {
    archive: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
    binary: "88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509",
  },
};

interface InstallOptions {
  /** This user's own by default, whatever HOME says: every factory of the user uses one. */
  readonly toolsDir?: string;
  /** `<process.platform>-<process.arch>` */
  readonly platform?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly pins?: Readonly<Record<string, Pin>>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

const DOWNLOAD_MS = 120_000;
const DOWNLOAD_BYTES = 32 * 2 ** 20;
const UNPACK_MS = 60_000;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Whether `path` is a plain file its owner may run, with this content; a symlink is none. */
const isProgram = (path: string, hash: string): boolean => {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && (stat.mode & 0o100) !== 0 && sha256(readFileSync(fd)) === hash;
  } finally {
    closeSync(fd);
  }
};

const download = async (
  url: string,
  { fetch = globalThis.fetch, timeoutMs = DOWNLOAD_MS, maxBytes = DOWNLOAD_BYTES }: InstallOptions,
  interrupted: AbortSignal,
): Promise<Uint8Array> => {
  const late = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([late, interrupted]);
  try {
    const response = await fetch(url, { signal });
    if (response.status !== 200 || response.body === null)
      throw new Error(`the download answered with status ${response.status}`);
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new Error(`the download is more than ${maxBytes} bytes`);
      chunks.push(chunk);
    }
    // A body cut by the signal may end as if it were whole.
    signal.throwIfAborted();
    return Buffer.concat(chunks);
  } catch (error) {
    if (late.aborted) throw new Error(`the download took more than ${timeoutMs} ms`);
    throw error;
  }
};

const install = async (
  options: InstallOptions,
  pin: Pin,
  place: { readonly url: string; readonly binary: string },
  interrupted: AbortSignal,
) => {
  const { url, binary } = place;
  if (isProgram(binary, pin.binary)) return binary;
  mkdirSync(dirname(binary), { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(join(dirname(binary), ".new-"));
  try {
    const bytes = await download(url, options, interrupted);
    if (sha256(bytes) !== pin.archive)
      throw new Error(`the archive's SHA-256 is ${sha256(bytes)}, not ${pin.archive}`);
    const archive = join(temp, "archive.tar.gz");
    writeFileSync(archive, bytes, { mode: 0o600, flag: "wx" });
    const tar = ["/usr/bin/tar", "/bin/tar"].find((path) => existsSync(path));
    if (tar === undefined) throw new Error("there is no tar in /usr/bin or /bin");
    await promisify(execFile)(tar, ["-xzf", archive, "-C", temp, "gitleaks"], {
      env: { PATH: "/usr/bin:/bin" },
      timeout: UNPACK_MS,
      signal: interrupted,
    });
    const program = join(temp, "gitleaks");
    if (!isProgram(program, pin.binary))
      throw new Error(`the program in the archive has not the SHA-256 ${pin.binary}`);
    chmodSync(program, 0o500);
    // At once: another run installing the same finds the old one or a whole new one.
    renameSync(program, binary);
    return binary;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

/**
 * The path of the pinned gitleaks: the one that is there, by its hash, or one downloaded now.
 * Whoever is to start an AI asks for it first, so that no work is done that cannot be searched.
 */
export const ensureGitleaks = (
  options: InstallOptions = {},
): Effect.Effect<string, GitleaksError> => {
  const {
    toolsDir = join(userInfo().homedir, ".fcktory", "tools"),
    platform = `${process.platform}-${process.arch}`,
    pins = PINS,
  } = options;
  const pin = pins[platform];
  if (pin === undefined) {
    const message = `fcktory looks for secrets in what an AI made with gitleaks, and knows none for ${platform}; run it on macOS or Linux, on arm64 or x64`;
    return Effect.fail(new GitleaksError({ message }));
  }
  const url = `${RELEASE}/gitleaks_${VERSION}_${platform.replace("-", "_")}.tar.gz`;
  const binary = join(toolsDir, `gitleaks-${VERSION}`, "gitleaks");
  return Effect.tryPromise({
    try: (interrupted) => install(options, pin, { url, binary }, interrupted),
    catch: (error) =>
      new GitleaksError({
        message: `cannot install gitleaks ${VERSION}, without which no AI is started (it looks for secrets in what they make): ${error instanceof Error ? error.message : String(error)}; try again, or unpack ${url} yourself and put its gitleaks at ${binary}`,
      }),
  });
};

/** How a command gets gitleaks before it starts an AI; a test that starts none gives its own. */
export const ReadyGitleaks = Context.Reference<Effect.Effect<string, GitleaksError>>(
  "fcktory/sandbox/ReadyGitleaks",
  { defaultValue: () => ensureGitleaks() },
);

/** The rules named after a service; the generic one takes ordinary words for a key. */
const CONFIG = `[extend]
useDefault = true
disabledRules = ["generic-api-key"]
`;

const FOUND = 42;
const ARGS = [
  "stdin",
  "--no-banner",
  "--log-level",
  "error",
  // A box writes what is searched: its marks allow nothing.
  "--ignore-gitleaks-allow",
  "--redact",
  "--exit-code",
  String(FOUND),
];

/**
 * gitleaks passes over all of an input that begins as a PDF, a zip or a program does, and so
 * over every text after such a file. It looks once, at the first bytes: these are ours, and
 * reach past the farthest mark it knows (an ISO 9660 image's, at 32,769).
 */
const NO_FILE_MARK = Buffer.alloc(64 * 1024, "\n");

const NEWLINE = Buffer.from("\n");

const inputOf = function* (texts: Iterable<Uint8Array>) {
  yield NO_FILE_MARK;
  for (const text of texts) {
    if (text.byteLength > 0) yield text;
    yield NEWLINE;
  }
};

/**
 * A search cut short ends the run as a crash, and the AI's work with it, so this is only for
 * one that hangs: the slowest 64 MiB (the most a seal reads) took 13 s, and 20 s under load.
 */
const SEARCH_MS = 180_000;

/** Whether gitleaks (`binary`) finds a secret in `texts`; what and where is told to nobody. */
export const gitleaksFinds =
  (binary: string, timeoutMs = SEARCH_MS) =>
  (texts: Iterable<Uint8Array>): Effect.Effect<boolean, GitleaksError> =>
    Effect.callback<boolean, GitleaksError>((resume) => {
      const fail = (why: string) =>
        resume(Effect.fail(new GitleaksError({ message: `the search by gitleaks ${why}` })));
      let child: ChildProcessByStdio<Writable, null, null>;
      try {
        child = spawn(binary, ARGS, {
          // It reads .gitleaks.toml and .gitleaksignore where it runs: never where a box wrote.
          cwd: dirname(binary),
          env: { GITLEAKS_CONFIG_TOML: CONFIG },
          stdio: ["pipe", "ignore", "ignore"],
        });
      } catch (error) {
        // Some reasons are thrown, and others come as an 'error' below.
        return fail(`could not start (${String(error)})`);
      }
      const ended = new Promise<string | number>((resolve) => {
        child.on("error", (error) => resolve(`an error (${error.message})`));
        child.on("exit", (code, signal) => resolve(code ?? signal!));
      });
      const written = pipeline(Readable.from(inputOf(texts)), child.stdin).then(
        () => true,
        () => false,
      );
      void Promise.all([ended, written]).then(([end, isWhole]) => {
        if (end !== 0 && end !== FOUND) return fail(`ended with ${end}`);
        if (!isWhole) return fail("did not read all it was given");
        return resume(Effect.succeed(end === FOUND));
      });
      return Effect.sync(() => child.kill("SIGKILL"));
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            new GitleaksError({ message: `the search by gitleaks took more than ${timeoutMs} ms` }),
          ),
      }),
    );
