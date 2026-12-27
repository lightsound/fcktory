import { execFile } from "node:child_process";
import { createHash, type Hash, randomBytes } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { Context, Data, Effect } from "effect";

/*
 * The browser of an AI's commands (docs/design/do-command.md, stage 6 ③): Chrome Headless Shell,
 * and playwright-cli to drive it by. One version of each, known by its hash, in a folder of the
 * factory's that the boxes only read. Nothing of it runs while it is put there.
 */

export class BrowserKitError extends Data.TaggedError("BrowserKitError")<{
  /** Why there is none and what to do, for the owner (Japanese). */
  readonly message: string;
}> {}

interface Part {
  readonly url: string;
  /** As npm writes an integrity: `<algorithm>-<base64>`. */
  readonly integrity: string;
}

/** What one kit is made of. */
export interface KitPins {
  /** By `<process.platform>-<process.arch>`; `folder` is the one its zip holds. */
  readonly browsers: Readonly<Record<string, Part & { readonly folder: string }>>;
  /** By the package's name: all that playwright-cli needs. */
  readonly packages: Readonly<Record<string, Part>>;
}

const CHROME = "159.0.8154.112";
const chrome = (platform: string, sha256: string) => ({
  url: `https://storage.googleapis.com/chrome-for-testing-public/${CHROME}/${platform}/chrome-headless-shell-${platform}.zip`,
  integrity: `sha256-${Buffer.from(sha256, "hex").toString("base64")}`,
  folder: `chrome-headless-shell-${platform}`,
});
const PLAYWRIGHT = "1.67.0-alpha-2026-12-17";
const NPM = "https://registry.npmjs.org";

const PINS: KitPins = {
  browsers: {
    "darwin-arm64": chrome(
      "mac-arm64",
      "8f64b835cbc04ab0a6f6cf014fcf5b1acd97bc386045e96d5e3d8fddc9714a54",
    ),
    "darwin-x64": chrome(
      "mac-x64",
      "07deeee4d25bd2e561f7c5c215dd777e0d691f2088956f73d473323a8d3075a8",
    ),
    "linux-arm64": chrome(
      "linux-arm64",
      "c9133d3f2ab193c266b6b5611e65d30813c8168896e15d00440df4030757bd00",
    ),
    "linux-x64": chrome(
      "linux64",
      "698e182d4e1144476a76e1453057a7cd8b4a5532270ff8813942df620b02a802",
    ),
  },
  packages: {
    "@playwright/cli": {
      url: `${NPM}/@playwright/cli/-/cli-0.1.27.tgz`,
      integrity:
        "sha512-DME+yOl1kdojXje+0sOSUUNaH+/tcRD2mfOCpvS1S0vgRf+UMuq4u8phMCUUNLcfEk/S1e+Ho47S8y4OUgFm5Q==",
    },
    playwright: {
      url: `${NPM}/playwright/-/playwright-${PLAYWRIGHT}.tgz`,
      integrity:
        "sha512-jj00ij7YPDBogv8AoxQwwf88fpXatfeDM/BJ3D7u+9i9/jQzvKJVvdqh7a8O7yQqmS2YpthvQRnwX2NPIKaYng==",
    },
    "playwright-core": {
      url: `${NPM}/playwright-core/-/playwright-core-${PLAYWRIGHT}.tgz`,
      integrity:
        "sha512-LymChEMSLzy078m76/4pJppfkzZvLmxzh/B0HGxWD/c5sKZgFidW+FWrKTZLhgws1l+83xIWSbbBuKeoZ9bzgA==",
    },
  },
};

const BROWSER = "chrome/chrome-headless-shell";
const MARK = "kit.json";
const FONTS = "fonts.conf";

/** Its env: `HOME` holds what the browser keeps. */
export const kitEnv = (kit: string, home: string, ports: ReadonlyArray<number>) => ({
  PORT: String(ports[0]),
  FCK_PORTS: ports.join(" "),
  // The box around it is what shuts it in: Chromium can make no sandbox of its own there.
  PLAYWRIGHT_MCP_SANDBOX: "false",
  PLAYWRIGHT_MCP_EXECUTABLE_PATH: join(kit, BROWSER),
  PLAYWRIGHT_MCP_OUTPUT_DIR: join(home, "browser"),
  // No more than politeness: an AI may set them as it likes, and gets out of the box by none.
  PLAYWRIGHT_MCP_EXTENSION: "false",
  PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS: "false",
  NO_UPDATE_NOTIFIER: "1",
  // A Linux box has no /etc/fonts.
  ...(process.platform === "linux" ? { FONTCONFIG_FILE: join(kit, FONTS) } : {}),
});

const FILES: Readonly<Record<string, string>> = {
  "bin/playwright-cli": `#!/bin/sh
exec node "\${0%/*}/../node_modules/@playwright/cli/playwright-cli.js" "$@"
`,
  [FONTS]: `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig><dir>/usr/share/fonts</dir><cachedir prefix="xdg">fontconfig</cachedir></fontconfig>
`,
};

