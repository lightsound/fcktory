/** The three file tools on real trees: what they read, and what they must never reach. */
import { execFileSync, spawn } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_FILE, REPLY_BYTES } from "../../../src/sandbox/files/policy.ts";
import { fileTools } from "../../../src/sandbox/files/tools.ts";

const SECRET = "OUTSIDE-SECRET";
const back = process.cwd();
let top = "";
let root = "";
let call: (name: string, args: unknown) => { readonly text: string; readonly failed: boolean };

const put = (path: string, text: string | Uint8Array) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "fck-files-")));
  root = join(top, "work");
  mkdirSync(root);
  mkdirSync(join(top, "home"));
  writeFileSync(join(top, "home", "auth.json"), SECRET);
  writeFileSync(join(top, "home", "config.toml"), SECRET);
  const tools = fileTools(root);
  call = (name, args) => {
    const answer = tools(name, args)!;
    return {
      text: answer.content.map(({ text }) => text).join("\n"),
      failed: answer.isError,
    };
  };
});
afterEach(() => {
  process.chdir(back);
  rmSync(top, { recursive: true, force: true });
});

/** A call of the tools of a run that may write. */
const change = (name: string, args: unknown) => {
  const answer = fileTools(root, { writable: true })(name, args)!;
  return { text: answer.content.map(({ text }) => text).join("\n"), failed: answer.isError };
};
const held = (path: string) => readFileSync(join(root, path), "utf8");
const modeOf = (path: string) => statSync(join(root, path)).mode & 0o7777;
const isTemporary = (first: unknown) => typeof first === "string" && first.startsWith(".fck-");

/** Runs `swap` once, right before `target[method]` is called with `name`. */
const before = <K extends string>(
  target: Record<K, (...args: Array<never>) => unknown>,
  method: K,
  name: string | ((first: unknown) => boolean),
  swap: () => void,
) => {
  const real = target[method] as (...args: Array<unknown>) => unknown;
  let swapped = false;
  target[method] = ((...args: Array<unknown>) => {
    if (!swapped && (typeof name === "string" ? args[0] === name : name(args[0]))) {
      swapped = true;
      swap();
    }
    return real.apply(target, args);
  }) as never;
  syncBuiltinESMExports();
  return () => {
    target[method] = real as never;
    syncBuiltinESMExports();
    return swapped;
  };
};

/** How often `target[method]` is called while `run` runs. */
const countCalls = <K extends string>(
  target: Record<K, (...args: Array<never>) => unknown>,
  method: K,
  run: () => void,
) => {
  const real = target[method] as (...args: Array<unknown>) => unknown;
  let calls = 0;
  target[method] = ((...args: Array<unknown>) => {
    calls += 1;
    return real.apply(target, args);
  }) as never;
  syncBuiltinESMExports();
  try {
    run();
  } finally {
    target[method] = real as never;
    syncBuiltinESMExports();
  }
  return calls;
};

