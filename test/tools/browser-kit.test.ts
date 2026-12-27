import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Fiber } from "effect";
import {
  ensureBrowserKit,
  isBrowserKit,
  kitEnv,
  type KitPins,
  touchKit,
} from "../../src/tools/browser-kit.ts";

/* The browser's folder, made of small stand-ins: nothing is fetched here. */

/** What another process does before and after anything is renamed. */
const renames = vi.hoisted(
  (): { around?: (when: "before" | "after", from: string) => void } => ({}),
);
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      renames.around?.("before", from);
      fs.renameSync(from, to);
      renames.around?.("after", from);
    },
  };
});

const root = mkdtempSync(join(tmpdir(), "fck-kit-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** `shell/chrome-headless-shell` ("a browser"), as a zip: this machine may have no `zip`. */
const zipOf = (path: string, text: string) => {
  const name = Buffer.from(path);
  const data = Buffer.from(text);
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(data));
  const sizes = Buffer.alloc(8);
  sizes.writeUInt32LE(data.length, 0);
  sizes.writeUInt32LE(data.length, 4);
  const lengths = Buffer.from([name.length, 0, 0, 0]);
  const common = Buffer.concat([
    Buffer.from([20, 0, 0, 0, 0, 0, 0, 0, 33, 0]),
    crc,
    sizes,
    lengths,
  ]);
  const local = Buffer.concat([Buffer.from("504b0304", "hex"), common, name, data]);
  const central = Buffer.concat([
    Buffer.from("504b01021403", "hex"),
    common,
    // Comment, disk, attributes: -rwxr-xr-x.
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0xed, 0x81, 0, 0, 0, 0]),
    name,
  ]);
  const end = Buffer.alloc(22);
  end.writeUInt32BE(0x504b0506, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
};

const tgzOf = (name: string) => {
  const dir = mkdtempSync(join(root, "tgz-"));
  mkdirSync(join(dir, "package"));
  writeFileSync(join(dir, "package", "package.json"), JSON.stringify({ name }));
  writeFileSync(join(dir, "package", "playwright-cli.js"), "");
  return execFileSync("tar", ["-czf", "-", "-C", dir, "package"]);
};

const integrityOf = (algorithm: string, bytes: Uint8Array) =>
  `${algorithm}-${createHash(algorithm).update(bytes).digest("base64")}`;

const ZIP = zipOf("shell/chrome-headless-shell", "a browser");
const TGZ = tgzOf("@playwright/cli");
const FILES: Readonly<Record<string, Uint8Array>> = { "https://x/zip": ZIP, "https://x/tgz": TGZ };
const PINS: KitPins = {
  browsers: {
    "darwin-arm64": {
      url: "https://x/zip",
      integrity: integrityOf("sha256", ZIP),
      folder: "shell",
    },
  },
  packages: {
    "@playwright/cli": { url: "https://x/tgz", integrity: integrityOf("sha512", TGZ) },
  },
};

let toolsDir = "";
beforeEach(() => {
  toolsDir = join(mkdtempSync(join(root, "home-")), "tools");
});

const fetching = (files: Readonly<Record<string, Uint8Array | number>> = FILES) => {
  const asked: Array<string> = [];
  const fetch = (async (url: string) => {
    asked.push(url);
    const body = files[url]!;
    return typeof body === "number"
      ? new Response(null, { status: body })
      : new Response(body as never);
  }) as typeof globalThis.fetch;
  return { asked, fetch };
};

const ensure = (more: object = {}) =>
  ensureBrowserKit({ toolsDir, platform: "darwin-arm64", pins: PINS, ...fetching(), ...more });
const refusal = (more: object) => Effect.runPromise(Effect.map(Effect.flip(ensure(more)), String));

