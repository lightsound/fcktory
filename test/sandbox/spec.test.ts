import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  hostPathOf,
  isCleanAbsolute,
  isWithin,
  nestedSymlinks,
  validateSpec,
} from "../../src/sandbox/spec.ts";
import type { BoxSpec } from "../../src/sandbox/types.ts";

const VALID: BoxSpec = {
  id: "impl-1",
  argv: ["/usr/bin/env", "true"],
  cwd: "/work",
  mounts: [
    { host: "/srv/fck/trees/r1", box: "/work", mode: "rw" },
    { host: "/srv/fck/deps/abc/node_modules", box: "/work/node_modules", mode: "ro" },
  ],
  hide: ["/work/.git"],
  env: { HOME: "/home/claude", LANG: "C.UTF-8" },
  network: { kind: "proxy", allowHosts: ["api.anthropic.com"] },
  limits: { memoryMaxBytes: 2 ** 31, tasksMax: 256, cpuQuotaPercent: 200, runtimeMaxSec: 900 },
};

const problems = (patch: Partial<BoxSpec>) => validateSpec({ ...VALID, ...patch });

describe("isCleanAbsolute", () => {
  it.each(["/", "/a", "/a/b", "/a.b/c-d_e", "/a/.b", "/a/..b", "/a/b..", "/a/b c"])(
    "accepts %j",
    (path) => expect(isCleanAbsolute(path)).toBe(true),
  );
  it.each([
    "",
    "a",
    "a/b",
    "./a",
    "//",
    "//a",
    "/a//b",
    "/a/",
    "/a/.",
    "/a/..",
    "/./a",
    "/../a",
    "/a/./b",
    "/a/../b",
    "/a\u0000b",
    "/a\nb",
    "/a\u007fb",
  ])("rejects %j", (path) => expect(isCleanAbsolute(path)).toBe(false));
});

describe("isWithin", () => {
  it.each([
    ["/a", "/a", true],
    ["/a/b", "/a", true],
    ["/a/b/c", "/a", true],
    ["/ab", "/a", false],
    ["/a", "/a/b", false],
    ["/x", "/", true],
    ["/", "/", true],
    ["/", "/a", false],
  ] as const)("%s within %s is %s", (child, parent, expected) => {
    expect(isWithin(child, parent)).toBe(expected);
  });
});