/** What a kit is, by all that is in it: a change of any makes another. */
const idOf = (pins: KitPins, platform: string) =>
  createHash("sha256")
    .update(JSON.stringify([pins.browsers[platform], pins.packages, FILES]))
    .digest("hex");

/** What must be a program in it. */
const PROGRAMS: ReadonlySet<string> = new Set([BROWSER, "bin/playwright-cli"]);

/** Its files as they were put there, with the size of each: they go into its mark. */
const filesIn = (dir: string): Readonly<Record<string, number>> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [relative(dir, path), lstatSync(path).size]),
  );

const PREFIX = "browser-";
const nameOf = (id: string) => `${PREFIX}${id.slice(0, 16)}`;

/**
 * Whether `dir` is a whole kit: its mark is written last, and names the folder it is in and all of
 * its files. Their content is not read again.
 */
export const isBrowserKit = (dir: string): boolean => {
  try {
    const { id, files } = JSON.parse(readFileSync(join(dir, MARK), "utf8")) as {
      readonly id?: unknown;
      readonly files: Readonly<Record<string, number>>;
    };
    return (
      typeof id === "string" &&
      dir.endsWith(`/${nameOf(id)}`) &&
      lstatSync(dir).isDirectory() &&
      [...PROGRAMS].every((path) => path in files) &&
      Object.entries(files).every(([path, size]) => {
        const stat = lstatSync(join(dir, path));
        return (
          stat.isFile() &&
          stat.size === size &&
          (!PROGRAMS.has(path) || (stat.mode & 0o111) === 0o111)
        );
      })
    );
  } catch {
    return false;
  }
};

/** One that is used stays: a plan made with it may wait for its owner. Done before it is looked at. */
export const touchKit = (dir: string): void => {
  const now = new Date();
  try {
    utimesSync(join(dir, MARK), now, now);
  } catch {
    // It has gone, as whoever looks at it will see.
  }
};

interface InstallOptions {
  readonly toolsDir: string;
  /** Told once, before anything is fetched. */
  readonly say?: (text: string) => void;
  readonly platform?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly pins?: KitPins;
  readonly timeoutMs?: number;
}

const DOWNLOAD_MS = 600_000;
const DOWNLOAD_BYTES = 256 * 2 ** 20;
const UNPACK_MS = 120_000;
const DAY_MS = 86_400_000;
const KEPT_MS = 30 * DAY_MS;

const run = (signal: AbortSignal, program: string, ...args: ReadonlyArray<string>) =>
  promisify(execFile)(program, args, {
    env: { PATH: "/usr/bin:/bin" },
    timeout: UNPACK_MS,
    signal,
    maxBuffer: 16 << 20,
  });