describe.skipIf(!existsSync("/usr/bin/unzip"))("the browser of an AI's commands", () => {
  it("is put in its place whole, for all to read, and fetched once", async () => {
    const { asked, fetch } = fetching();
    const said: Array<string> = [];
    const given = { fetch, say: (text: string) => said.push(text) };
    const kit = await Effect.runPromise(ensure(given));
    expect(isBrowserKit(kit)).toBe(true);
    expect(dirname(kit)).toBe(toolsDir);
    expect(readFileSync(join(kit, "chrome/chrome-headless-shell"), "utf8")).toBe("a browser");
    expect(existsSync(join(kit, "node_modules/@playwright/cli/package.json"))).toBe(true);
    expect(statSync(toolsDir).mode & 0o777).toBe(0o711);
    expect(statSync(kit).mode & 0o777).toBe(0o755);
    expect(statSync(join(kit, "bin/playwright-cli")).mode & 0o777).toBe(0o755);
    expect(readdirSync(toolsDir)).toEqual([basename(kit)]);
    expect(said).toEqual([expect.stringContaining("MB")]);
    expect(asked.toSorted()).toEqual(["https://x/tgz", "https://x/zip"]);
    expect(await Effect.runPromise(ensure(given))).toBe(kit);
    expect([asked.length, said.length]).toEqual([2, 1]);
  });

  it.each([
    ["linux-arm64", 0o711],
    ["darwin-arm64", 0o700],
  ])(
    "on %s, lets the boxes' user through a folder that was this user's alone",
    async (platform, mode) => {
      // As the first fetch of gitleaks (sandbox/ai/gitleaks.ts) leaves it.
      mkdirSync(toolsDir, { mode: 0o700 });
      const pins = { ...PINS, browsers: { [platform]: PINS.browsers["darwin-arm64"] } };
      // The stand-in is no program for `ldd` to look into, which Linux ends with.
      const kits = [1, 2].map(() => Effect.runPromise(Effect.exit(ensure({ platform, pins }))));
      await Promise.all(kits);
      expect(statSync(toolsDir).mode & 0o777).toBe(mode);
    },
  );

  it("is one for two plans that ask at once", async () => {
    const kits = await Effect.runPromise(
      Effect.all([ensure(), ensure(), ensure()], { concurrency: "unbounded" }),
    );
    expect(new Set(kits).size).toBe(1);
    expect(isBrowserKit(kits[0])).toBe(true);
    expect(readdirSync(toolsDir)).toEqual([basename(kits[0])]);
  });

  it.each<[string, object, RegExp]>([
    [
      "another content",
      fetching({ ...FILES, "https://x/zip": Buffer.concat([ZIP, Buffer.from("x")]) }),
      /https:\/\/x\/zip の中身が、決めておいた指紋と違います/,
    ],
    ["another package", fetching({ ...FILES, "https://x/tgz": ZIP }), /x\/tgz の中身/],
    ["no answer but an error", fetching({ ...FILES, "https://x/tgz": 503 }), /応答が 503/],
    [
      "a machine there is none for",
      { platform: "win32-x64" },
      /win32-x64 用のブラウザがありません/,
    ],
    [
      "one that never ends",
      {
        timeoutMs: 50,
        fetch: (_: string, { signal }: { readonly signal: AbortSignal }) =>
          new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason as Error)),
          ),
      },
      /0\.05 秒で終わりませんでした/,
    ],
  ])("is not there after %s, and nothing of it is left", async (_, more, words) => {
    expect(await refusal(more)).toMatch(words);
    expect(existsSync(toolsDir) ? readdirSync(toolsDir) : []).toEqual([]);
    expect(isBrowserKit(await Effect.runPromise(ensure()))).toBe(true);
  });

  it("leaves nothing of a fetch that is interrupted", async () => {
    const hangs = (_: string, { signal }: { readonly signal: AbortSignal }) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start: (to) => {
              to.enqueue(new Uint8Array(10));
              signal.addEventListener("abort", () => to.error(signal.reason));
            },
          }),
        ),
      );
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(ensure({ fetch: hangs }), { startImmediately: true });
        yield* Effect.sleep(100);
        expect(readdirSync(toolsDir)).toHaveLength(1);
        yield* Fiber.interrupt(fiber);
        yield* Effect.sleep(100);
      }),
    );
    expect(readdirSync(toolsDir)).toEqual([]);
  });

  it("is made anew where its mark or its browser is gone, or is of another folder", async () => {
    const kit = await Effect.runPromise(ensure());
    const losses: ReadonlyArray<() => void> = [
      ...["kit.json", "chrome", "bin", "node_modules/@playwright/cli/package.json"].map(
        (lost) => () => rmSync(join(kit, lost), { recursive: true }),
      ),
      ...["chrome/chrome-headless-shell", "bin/playwright-cli"].map(
        (lost) => () => chmodSync(join(kit, lost), 0o644),
      ),
      () => writeFileSync(join(kit, "node_modules/@playwright/cli/package.json"), ""),
    ];
    for (const lose of losses) {
      lose();
      expect(isBrowserKit(kit)).toBe(false);
      expect(await Effect.runPromise(ensure())).toBe(kit);
      expect(isBrowserKit(kit)).toBe(true);
    }
    writeFileSync(join(kit, "kit.json"), JSON.stringify({ id: "0".repeat(64) }));
    expect(isBrowserKit(kit)).toBe(false);
    expect(await Effect.runPromise(ensure())).toBe(kit);
    expect(readdirSync(toolsDir)).toEqual([basename(kit)]);
  });

  it("goes with the versions nobody used for a month, and stays beside those one did", async () => {
    const other = (at: string): KitPins => ({
      ...PINS,
      packages: { [at]: PINS.packages["@playwright/cli"]! },
    });
    const old = await Effect.runPromise(ensure({ pins: other("old") }));
    const recent = await Effect.runPromise(ensure({ pins: other("recent") }));
    const days = (count: number) => new Date(Date.now() - count * 86_400_000);
    utimesSync(join(old, "kit.json"), days(31), days(31));
    utimesSync(join(recent, "kit.json"), days(29), days(29));
    for (const [name, age] of [
      [".browser-died", 2],
      [".browser-goes-on", 0],
      ["gitleaks-1", 400],
    ] as const) {
      mkdirSync(join(toolsDir, name));
      utimesSync(join(toolsDir, name), days(age), days(age));
    }
    const kit = await Effect.runPromise(ensure());
    expect(readdirSync(toolsDir).toSorted()).toEqual(
      [".browser-goes-on", "gitleaks-1", basename(recent), basename(kit)].toSorted(),
    );
  });
});