describe("validateSpec", () => {
  it("lets only a proxy box serve on loopback (M4-2i-1)", () => {
    expect(problems({ macServesLoopback: true })).toEqual([]);
    for (const kind of ["none", "loopback"] as const) {
      expect(problems({ network: { kind }, macServesLoopback: true })).toEqual([
        "macServesLoopback needs a proxy network",
      ]);
      expect(problems({ network: { kind }, macServesLoopback: false })).toEqual([]);
    }
  });

  it("accepts a well-formed AI box", () => {
    expect(validateSpec(VALID)).toEqual([]);
  });

  it("accepts a tool box with no network and no hidden paths", () => {
    expect(problems({ network: { kind: "none" }, hide: [] })).toEqual([]);
  });

  it("accepts a cwd of /tmp without any mount", () => {
    expect(problems({ cwd: "/tmp", mounts: [], hide: [] })).toEqual([]);
  });

  it.each(["", "A", "-a", "a_b", "a.b", "a/b", "a".repeat(33), "ä"])("rejects the id %j", (id) => {
    expect(problems({ id })).toEqual([expect.stringContaining("id")]);
  });

  it.each(["a", "a-", "0", "a".repeat(32)])("accepts the id %j", (id) => {
    expect(problems({ id })).toEqual([]);
  });

  it.each([[["env"]], [[""]], [["/usr/bin/env", "a\u0000b"]], [["/usr/bin/../bin/env"]]] as const)(
    "rejects the argv %j",
    (argv) => {
      expect(problems({ argv: argv as unknown as BoxSpec["argv"] })).toEqual([
        expect.stringContaining("argv"),
      ]);
    },
  );

  it("allows arguments that are not paths", () => {
    expect(problems({ argv: ["/usr/bin/env", "", "a b", "../x", "-p"] })).toEqual([]);
  });

  it.each(["work", "/work/", "/elsewhere", "/"])("rejects the cwd %j", (cwd) => {
    expect(problems({ cwd })).toEqual([expect.stringContaining("cwd")]);
  });

  it("accepts a cwd below a mount", () => {
    expect(problems({ cwd: "/work/src" })).toEqual([]);
  });

  it.each([
    [{ host: "relative", box: "/m", mode: "ro" }, "mount"],
    [{ host: "/h", box: "/m/", mode: "ro" }, "mount"],
    [{ host: "/h", box: "/", mode: "ro" }, "mount"],
    [{ host: "/h", box: "/proc", mode: "ro" }, "reserved"],
    [{ host: "/h", box: "/proc/x", mode: "ro" }, "reserved"],
    [{ host: "/h", box: "/dev", mode: "ro" }, "reserved"],
    [{ host: "/h", box: "/usr/local", mode: "rw" }, "reserved"],
    [{ host: "/h", box: "/etc", mode: "ro" }, "reserved"],
    [{ host: "/h", box: "/bin", mode: "ro" }, "reserved"],
    [{ host: "/h", box: "/sbin", mode: "ro" }, "reserved"],
    [{ host: "/h", box: "/lib", mode: "ro" }, "reserved"],
    [{ host: "/h", box: "/lib64", mode: "ro" }, "reserved"],
    [{ host: "/h", box: "/opt/fck", mode: "ro" }, "reserved"],
    [{ host: "/h", box: "/run/fck/x", mode: "ro" }, "reserved"],
    [{ host: "/h", box: "/m", mode: "rx" }, "mode"],
  ] as const)("rejects the extra mount %j", (mount, word) => {
    const result = problems({ mounts: [...VALID.mounts, mount as never] });
    expect(result).toEqual([expect.stringContaining(word)]);
  });

  it.each(["/procfs", "/devices", "/opt/fckx", "/opt", "/run", "/usr2", "/etcetera", "/tmp/x"])(
    "accepts a mount at %s",
    (box) => {
      expect(problems({ mounts: [...VALID.mounts, { host: "/h", box, mode: "ro" }] })).toEqual([]);
    },
  );

  it("rejects two mounts at the same box path", () => {
    const result = problems({
      mounts: [...VALID.mounts, { host: "/other", box: "/work", mode: "ro" }],
    });
    expect(result).toEqual([expect.stringContaining("twice")]);
  });

  it("rejects a mount listed before the mount that contains it", () => {
    const result = problems({ mounts: [VALID.mounts[1]!, VALID.mounts[0]!] });
    expect(result).toEqual([expect.stringContaining("after")]);
  });

  it.each(["/work", "/elsewhere/.git", "work/.git", "/work/.git/"])(
    "rejects the hidden path %j",
    (path) => {
      expect(problems({ hide: [path] })).toEqual([expect.stringContaining("hide")]);
    },
  );

  it("accepts a hidden path deep inside a nested mount", () => {
    expect(problems({ hide: ["/work/node_modules/.cache"] })).toEqual([]);
  });

  it.each([
    "",
    "1A",
    "A-B",
    "A=B",
    "a b",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
  ])("rejects the env key %j", (key) => {
    expect(problems({ env: { [key]: "x" } })).toEqual([expect.stringContaining("env")]);
  });

  it("rejects a NUL in an env value", () => {
    expect(problems({ env: { A: "x\u0000y" } })).toEqual([expect.stringContaining("env")]);
  });

  it.each(["_", "a", "A_1", "_A"])("accepts the env key %j", (key) => {
    expect(problems({ env: { [key]: "" } })).toEqual([]);
  });

  it.each([
    [[]],
    [["API.anthropic.com"]],
    [["api.anthropic.com."]],
    [["127.0.0.1"]],
    [["localhost"]],
    [["api.anthropic.com", "api.anthropic.com"]],
  ] as const)("rejects the allow list %j", (allowHosts) => {
    expect(problems({ network: { kind: "proxy", allowHosts } })).toEqual([
      expect.stringContaining("allowHosts"),
    ]);
  });

  it.each([
    ["memoryMaxBytes", 0],
    ["memoryMaxBytes", -1],
    ["tasksMax", 1.5],
    ["cpuQuotaPercent", Number.NaN],
    ["runtimeMaxSec", Number.POSITIVE_INFINITY],
    ["runtimeMaxSec", 2 ** 53],
  ] as const)("rejects the limit %s = %s", (key, value) => {
    expect(problems({ limits: { ...VALID.limits, [key]: value } })).toEqual([
      expect.stringContaining(key),
    ]);
  });

  it("accepts a limit of 1 and of 2^53 - 1", () => {
    expect(problems({ limits: { ...VALID.limits, tasksMax: 1 } })).toEqual([]);
    expect(problems({ limits: { ...VALID.limits, memoryMaxBytes: 2 ** 53 - 1 } })).toEqual([]);
  });

  it("reports every problem at once", () => {
    expect(problems({ id: "", cwd: "x", env: { "": "" } })).toHaveLength(3);
  });

  it("never throws on arbitrary specs", () => {
    fc.assert(
      fc.property(
        fc.record({
          id: fc.string(),
          cwd: fc.string(),
          hide: fc.array(fc.string()),
          box: fc.string(),
        }),
        ({ id, cwd, hide, box }) => {
          const result = validateSpec({
            ...VALID,
            id,
            cwd,
            hide,
            mounts: [{ host: "/h", box, mode: "ro" }],
          });
          expect(Array.isArray(result)).toBe(true);
        },
      ),
    );
  });
});