const download = async (
  { url, integrity }: Part,
  file: string,
  { fetch = globalThis.fetch }: InstallOptions,
  signal: AbortSignal,
) => {
  const response = await fetch(url, { signal });
  if (response.status !== 200 || response.body === null)
    throw new Error(`${url} の応答が ${response.status} でした`);
  const algorithm = integrity.slice(0, integrity.indexOf("-"));
  const hash: Hash = createHash(algorithm);
  let size = 0;
  const measure = new Transform({
    transform: (chunk: Buffer, _, done) => {
      size += chunk.length;
      hash.update(chunk);
      done(size > DOWNLOAD_BYTES ? new Error(`${url} が大きすぎます`) : null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body as never),
    measure,
    createWriteStream(file, { flags: "wx", mode: 0o600 }),
    { signal },
  );
  if (`${algorithm}-${hash.digest("base64")}` !== integrity)
    throw new Error(`${url} の中身が、決めておいた指紋と違います`);
};

/**
 * Those of other versions that nothing has used for long, and what an install that died left. A run
 * touches the mark of its kit and then looks for it. So the mark alone goes out of the way first,
 * and is looked at again there: had a run found it, it is fresh, and goes back. The files of a kit
 * that was found whole are never moved.
 */
const clean = (toolsDir: string, kept: string) => {
  for (const name of readdirSync(toolsDir)) {
    const dir = join(toolsDir, name);
    const isTemp = name.startsWith(`.${PREFIX}`);
    if (dir === kept || !(isTemp || name.startsWith(PREFIX))) continue;
    const isOld = (at: string) => Date.now() - statSync(at).mtimeMs > (isTemp ? DAY_MS : KEPT_MS);
    try {
      const mark = join(dir, MARK);
      const hasMark = !isTemp && existsSync(mark);
      if (!isOld(hasMark ? mark : dir)) continue;
      if (hasMark) {
        const aside = `${mark}.old`;
        renameSync(mark, aside);
        if (!isOld(aside)) {
          renameSync(aside, mark);
          continue;
        }
      }
      // Gone at once: what a removal that was cut short leaves is an install's that died.
      const gone = join(toolsDir, `.${PREFIX}${randomBytes(6).toString("hex")}`);
      renameSync(dir, gone);
      rmSync(gone, { recursive: true, force: true });
    } catch {
      // Another process may be cleaning too.
    }
  }
};

/** Puts the folder in its place at once: another plan's, when that came first. */
const settle = (made: string, kit: string, aside: string) => {
  try {
    renameSync(made, kit);
  } catch (error) {
    if (isBrowserKit(kit)) return;
    // Something else is there: a folder that lost its mark, say.
    try {
      renameSync(kit, aside);
    } catch {
      throw error;
    }
    renameSync(made, kit);
  }
};

const install = async (options: InstallOptions, interrupted: AbortSignal): Promise<string> => {
  const {
    toolsDir,
    platform = `${process.platform}-${process.arch}`,
    pins = PINS,
    timeoutMs = DOWNLOAD_MS,
  } = options;
  const browser = pins.browsers[platform];
  if (browser === undefined) throw new Error(`${platform} 用のブラウザがありません`);
  const id = idOf(pins, platform);
  const kit = join(toolsDir, nameOf(id));
  touchKit(kit);
  if (!isBrowserKit(kit)) {
    options.say?.(
      "画面を確かめるためのブラウザを取り寄せます（約 110〜135 MB、この版では最初の 1 回だけ）",
    );
    // The boxes' user passes through it (Linux), and sees no list.
    mkdirSync(toolsDir, { recursive: true, mode: 0o711 });
    const temp = mkdtempSync(join(toolsDir, `.${PREFIX}`));
    const late = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([late, interrupted]);
    const stop = new AbortController();
    const either = AbortSignal.any([signal, stop.signal]);
    try {
      const made = join(temp, "kit");
      const zip = join(temp, "browser.zip");
      const packages = Object.entries(pins.packages).map(
        ([name, part], at) => ({ name, part, file: join(temp, `${at}.tgz`) }) as const,
      );
      const fetches = [
        download(browser, zip, options, either),
        ...packages.map(({ part, file }) => download(part, file, options, either)),
      ];
      try {
        await Promise.all(fetches);
      } catch (error) {
        // None goes on writing where all is about to be thrown away.
        stop.abort();
        await Promise.allSettled(fetches);
        throw late.aborted ? new Error(`${timeoutMs / 1000} 秒で終わりませんでした`) : error;
      }
      await run(interrupted, "/usr/bin/unzip", "-q", zip, "-d", join(temp, "unpacked"));
      mkdirSync(join(made, "bin"), { recursive: true });
      renameSync(join(temp, "unpacked", browser.folder), join(made, "chrome"));
      for (const { name, file } of packages) {
        const dir = join(made, "node_modules", name);
        mkdirSync(dir, { recursive: true });
        await run(interrupted, "tar", "-xzf", file, "-C", dir, "--strip-components", "1");
      }
      for (const [path, text] of Object.entries(FILES)) writeFileSync(join(made, path), text);
      chmodSync(join(made, "bin/playwright-cli"), 0o755);
      // The boxes of a Linux machine are another user's.
      await run(interrupted, "/bin/chmod", "-R", "u+rwX,go+rX,go-w", made);
      writeFileSync(join(made, MARK), JSON.stringify({ id, files: filesIn(made) }), {
        mode: 0o644,
      });
      settle(made, kit, join(temp, "aside"));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  clean(toolsDir, kit);
  if (platform.startsWith("linux-")) {
    // The boxes' user passes through it to the kit. Gitleaks makes it for this user alone.
    const { mode } = statSync(toolsDir);
    if ((mode & 0o011) !== 0o011) chmodSync(toolsDir, (mode & 0o777) | 0o011);
    const { stdout } = await run(interrupted, "ldd", join(kit, BROWSER));
    const missing = [...stdout.matchAll(/^\s*(\S+) => not found/gm)].map(([, name]) => name);
    if (missing.length > 0)
      throw new Error(
        `この機械に足りない部品があります（${missing.slice(0, 5).join("、")}）。scripts/lima/provision.sh を root で動かしてください`,
      );
  }
  return kit;
};

/** The kit's folder in `toolsDir`: the one that is there, or one fetched now. */
export const ensureBrowserKit = (options: InstallOptions): Effect.Effect<string, BrowserKitError> =>
  Effect.tryPromise({
    try: (interrupted) => install(options, interrupted),
    catch: (error) =>
      new BrowserKitError({ message: error instanceof Error ? error.message : String(error) }),
  });

/** How `do plan` gets the browser; a test gives its own, or none. */
export const BrowserKits = Context.Reference<typeof ensureBrowserKit>("fcktory/tools/BrowserKits", {
  defaultValue: () => ensureBrowserKit,
});