describe.skipIf(!existsSync("/usr/bin/unzip"))("a kit that is used while it is cleaned", () => {
  it.each(["before", "after"] as const)(
    "is never gone once it was found whole (%s)",
    async (at) => {
      const pins = { ...PINS, packages: { old: PINS.packages["@playwright/cli"]! } };
      const old = await Effect.runPromise(ensure({ pins }));
      const month = new Date(Date.now() - 31 * 86_400_000);
      utimesSync(join(old, "kit.json"), month, month);
      let found: boolean | undefined;
      let isGone = false;
      renames.around = (when, from) => {
        if (!from.startsWith(old)) return;
        // Another run takes it into use right when it was judged to be old.
        if (when === at && found === undefined) {
          touchKit(old);
          found = isBrowserKit(old);
        }
        if (found === true && !existsSync(join(old, "chrome/chrome-headless-shell"))) isGone = true;
      };
      try {
        await Effect.runPromise(ensure());
      } finally {
        delete renames.around;
      }
      expect({ found, isGone, isThere: existsSync(old) }).toEqual(
        at === "before"
          ? { found: true, isGone: false, isThere: true }
          : { found: false, isGone: false, isThere: false },
      );
      expect(isBrowserKit(old)).toBe(at === "before");
      expect(readdirSync(toolsDir).filter((name) => name.startsWith("."))).toEqual([]);
    },
  );
});

describe("a kit that is used", () => {
  it("is no failure where it has gone meanwhile", () => {
    expect(() => touchKit(join(root, "gone"))).not.toThrow();
  });
});

describe("the environment of a browser", () => {
  it("names its ports, keeps its files in HOME, and has no more than it needs", () => {
    const env = kitEnv("/kit", "/home/x", [21_001, 21_002]);
    expect(env).toMatchObject({
      PORT: "21001",
      FCK_PORTS: "21001 21002",
      PLAYWRIGHT_MCP_EXECUTABLE_PATH: "/kit/chrome/chrome-headless-shell",
      PLAYWRIGHT_MCP_OUTPUT_DIR: "/home/x/browser",
      PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS: "false",
      PLAYWRIGHT_MCP_EXTENSION: "false",
      NO_UPDATE_NOTIFIER: "1",
    });
  });
});