describe("hostPathOf", () => {
  const mounts = VALID.mounts;
  it.each([
    ["/work", "/srv/fck/trees/r1"],
    ["/work/.git", "/srv/fck/trees/r1/.git"],
    ["/work/node_modules", "/srv/fck/deps/abc/node_modules"],
    ["/work/node_modules/.cache/x", "/srv/fck/deps/abc/node_modules/.cache/x"],
    ["/work/node_modulesx", "/srv/fck/trees/r1/node_modulesx"],
    ["/elsewhere", undefined],
    ["/wor", undefined],
  ] as const)("maps %s to %s through the deepest mount", (box, host) => {
    expect(hostPathOf(mounts, box)).toBe(host);
  });
});

describe("validateSpec broker", () => {
  it("accepts a broker socket at a clean path outside the mounts", () => {
    expect(
      problems({ broker: { host: "/run/fck/b/broker.sock", box: "/run/fck/broker.sock" } }),
    ).toEqual([]);
  });

  it.each([
    [{ host: "relative.sock", box: "/run/fck/broker.sock" }],
    [{ host: "/h.sock", box: "/run/fck/../broker.sock" }],
    [{ host: "/h.sock", box: "/" }],
    [{ host: "/h.sock", box: "/work/broker.sock" }],
    [{ host: "/h.sock", box: "/proc/broker.sock" }],
    [{ host: "/h.sock", box: "/run/fck/proxy.sock" }],
  ])("rejects %j", (broker) => {
    expect(problems({ broker })).toEqual([expect.stringContaining("broker")]);
  });
});

describe("spec: boundaries found by mutation", () => {
  it("never puts a relative path inside /", () => {
    expect(isWithin("x", "/")).toBe(false);
  });

  it("rejects an allow list with one bad host among good ones", () => {
    expect(
      problems({ network: { kind: "proxy", allowHosts: ["api.anthropic.com", "127.0.0.1"] } }),
    ).toEqual([expect.stringContaining("allowHosts")]);
  });
});