/** Runs `run`, and expects each file it opened, `count` in all, to be closed once. */
const closesAll = (count: number, run: () => void) => {
  const real = { openSync: fs.openSync, closeSync: fs.closeSync };
  const opened: Array<number> = [];
  const closed: Array<number> = [];
  fs.openSync = (...args) => {
    const fd = real.openSync(...args);
    opened.push(fd);
    return fd;
  };
  fs.closeSync = (fd) => {
    closed.push(fd);
    real.closeSync(fd);
  };
  syncBuiltinESMExports();
  try {
    run();
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
  expect(opened).toHaveLength(count);
  expect(closed).toEqual(opened);
};

/** What a cut reply says to go on with. */
const nextOf = (text: string): unknown => {
  const found = /; go on with (\{.*\})/.exec(text.split("\n")[0]!);
  return found === null ? undefined : JSON.parse(found[1]!);
};

describe("fs_read", () => {
  it("reads a file, and says which lines", () => {
    put("src/a.ts", "one\ntwo\nthree\n");
    expect(call("fs_read", { path: "src/a.ts" })).toEqual({
      failed: false,
      text: "src/a.ts: lines 1-3 of 3\none\ntwo\nthree\n",
    });
    expect(call("fs_read", { path: "src/a.ts", line: 2, lines: 1 }).text).toBe(
      'src/a.ts: lines 2-2 of 3; go on with {"path":"src/a.ts","line":3,"column":1}\ntwo\n',
    );
  });

  it("bounds a reply, and the next one goes on", () => {
    put("big", "0123456789abcde\n".repeat(5000));
    const first = call("fs_read", { path: "big" }).text;
    expect(Buffer.byteLength(first)).toBeLessThan(REPLY_BYTES + 200);
    const next = JSON.parse(/go on with (\{.*\})/.exec(first)![1]!) as object;
    expect(call("fs_read", next).text).toContain("big: lines 2049-");
  });

  it("refuses a line past the end, and says a file is empty", () => {
    put("f", "a\nb\n");
    put("empty", "");
    expect(call("fs_read", { path: "f", line: 3 })).toEqual({
      failed: true,
      text: "f: line 3 is past the end: the file has 2 lines",
    });
    expect(call("fs_read", { path: "empty" })).toEqual({
      failed: false,
      text: "empty: an empty file",
    });
    expect(call("fs_read", { path: "empty", line: 2 }).failed).toBe(true);
  });

  it("reads a file of exactly the largest size, and one that comes in pieces", () => {
    put("large", Buffer.alloc(4 * 2 ** 20, "a"));
    expect(call("fs_read", { path: "large" }).text).toContain("large: lines 1-1 of 1; go on");
    put("pieces", "0123456789\n");
    const real = fs.readSync;
    fs.readSync = ((fd: number, into: Buffer, at: number, length: number, from: null) =>
      real(fd, into, at, Math.min(length, 3), from)) as never;
    syncBuiltinESMExports();
    try {
      expect(call("fs_read", { path: "pieces" }).text).toBe("pieces: lines 1-1 of 1\n0123456789\n");
    } finally {
      fs.readSync = real;
      syncBuiltinESMExports();
    }
  });

  it("says why it could not read, by the system's code alone", () => {
    put("locked", "x");
    chmodSync(join(root, "locked"), 0o000);
    expect(call("fs_read", { path: "locked" })).toEqual({
      failed: true,
      text: "locked: cannot be read (EACCES)",
    });
    put("f", "x");
    const undo = before(fs as never, "openSync", "f", () => {
      throw new Error("something of our own");
    });
    try {
      expect(call("fs_read", { path: "f" }).text).toBe("f: cannot be read (error)");
    } finally {
      expect(undo()).toBe(true);
    }
  });

  it("says what it does not read: binary, too large, a directory, nothing there", () => {
    put("bin", Buffer.from([1, 0, 2]));
    put("large", Buffer.alloc(4 * 2 ** 20 + 1, "a"));
    put("d/x", "");
    const said = (path: string) => call("fs_read", { path });
    expect(said("bin")).toEqual({ failed: true, text: "bin: a binary file of 3 bytes" });
    expect(said("large").text).toContain("too large");
    expect(said("d").text).toContain("a directory");
    expect(said(".").text).toContain("a directory");
    expect(said("none").text).toContain("no such file");
    expect(said("bin/x").text).toContain("not a directory");
    expect(said("none").failed).toBe(true);
  });
});

describe("what lies outside the work tree", () => {
  it("is refused by its path", () => {
    for (const path of [join(top, "home/auth.json"), "../home/auth.json", "x/../../home/auth.json"])
      for (const [tool, more] of [
        ["fs_read", {}],
        ["fs_list", {}],
        ["fs_search", { query: "S" }],
      ] as const) {
        const { failed, text } = call(tool, { path, ...more });
        expect(failed).toBe(true);
        expect(text).not.toContain(SECRET);
      }
  });

  it("is not reached through a symlink, whether to a file, a directory or inside", () => {
    symlinkSync(join(top, "home/auth.json"), join(root, "file"));
    symlinkSync("../home", join(root, "dir"));
    put("real", "in\n");
    symlinkSync("real", join(root, "inside"));
    for (const path of ["file", "dir/auth.json", "inside"]) {
      const { failed, text } = call("fs_read", { path });
      expect(failed).toBe(true);
      expect(text).toContain("symlink");
      expect(text).not.toContain(SECRET);
    }
    expect(call("fs_list", { path: "dir" }).failed).toBe(true);
    const listed = call("fs_list", { depth: 9 }).text;
    expect(listed).toContain("dir -> ../home");
    expect(listed).toContain("inside -> real");
    expect(listed).not.toContain("dir/");
    expect(call("fs_search", { query: SECRET }).text).toContain("no match");
  });

  it("is not read through a hard link", () => {
    linkSync(join(top, "home/auth.json"), join(root, "hard"));
    const { failed, text } = call("fs_read", { path: "hard" });
    expect(failed).toBe(true);
    expect(text).toContain("hard link");
    expect(call("fs_search", { query: SECRET }).text).toContain("no match");
  });

  it("never waits on a FIFO", () => {
    execFileSync("/usr/bin/mkfifo", [join(root, "pipe")]);
    // Not even opened: that alone can wait, or do something.
    const opened = countCalls(fs as never, "openSync", () => {
      expect(call("fs_read", { path: "pipe" }).text).toBe("pipe: not a regular file");
    });
    expect(opened).toBe(0);
    expect(call("fs_list", {}).text).toContain("pipe (special)");
    expect(call("fs_search", { query: "x" }).text).toContain("no match");
  });

  it("is refused when the work tree itself is replaced", () => {
    renameSync(root, join(top, "moved"));
    symlinkSync(join(top, "home"), root);
    expect(call("fs_read", { path: "auth.json" })).toMatchObject({ failed: true });
    expect(call("fs_list", {})).toMatchObject({ failed: true });
  });

  it("is not entered when a directory becomes a link between the look and the chdir", () => {
    const swap = () => {
      renameSync(join(root, "d"), join(root, "old"));
      symlinkSync(join(top, "home"), join(root, "d"));
    };
    for (const [tool, args] of [
      ["fs_read", { path: "d/auth.json" }],
      ["fs_list", { path: "d" }],
      ["fs_list", { depth: 5 }],
      ["fs_search", { query: SECRET }],
    ] as const) {
      put("d/auth.json", "mine\n");
      const undo = before(process as never, "chdir", "d", swap);
      let said: ReturnType<typeof call>;
      try {
        said = call(tool, args);
      } finally {
        expect(undo()).toBe(true);
      }
      expect(said.text).not.toContain("1: ");
      expect(said.text).not.toContain(SECRET);
      expect(said.text).not.toContain("config.toml");
      if ("path" in args) expect(said.text).toContain("changed while it was read");
      rmSync(join(root, "d"));
      rmSync(join(root, "old"), { recursive: true });
    }
  });

  it("is not opened when a file becomes a link or a FIFO between the look and the open", () => {
    const home = join(top, "home/auth.json");
    for (const [plant, why] of [
      [() => symlinkSync(home, join(root, "f")), "cannot be read (ELOOP)"],
      [() => linkSync(home, join(root, "f")), "a hard link: not read"],
      [() => execFileSync("/usr/bin/mkfifo", [join(root, "f")]), "not a regular file"],
    ] as const) {
      put("f", "mine\n");
      const undo = before(fs as never, "openSync", "f", () => {
        rmSync(join(root, "f"));
        plant();
      });
      let said: ReturnType<typeof call>;
      try {
        said = call("fs_read", { path: "f" });
      } finally {
        expect(undo()).toBe(true);
      }
      expect(said).toEqual({ failed: true, text: `f: ${why}` });
      rmSync(join(root, "f"));
    }
  });

  it("is never read while a process swaps a file and a directory for links to it", async () => {
    put("d/auth.json", "mine\n");
    put("f", "mine\n");
    // It ends by itself: a worker that mutator kills cannot end it.
    // Each round: the real one, then a link to the outside, by atomic renames.
    const swapper = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs"); const [root, home] = process.argv.slice(1); process.chdir(root);
         fs.symlinkSync(home, "ld"); fs.symlinkSync(home + "/auth.json", "lf");
         process.stdout.write("on");
         for (const end = Date.now() + 20_000; Date.now() < end; ) { fs.renameSync("d", "rd"); fs.renameSync("ld", "d"); fs.renameSync("d", "ld"); fs.renameSync("rd", "d");
           fs.renameSync("f", "rf"); fs.renameSync("lf", "f"); fs.renameSync("f", "lf"); fs.renameSync("rf", "f"); }`,
        root,
        join(top, "home"),
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await new Promise((resolve) => swapper.stdout.once("data", resolve));
      const from = Date.now();
      let read = 0;
      let refused = 0;
      const enough = () => Date.now() - from > 1000 && read > 0 && refused > 0;
      while (!enough() && Date.now() - from < 15_000) {
        for (const path of ["d/auth.json", "f"]) {
          const { failed, text } = call("fs_read", { path });
          expect(text).not.toContain(SECRET);
          if (failed) refused += 1;
          else read += 1;
        }
        expect(call("fs_list", { path: "d" }).text).not.toContain("config.toml");
        expect(call("fs_search", { query: SECRET }).text).not.toContain("1: ");
      }
      // Both happened, or nothing was raced.
      expect(read).toBeGreaterThan(0);
      expect(refused).toBeGreaterThan(0);
    } finally {
      // Gone before the tree is: it would still rename in it.
      const gone = new Promise((resolve) => swapper.once("close", resolve));
      swapper.kill("SIGKILL");
      await gone;
    }
  });
});

describe("fs_list", () => {
  it("lists one level by default, more when asked, in order", () => {
    for (const path of ["b/c/d.txt", "b/a.txt", "a.txt", ".git/x"]) put(path, "12345");
    expect(call("fs_list", {})).toEqual({
      failed: false,
      text: ".: 3 entries\n.git/\na.txt (5 bytes)\nb/",
    });
    expect(call("fs_list", { path: "b", depth: 2 }).text).toBe(
      "b: 3 entries\nb/a.txt (5 bytes)\nb/c/\nb/c/d.txt (5 bytes)",
    );
    expect(call("fs_list", { path: "a.txt" })).toMatchObject({ failed: true });
  });

  it("goes as deep as asked, and no deeper", () => {
    put("a/b/c/d", "");
    expect(call("fs_list", { depth: 2 }).text).toBe(".: 2 entries\na/\na/b/");
    expect(call("fs_list", { depth: 3 }).text).toBe(".: 3 entries\na/\na/b/\na/b/c/");
  });

  it("says an empty directory is, with no second part", () => {
    expect(fileTools(root)("fs_list", {})!.content).toEqual([
      { type: "text", text: ".: 0 entries" },
    ]);
  });

  it("holds 1000 entries, and is cut at one more", () => {
    for (let i = 0; i < 1000; i += 1) put(`a/b/${1000 + i}`, "");
    const whole = call("fs_list", { path: "a/b" }).text;
    expect(whole).toContain("a/b: 1000 entries\n");
    put("a/b/2000", "");
    const cut = call("fs_list", { path: "a/b" }).text;
    expect(cut.split("\n")).toHaveLength(1001);
    expect(nextOf(cut)).toEqual({ path: "a/b", depth: 1, after: "a/b/1999" });
  });

  it("is cut once its lines fill a reply", () => {
    // 128 lines of 256 bytes, the newline among them, are the budget to the byte.
    const name = (i: number, length = 245) => `${1000 + i}${"n".repeat(length - 4)}`;
    for (let i = 0; i < 129; i += 1) put(name(i), "");
    const cut = call("fs_list", {}).text;
    expect(cut).toContain(".: 128 entries; go on with");
    expect(nextOf(cut)).toEqual({ path: ".", depth: 1, after: name(127) });
    renameSync(join(root, name(0)), join(root, name(0, 244)));
    expect(call("fs_list", {}).text).toContain(".: 129 entries\n");
  });

  it("walks to a directory again only after it went into another", () => {
    for (const path of ["a", "b", "c", "d/x", "e", "f", "g"]) put(path, "");
    const moves = (args: object) =>
      countCalls(process as never, "chdir", () => void call("fs_list", args));
    expect(moves({})).toBe(1);
    // To the top; to the top and into d; back to the top, once for e, f and g.
    expect(moves({ depth: 2 })).toBe(4);
  });

  it("cuts a long list and goes on where it stopped, nothing lost or twice", () => {
    for (let i = 0; i < 1300; i += 1) put(`d${i % 3}/f${i}`, "");
    const seen: Array<string> = [];
    let args: object = { depth: 2 };
    for (let round = 0; round < 9; round += 1) {
      const [head, ...lines] = call("fs_list", args).text.split("\n");
      seen.push(...lines);
      const next = /go on with (\{.*\})/.exec(head!);
      if (next === null) break;
      args = JSON.parse(next[1]!) as object;
    }
    expect(seen).toHaveLength(1303);
    expect(new Set(seen).size).toBe(1303);
  });

  it("says when a directory cannot be read", () => {
    mkdirSync(join(root, "locked"));
    chmodSync(join(root, "locked"), 0o000);
    expect(call("fs_list", { path: "locked" })).toMatchObject({ failed: true });
    expect(call("fs_list", { depth: 2 }).text).toBe(".: 1 entries\nlocked/ (unreadable)");
    chmodSync(join(root, "locked"), 0o700);
  });
});

describe("a branch that cannot be walked", () => {
  it("is counted by a search", () => {
    put("a", "needle\n");
    mkdirSync(join(root, "locked"));
    chmodSync(join(root, "locked"), 0o000);
    const { text } = call("fs_search", { query: "needle" });
    chmodSync(join(root, "locked"), 0o700);
    expect(text).toBe(
      "1 matches in 1 files; not searched: 1 (binary, too large or unreadable)\na\n1: needle",
    );
  });

  it("is counted when an entry is gone before it is looked at", () => {
    put("a", "");
    put("gone", "");
    const undo = before(fs as never, "lstatSync", "gone", () => rmSync(join(root, "gone")));
    let text: string;
    try {
      ({ text } = call("fs_list", {}));
    } finally {
      expect(undo()).toBe(true);
    }
    expect(text).toBe(".: 1 entries; not listed: 1 (unreadable or changed meanwhile)\na (0 bytes)");
  });

  it("is not counted again by the replies after it", () => {
    put("z", "");
    mkdirSync(join(root, "locked"));
    chmodSync(join(root, "locked"), 0o000);
    const { text } = call("fs_list", { depth: 2, after: "m" });
    chmodSync(join(root, "locked"), 0o700);
    expect(text).toBe(".: 1 entries\nz (0 bytes)");
  });

  it("is counted when it is replaced meanwhile, by a search and by a list", () => {
    for (const [tool, args, said] of [
      ["fs_search", { query: "mine" }, "no match; not searched: 1 ("],
      ["fs_list", { depth: 5 }, "; not listed: 1 (unreadable or changed meanwhile)\nd/"],
    ] as const) {
      put("d/x", "mine\n");
      const undo = before(process as never, "chdir", "d", () => {
        renameSync(join(root, "d"), join(top, "old"));
        symlinkSync(join(top, "home"), join(root, "d"));
      });
      let text: string;
      try {
        ({ text } = call(tool, args));
      } finally {
        expect(undo()).toBe(true);
      }
      expect(text).toContain(said);
      rmSync(join(root, "d"));
      rmSync(join(top, "old"), { recursive: true });
    }
  });
});

describe("fs_search", () => {
  it("finds a string under a path, by file and line", () => {
    put("a.ts", "x\nneedle(1)\n");
    put("b/c.ts", "needle(2)\n");
    put("b/bin", Buffer.from("needle\0"));
    expect(call("fs_search", { query: "needle(" })).toEqual({
      failed: false,
      text: "2 matches in 2 files; not searched: 1 (binary, too large or unreadable)\na.ts\n2: needle(1)\nb/c.ts\n1: needle(2)",
    });
    put("b/other", "nothing\n");
    expect(call("fs_search", { query: "needle(", path: "b" }).text).toBe(
      "1 matches in 1 files; not searched: 1 (binary, too large or unreadable)\nb/c.ts\n1: needle(2)",
    );
    expect(call("fs_search", { query: "NEEDLE(", path: "a.ts", ignoreCase: true }).text).toBe(
      "1 matches in 1 files\na.ts\n2: needle(1)",
    );
    expect(call("fs_search", { query: "x", path: "none" })).toMatchObject({ failed: true });
  });

  it("says where the matches it left out of a file start", () => {
    put("in/many", "x\nhit\n".repeat(30));
    const { text } = call("fs_search", { query: "hit" });
    const next = JSON.parse(
      /more in this file: go on with fs_read (\{.*\})/.exec(text)![1]!,
    ) as object;
    expect(next).toEqual({ path: "in/many", line: 42 });
    expect(call("fs_read", { ...next, lines: 1 }).text).toContain("\nhit\n");
  });

  it("holds 200 matches, and is cut at the next file", () => {
    for (let i = 0; i < 10; i += 1) put(`a/b/${i}`, "hit\n".repeat(20));
    const args = { query: "hit", path: "a/b" };
    expect(call("fs_search", args).text).toContain("200 matches in 10 files\n");
    put("a/b/x", "hit\n");
    const cut = call("fs_search", args).text;
    expect(cut).toContain("200 matches in 10 files; go on with");
    expect(nextOf(cut)).toEqual({ ...args, ignoreCase: false, after: "a/b/9" });
  });

  it("is cut once its matches fill a reply", () => {
    // 128 files of 256 bytes: a name of 100, "1: ", a line of 151 and two newlines.
    const name = (i: number, length = 100) => `${1000 + i}${"n".repeat(length - 4)}`;
    for (let i = 0; i < 129; i += 1) put(name(i), "x".repeat(151));
    const cut = call("fs_search", { query: "x" }).text;
    expect(cut).toContain("128 matches in 128 files; go on with");
    expect(nextOf(cut)).toEqual({ query: "x", path: ".", ignoreCase: false, after: name(127) });
    renameSync(join(root, name(0)), join(root, name(0, 99)));
    expect(call("fs_search", { query: "x" }).text).toContain("129 matches in 129 files\n");
  });

  it("has 10 seconds, to the millisecond", () => {
    for (const path of ["a", "b"]) put(path, "hit\n");
    const taking = (ms: number) => {
      const times = [0, ms];
      const tools = fileTools(root, { now: () => times.shift()! });
      return tools("fs_search", { query: "hit" })!.content[0]!.text;
    };
    expect(taking(10_000)).toBe("2 matches in 2 files");
    expect(taking(10_001)).toContain("1 matches in 1 files; go on with");
  });

  it("cuts many matches and goes on where it stopped", () => {
    for (let i = 0; i < 60; i += 1) put(`d${i % 4}/f${i}`, "hit\n".repeat(30));
    const files: Array<string> = [];
    let args: object = { query: "hit" };
    for (let round = 0; round < 20; round += 1) {
      const text = call("fs_search", args).text;
      expect(Buffer.byteLength(text)).toBeLessThan(2 * REPLY_BYTES);
      files.push(...text.split("\n").filter((line) => line.startsWith("d")));
      const next = /go on with (\{.*\})/.exec(text.split("\n")[0]!);
      if (next === null) break;
      args = JSON.parse(next[1]!) as object;
    }
    expect(files).toHaveLength(60);
    expect(new Set(files).size).toBe(60);
    // 20 of a file's 30 matches are shown.
    expect(files[0]).toMatch(/more in this file/);
  });

  it("stops when its time is up, but always gets further", () => {
    for (let i = 0; i < 5; i += 1) put(`f${i}`, "hit\n");
    let now = 0;
    const tools = fileTools(root, { now: () => (now += 100_000) });
    const text = (args: object) =>
      tools("fs_search", args)!
        .content.map((part) => part.text)
        .join("\n");
    let args: object = { query: "hit" };
    const found: Array<string> = [];
    for (let round = 0; round < 9; round += 1) {
      const answer = text(args);
      found.push(...(answer.match(/^f\d$/gm) ?? []));
      const next = /go on with (\{.*\})/.exec(answer);
      if (next === null) break;
      args = JSON.parse(next[1]!) as object;
    }
    expect(found).toEqual(["f0", "f1", "f2", "f3", "f4"]);
  });
});

it("keeps to a work tree named relative to where it started", () => {
  put("d/e/f", "hit\n");
  process.chdir(top);
  const tools = fileTools("work");
  for (let round = 0; round < 2; round += 1)
    expect(tools("fs_search", { query: "hit" })!.content[0]!.text).toBe("1 matches in 1 files");
});

it("knows its own tools alone", () => {
  expect(fileTools(root)("submit_done", {})).toBeUndefined();
});

describe("a run that may only read", () => {
  it("has no tool that writes", () => {
    put("a", "x");
    for (const tools of [fileTools(root), fileTools(root, { writable: false })])
      for (const name of ["fs_write", "fs_edit", "fs_delete"])
        expect(
          tools(name, { path: "a", content: "y", oldText: "x", newText: "y" }),
        ).toBeUndefined();
    expect(held("a")).toBe("x");
  });
});

describe("fs_write", () => {
  it("makes a file, and the directories to it", () => {
    expect(change("fs_write", { path: "a/b/c.ts", content: "あ\n" })).toEqual({
      failed: false,
      text: "a/b/c.ts: created, 4 bytes",
    });
    expect(held("a/b/c.ts")).toBe("あ\n");
    expect(change("fs_write", { path: "a/b/d.ts", content: "" }).text).toBe(
      "a/b/d.ts: created, 0 bytes",
    );
    // Nothing of its own stays behind, and a new file is no program.
    expect(readdirSync(join(root, "a/b")).toSorted()).toEqual(["c.ts", "d.ts"]);
    expect(modeOf("a/b/c.ts")).toBe(0o666 & ~process.umask());
  });

  it("puts a file in place of another, which keeps who may run it", () => {
    put("run.sh", "old text");
    for (const mode of [0o755, 0o600, 0o640]) {
      chmodSync(join(root, "run.sh"), mode);
      expect(change("fs_write", { path: "run.sh", content: "new" }).failed).toBe(false);
      expect(modeOf("run.sh")).toBe(mode);
    }
    put("run.sh", "old text");
    expect(change("fs_write", { path: "run.sh", content: "new" })).toEqual({
      failed: false,
      text: "run.sh: replaced, 3 bytes (before: 8 bytes)",
    });
    expect(readdirSync(root)).toEqual(["run.sh"]);
  });

  it("gives no file another user's rights", () => {
    put("f", "x");
    chmodSync(join(root, "f"), 0o4755);
    change("fs_write", { path: "f", content: "y" });
    expect(modeOf("f")).toBe(0o755);
  });

  it("may replace what it could not read as text, and an empty one", () => {
    put("bin", Buffer.from([0, 1]));
    expect(change("fs_write", { path: "bin", content: "x" }).text).toBe(
      "bin: replaced, 1 bytes (before: 2 bytes)",
    );
  });

  it("does not hide a name that could pass for a reply", () => {
    expect(change("fs_write", { path: "a: created, 9 bytes", content: "" }).text).toBe(
      '"a: created, 9 bytes": created, 0 bytes',
    );
    expect(change("fs_write", { path: "a\nb", content: "" }).text).toBe(
      '"a\\nb": created, 0 bytes',
    );
  });

  it("treats .git as any other name, as claude's own tools do: the seal judges it", () => {
    expect(change("fs_write", { path: ".git/config", content: "x" }).failed).toBe(false);
    expect(change("fs_write", { path: "a/.git", content: "x" }).failed).toBe(false);
  });
});

describe("fs_edit", () => {
  it("replaces the one string there is, or each, and keeps the mode", () => {
    put("d/f", "one two two\r\n");
    chmodSync(join(root, "d/f"), 0o755);
    expect(change("fs_edit", { path: "d/f", oldText: "one", newText: "1" })).toEqual({
      failed: false,
      text: "d/f: 1 replaced, now 11 bytes",
    });
    expect(change("fs_edit", { path: "d/f", oldText: "two", newText: "あ", all: true }).text).toBe(
      "d/f: 2 replaced, now 11 bytes",
    );
    expect(held("d/f")).toBe("1 あ あ\r\n");
    expect(modeOf("d/f")).toBe(0o755);
    expect(readdirSync(join(root, "d"))).toEqual(["f"]);
  });

  it("changes nothing when it cannot: none, two, a binary file, no file, too large", () => {
    put("f", "two two");
    put("bin", Buffer.from("two\0"));
    put("large", Buffer.alloc(MAX_FILE, "a"));
    put("larger", Buffer.alloc(MAX_FILE + 1, "a"));
    const ino = statSync(join(root, "f")).ino;
    const edit = (path: string, oldText: string, newText = "x") =>
      change("fs_edit", { path, oldText, newText });
    expect(edit("f", "three")).toEqual({
      failed: true,
      text: "f: oldText is not in the file: read it again, spaces and line ends count",
    });
    expect(edit("f", "two")).toEqual({
      failed: true,
      text: "f: oldText is there more than once: give more of what is around it, or all: true",
    });
    expect(held("f")).toBe("two two");
    expect(statSync(join(root, "f")).ino).toBe(ino);
    expect(edit("bin", "two")).toEqual({ failed: true, text: "bin: a binary file of 4 bytes" });
    expect(edit("none/f", "a")).toEqual({
      failed: true,
      text: "none/f: no such file or directory",
    });
    // Only fs_write makes a directory.
    expect(existsSync(join(root, "none"))).toBe(false);
    expect(edit("large", "a".repeat(9), "b".repeat(10)).text).toContain("more than once");
    expect(
      change("fs_edit", {
        path: "large",
        oldText: "a".repeat(9),
        newText: "b".repeat(10),
        all: true,
      }).text,
    ).toMatch(/^large: too large: it would hold \d+ bytes/);
    expect(edit("larger", "a").text).toContain("too large");
  });
});

describe("fs_delete", () => {
  it("deletes one file, and never a directory", () => {
    put("d/f", "abc");
    put("d/g", "");
    expect(change("fs_delete", { path: "d/f" })).toEqual({
      failed: false,
      text: "d/f: deleted (3 bytes)",
    });
    expect(readdirSync(join(root, "d"))).toEqual(["g"]);
    expect(change("fs_delete", { path: "d" })).toMatchObject({ failed: true });
    expect(change("fs_delete", { path: "." })).toMatchObject({ failed: true });
    expect(change("fs_delete", { path: "none" })).toEqual({
      failed: true,
      text: "none: no such file or directory",
    });
    expect(readdirSync(join(root, "d"))).toEqual(["g"]);
  });
});

describe("what a change must never reach", () => {
  const HOME = ["auth.json", "config.toml"];
  /** The HOME beside the work tree is as it was, to the inode. */
  const untouched = (look: () => void) => {
    const state = () => ({
      names: readdirSync(join(top, "home")).toSorted(),
      files: HOME.map((name) => {
        const path = join(top, "home", name);
        return [readFileSync(path, "utf8"), lstatSync(path).ino, lstatSync(path).mode];
      }),
    });
    const before = state();
    look();
    expect(state()).toEqual(before);
  };
  const calls = (path: string) =>
    [
      ["fs_write", { path, content: "PLANTED" }],
      ["fs_edit", { path, oldText: SECRET, newText: "PLANTED" }],
      ["fs_delete", { path }],
    ] as const;

  it("is refused by its path, and through a link of any kind", () => {
    symlinkSync(join(top, "home/auth.json"), join(root, "file"));
    symlinkSync(join(top, "home/new"), join(root, "dangling"));
    symlinkSync("../home", join(root, "dir"));
    put("real", SECRET);
    symlinkSync("real", join(root, "inside"));
    linkSync(join(top, "home/auth.json"), join(root, "hard"));
    untouched(() => {
      for (const [path, why] of [
        [join(top, "home/auth.json"), "path must be"],
        ["../home/auth.json", "path must be"],
        ["x/../../home/auth.json", "path must be"],
        ["file", "a symlink to"],
        ["dangling", "a symlink to"],
        ["inside", "a symlink to"],
        ["dir", "a symlink to"],
        ["dir/auth.json", "it leads through a symlink"],
        ["dir/new/x", "it leads through a symlink"],
        ["hard", "a hard link"],
      ] as const)
        for (const [tool, args] of calls(path)) {
          const { failed, text } = change(tool, args);
          expect(failed).toBe(true);
          expect(text).toContain(why);
          expect(text).not.toContain(SECRET);
        }
    });
    expect(held("real")).toBe(SECRET);
    expect(readlinkSync(join(root, "file"))).toBe(join(top, "home/auth.json"));
    expect(lstatSync(join(root, "hard")).nlink).toBe(2);
  });

  it("is no other file than the one named: not by a directory's name, nor by half a character", () => {
    put("a", SECRET);
    put("a\ufffd", SECRET);
    for (const path of ["a/", "a/.", "a\ud800", "new/", "new\ud800"])
      for (const [tool, args] of calls(path)) expect(change(tool, args).failed).toBe(true);
    expect(readdirSync(root).toSorted()).toEqual(["a", "a\ufffd"]);
    expect(held("a")).toBe(SECRET);
    expect(held("a\ufffd")).toBe(SECRET);
  });

  it("refuses a FIFO, a directory and a file for a directory, and leaves them", () => {
    execFileSync("/usr/bin/mkfifo", [join(root, "pipe")]);
    put("d/f", SECRET);
    for (const [path, why] of [
      ["pipe", "not a regular file"],
      ["d", "a directory"],
      [".", "a directory"],
      ["d/f/x", "not a directory"],
    ] as const)
      for (const [tool, args] of calls(path)) {
        const { failed, text } = change(tool, args);
        expect(failed).toBe(true);
        expect(text).toContain(why);
      }
    expect(lstatSync(join(root, "pipe")).isFIFO()).toBe(true);
    expect(held("d/f")).toBe(SECRET);
  });

  it("is not entered when a directory becomes a link between the look and the chdir", () => {
    for (const [tool, args] of [
      ["fs_write", { path: "d/auth.json", content: "PLANTED" }],
      ["fs_write", { path: "d/new", content: "PLANTED" }],
      ["fs_edit", { path: "d/auth.json", oldText: SECRET, newText: "PLANTED" }],
      ["fs_delete", { path: "d/auth.json" }],
    ] as const) {
      put("d/auth.json", SECRET);
      untouched(() => {
        const undo = before(process as never, "chdir", "d", () => {
          renameSync(join(root, "d"), join(root, "old"));
          symlinkSync(join(top, "home"), join(root, "d"));
        });
        try {
          expect(change(tool, args)).toMatchObject({
            failed: true,
            text: expect.stringContaining("changed while"),
          });
        } finally {
          expect(undo()).toBe(true);
        }
      });
      rmSync(join(root, "d"));
      rmSync(join(root, "old"), { recursive: true });
    }
  });

  it("is not entered when a link takes the place of a directory it is about to make", () => {
    untouched(() => {
      const undo = before(fs as never, "mkdirSync", "d", () =>
        symlinkSync(join(top, "home"), join(root, "d")),
      );
      try {
        expect(change("fs_write", { path: "d/new", content: "PLANTED" })).toEqual({
          failed: true,
          text: "d/new: it leads through a symlink: not followed",
        });
      } finally {
        expect(undo()).toBe(true);
      }
    });
  });

  it("is not written when the file becomes a link right before the change", () => {
    const home = join(top, "home/auth.json");
    for (const plant of [
      () => symlinkSync(home, join(root, "f")),
      () => linkSync(home, join(root, "f")),
    ])
      for (const [tool, args] of calls("f"))
        for (const [method, when] of [
          ["openSync", isTemporary],
          ["renameSync", isTemporary],
          ["unlinkSync", "f"],
        ] as const) {
          if ((method === "unlinkSync") !== (tool === "fs_delete")) continue;
          put("f", SECRET);
          untouched(() => {
            const undo = before(fs as never, method, when, () => {
              rmSync(join(root, "f"));
              plant();
            });
            try {
              change(tool, args);
            } finally {
              expect(undo()).toBe(true);
            }
          });
          // The link itself went, not what it names.
          if (tool === "fs_delete") expect(existsSync(join(root, "f"))).toBe(false);
          else expect(held("f")).toBe("PLANTED");
          rmSync(join(root, "f"), { force: true });
        }
  });

  it("is not written through a file planted where the temporary one goes", () => {
    put("f", "mine");
    untouched(() => {
      const real = fs.openSync;
      let planted = "";
      fs.openSync = ((name: string, ...rest: [never, never]) => {
        if (isTemporary(name) && planted === "") {
          planted = name;
          symlinkSync(join(top, "home/auth.json"), join(root, name));
        }
        return real(name, ...rest);
      }) as never;
      syncBuiltinESMExports();
      try {
        expect(change("fs_write", { path: "f", content: "PLANTED" })).toEqual({
          failed: true,
          text: "f: cannot be written (EEXIST)",
        });
      } finally {
        fs.openSync = real;
        syncBuiltinESMExports();
      }
      expect(planted).not.toBe("");
    });
    expect(held("f")).toBe("mine");
  });

  it("is never written while a process swaps a file and a directory for links to it", async () => {
    put("d/auth.json", "mine\n");
    put("f", "mine\n");
    // fs_write may make "d" while it is away: what is left over is cleared each round.
    const swapper = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs"); const [root, home] = process.argv.slice(1); process.chdir(root);
         fs.symlinkSync(home, "ld"); fs.symlinkSync(home + "/auth.json", "lf");
         process.stdout.write("on");
         const swap = (a, b) => { try { fs.renameSync(a, b); } catch {} };
         for (const end = Date.now() + 20_000; Date.now() < end; ) { fs.rmSync("rd", { recursive: true, force: true }); swap("d", "rd"); swap("ld", "d"); swap("d", "ld"); swap("rd", "d");
           swap("f", "rf"); swap("lf", "f"); swap("f", "lf"); swap("rf", "f"); }`,
        root,
        join(top, "home"),
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await new Promise((resolve) => swapper.stdout.once("data", resolve));
      const from = Date.now();
      let [done, refused] = [0, 0];
      const enough = () => Date.now() - from > 1000 && done > 0 && refused > 0;
      untouched(() => {
        while (!enough() && Date.now() - from < 15_000)
          for (const path of ["d/auth.json", "f"])
            for (const [tool, args] of [
              ["fs_write", { path, content: "mine\n" }],
              ["fs_edit", { path, oldText: "mine", newText: "mine " }],
            ] as const) {
              if (change(tool, args).failed) refused += 1;
              else done += 1;
            }
      });
      expect(done).toBeGreaterThan(0);
      expect(refused).toBeGreaterThan(0);
    } finally {
      // Gone before the tree is: it would still rename in it.
      const gone = new Promise((resolve) => swapper.once("close", resolve));
      swapper.kill("SIGKILL");
      await gone;
    }
  });
});

describe("a path that is not there", () => {
  it("is not made by a tool that reads, in a run that may write", () => {
    put("a", "mine");
    for (const [tool, args] of [
      ["fs_read", { path: "new/deep/f" }],
      ["fs_list", { path: "new/deep" }],
      ["fs_list", { path: "new", after: "new/deep/f" }],
      ["fs_search", { query: "x", path: "new/deep" }],
      ["fs_search", { query: "x", path: "new", after: "new/deep/f" }],
    ] as const) {
      expect(change(tool, args)).toMatchObject({ failed: true });
      expect(readdirSync(root)).toEqual(["a"]);
    }
  });
});

describe("a file that was opened", () => {
  it("is closed when it was read, and when it was refused", () => {
    put("f", "mine");
    linkSync(join(root, "f"), join(top, "hard"));
    closesAll(1, () =>
      expect(call("fs_read", { path: "f" }).text).toBe("f: a hard link: not read"),
    );
    rmSync(join(top, "hard"));
    closesAll(1, () => expect(call("fs_read", { path: "f" }).failed).toBe(false));
  });

  it("is closed when it was written, and when it could not be", () => {
    closesAll(1, () =>
      expect(change("fs_write", { path: "f", content: "x" })).toMatchObject({ failed: false }),
    );
    const undo = before(
      fs as never,
      "writeFileSync",
      () => true,
      () => {
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      },
    );
    try {
      closesAll(1, () =>
        expect(change("fs_write", { path: "f", content: "y" })).toMatchObject({ failed: true }),
      );
    } finally {
      expect(undo()).toBe(true);
    }
  });
});