describe("nestedSymlinks (audit B5, H3)", () => {
  const base = {
    mounts: [
      { host: "/w", box: "/w", mode: "rw" },
      { host: "/w/a/nm", box: "/w/a/nm", mode: "ro" },
    ],
    hide: ["/w/.git"],
  } as const;
  const links =
    (...paths: ReadonlyArray<string>) =>
    (path: string) =>
      paths.includes(path);

  it("finds a symlink between a containing mount and a nested mount, the target included", () => {
    expect(nestedSymlinks(base, links())).toEqual([]);
    expect(nestedSymlinks(base, links("/w/a"))).toEqual(["/w/a"]);
    expect(nestedSymlinks(base, links("/w/a/nm"))).toEqual(["/w/a/nm"]);
  });

  it("checks hidden paths through the host path of their mount", () => {
    expect(nestedSymlinks(base, links("/w/.git"))).toEqual(["/w/.git"]);
    const moved = {
      mounts: [{ host: "/h/work", box: "/w", mode: "rw" }],
      hide: ["/w/sub/.env"],
    } as const;
    expect(nestedSymlinks(moved, links("/h/work/sub"))).toEqual(["/h/work/sub"]);
    expect(nestedSymlinks(moved, links("/w/sub"))).toEqual([]);
  });

  it("does not look at the containing mount itself or above it", () => {
    expect(nestedSymlinks(base, links("/w", "/"))).toEqual([]);
  });

  it("ignores a nested mount whose host lies outside its container's host", () => {
    const separate = {
      mounts: [
        { host: "/w", box: "/w", mode: "rw" },
        { host: "/cache/nm", box: "/w/nm", mode: "ro" },
      ],
      hide: [],
    } as const;
    expect(nestedSymlinks(separate, links("/cache", "/cache/nm"))).toEqual([]);
  });

  it("checks the place a mount from elsewhere is put on, the folders above it included", () => {
    const remapped = {
      mounts: [
        { host: "/h/work", box: "/w", mode: "rw" },
        { host: "/cache/nm", box: "/w/a/b/nm", mode: "ro" },
      ],
      hide: [],
    } as const;
    for (const link of ["/h/work/a", "/h/work/a/b", "/h/work/a/b/nm"]) {
      expect(nestedSymlinks(remapped, links(link))).toEqual([link]);
    }
    expect(nestedSymlinks(remapped, links("/h/work", "/cache", "/cache/nm", "/w/a"))).toEqual([]);
  });

  it("checks the source of a mount shown elsewhere, when a mount before it shows that source", () => {
    const aside = {
      mounts: [
        { host: "/h/work", box: "/w", mode: "rw" },
        { host: "/h/work/a/nm", box: "/other", mode: "ro" },
      ],
      hide: [],
    } as const;
    expect(nestedSymlinks(aside, links("/h/work/a"))).toEqual(["/h/work/a"]);
    expect(nestedSymlinks(aside, links("/h/work/a/nm"))).toEqual(["/h/work/a/nm"]);
  });

  it("checks against the deepest containing mount and reports each link once", () => {
    const deep = {
      mounts: [
        { host: "/w", box: "/w", mode: "rw" },
        { host: "/w/a", box: "/w/a", mode: "ro" },
        { host: "/w/a/b/c", box: "/w/a/b/c", mode: "rw" },
      ],
      hide: ["/w/a/b/c/d"],
    } as const;
    expect(nestedSymlinks(deep, links("/w/a/b"))).toEqual(["/w/a/b"]);
    expect(nestedSymlinks(deep, links("/w/a"))).toEqual(["/w/a"]);
  });
});

describe("nestedSymlinks: boundaries found by mutation", () => {
  const links =
    (...paths: ReadonlyArray<string>) =>
    (path: string) =>
      paths.includes(path);

  it("checks from a containing host even when mounts list hosts out of depth order", () => {
    const spec = {
      mounts: [
        { host: "/h/a", box: "/w", mode: "rw" },
        { host: "/h", box: "/v", mode: "ro" },
      ],
      hide: ["/w/sub"],
    } as const;
    expect(nestedSymlinks(spec, links("/h/a"))).toEqual([]);
    expect(nestedSymlinks(spec, links("/h/a/sub"))).toEqual(["/h/a/sub"]);
  });

  it("does not treat a mount as its own container when two mounts share a host", () => {
    const spec = {
      mounts: [
        { host: "/w", box: "/w", mode: "rw" },
        { host: "/w", box: "/x", mode: "ro" },
      ],
      hide: [],
    } as const;
    expect(nestedSymlinks(spec, () => true)).toEqual([]);
  });

  it("walks below a mount of the host root", () => {
    const spec = {
      mounts: [
        { host: "/", box: "/w", mode: "ro" },
        { host: "/nm", box: "/w/nm", mode: "ro" },
      ],
      hide: [],
    } as const;
    expect(nestedSymlinks(spec, links("/nm"))).toEqual(["/nm"]);
  });
});