describe("a change that fails halfway", () => {
  it("says why it failed, though its temporary file is gone already", () => {
    const undo = before(
      fs as never,
      "writeFileSync",
      () => true,
      () => {
        rmSync(join(root, readdirSync(root).find(isTemporary)!));
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      },
    );
    try {
      expect(change("fs_write", { path: "f", content: "half" })).toEqual({
        failed: true,
        text: "f: cannot be written (ENOSPC)",
      });
    } finally {
      expect(undo()).toBe(true);
    }
    expect(readdirSync(root)).toEqual([]);
  });

  it("leaves the file as it was, and nothing of its own", () => {
    put("f", "mine");
    for (const method of ["writeFileSync", "fchmodSync", "renameSync"]) {
      const undo = before(
        fs as never,
        method as never,
        () => true,
        () => {
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        },
      );
      try {
        expect(change("fs_write", { path: "f", content: "half" })).toEqual({
          failed: true,
          text: "f: cannot be written (ENOSPC)",
        });
      } finally {
        expect(undo()).toBe(true);
      }
      expect(held("f")).toBe("mine");
      expect(readdirSync(root)).toEqual(["f"]);
    }
  });

  it("never shows half a file: the old one is there until the new one is whole", () => {
    put("f", "old");
    let seen: Array<string> = [];
    const undo = before(fs as never, "renameSync", isTemporary, () => {
      seen = [held("f"), held(readdirSync(root).find(isTemporary)!)];
    });
    try {
      change("fs_write", { path: "f", content: "new" });
    } finally {
      expect(undo()).toBe(true);
    }
    expect(seen).toEqual(["old", "new"]);
  });

  it("says why, when a directory takes no file", () => {
    put("d/f", "mine");
    chmodSync(join(root, "d"), 0o500);
    try {
      expect(change("fs_write", { path: "d/f", content: "x" }).text).toBe(
        "d/f: cannot be written (EACCES)",
      );
      expect(change("fs_write", { path: "d/e/f", content: "x" }).text).toBe(
        "d/e/f: cannot be written (EACCES)",
      );
      expect(change("fs_delete", { path: "d/f" }).text).toBe("d/f: cannot be written (EACCES)");
    } finally {
      chmodSync(join(root, "d"), 0o700);
    }
    expect(held("d/f")).toBe("mine");
  });
});
