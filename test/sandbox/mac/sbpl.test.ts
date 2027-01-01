import { describe, expect, it } from "vitest";
import {
  ancestorsOf,
  buildSeatbeltProfile,
  macEnv,
  macProfileInput,
} from "../../../src/sandbox/mac/sbpl.ts";
import type { BoxSpec } from "../../../src/sandbox/types.ts";

const INPUT = {
  reads: ["/opt/node"],
  writes: ["/private/var/folders/x/work", "/private/var/folders/x/box-tmp"],
  hide: ["/private/var/folders/x/work/.git"],
  network: { kind: "none" as const },
};

/** The profile of INPUT, written out: a change to any box's rules must show here (M4-2i-1). */
const HEAD = `(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal process-info* (target same-sandbox))
(allow sysctl-read)
(allow file-read* (literal "/") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System")
  (subpath "/private/var/db/dyld") (subpath "/private/var/db/timezone") (subpath "/private/var/select")
  (literal "/private/etc/localtime") (literal "/dev/null") (literal "/dev/zero")
  (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/dtracehelper")
  (subpath "/dev/fd"))
(allow file-write-data (literal "/dev/null") (literal "/dev/dtracehelper"))
(allow file-ioctl (literal "/dev/dtracehelper"))
(deny process-exec (literal "/bin/launchctl"))
(deny system-fcntl (fcntl-command 64 80 110))
`;
const PREFERENCES = `(allow file-read-metadata (literal "/etc"))
(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))
(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))
`;
const REST = `(allow file-read-metadata (literal (param "A0")))
(allow file-read-metadata (literal (param "A1")))
(allow file-read-metadata (literal (param "A2")))
(allow file-read-metadata (literal (param "A3")))
(allow file-read-metadata (literal (param "A4")))
(allow file-read-metadata (literal (param "A5")))
(allow file-read* (subpath (param "R0")))
(allow file-read* file-write* (subpath (param "W0")))
(allow network-bind network-inbound network-outbound (local unix-socket (subpath (param "W0"))) (remote unix-socket (subpath (param "W0"))))
(allow file-read* file-write* (subpath (param "W1")))
(allow network-bind network-inbound network-outbound (local unix-socket (subpath (param "W1"))) (remote unix-socket (subpath (param "W1"))))
(deny file-read* file-write* (subpath (param "H0")))
(deny network-bind network-inbound network-outbound (local unix-socket (subpath (param "H0"))) (remote unix-socket (subpath (param "H0"))))
(deny file-write-unlink file-write-create (literal (param "H0")))
(deny file-write-unlink file-write-create (literal (param "W0")))
(deny file-write-unlink file-write-create (literal (param "W1")))
`;
const PROXY = `(allow network-outbound (remote ip "localhost:49152"))
`;
const LOOPBACK = `(allow network-bind network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))
`;

describe("ancestorsOf", () => {
  it("lists every proper ancestor, root first", () => {
    expect(ancestorsOf("/a/b/c")).toEqual(["/", "/a", "/a/b"]);
    expect(ancestorsOf("/")).toEqual([]);
  });
});

describe("buildSeatbeltProfile", () => {
  const { profile, params } = buildSeatbeltProfile(INPUT);

  it("starts from deny default", () => {
    expect(profile.startsWith("(version 1)\n(deny default)\n")).toBe(true);
  });

  it("refuses the fcntls that change a file through a read descriptor, whatever a box asks", () => {
    for (const network of [
      { kind: "none" as const },
      { kind: "loopback" as const },
      { kind: "proxy" as const, port: 49152 },
    ]) {
      const asked = { preferences: true, servesLoopback: true, appPorts: [5173], brokers: ["/b"] };
      const rules = buildSeatbeltProfile({ ...INPUT, network, ...asked }).profile.split("\n");
      expect(rules.filter((rule) => rule.includes("system-fcntl"))).toEqual([
        "(deny system-fcntl (fcntl-command 64 80 110))",
      ]);
    }
  });

  it("lets a box reach the preferences service only when it asks (M4-2c), and never read any", () => {
    expect(profile).not.toMatch(/mach-lookup|ipc-posix|"\/etc"/);
    const asked = buildSeatbeltProfile({ ...INPUT, preferences: true }).profile;
    expect(asked).toContain('(allow file-read-metadata (literal "/etc"))');
    expect(asked).toContain(
      '(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))',
    );
    expect(asked).toContain('(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))');
    expect(asked).not.toContain("user-preference-read");
    expect(asked.split("\n").length).toBe(profile.split("\n").length + 3);
  });

  it("passes on that a box asked for the preferences service, and only then", () => {
    const of = (spec: { readonly macPreferences?: boolean }) =>
      buildSeatbeltProfile(
        macProfileInput(
          { mounts: [], hide: [], ...spec },
          "/private/tmp/b",
          { kind: "none" },
          (p) => [p],
        ),
      ).profile;
    expect(of({ macPreferences: true })).toContain("com.apple.cfprefsd.daemon");
    for (const spec of [{}, { macPreferences: false }])
      expect(of(spec)).not.toContain("com.apple.cfprefsd");
  });

  it.each([
    [{ kind: "none" as const }, ""],
    [{ kind: "loopback" as const }, LOOPBACK],
    [{ kind: "proxy" as const, port: 49152 }, PROXY],
  ])("is exactly the written-out profile for a box that does not serve (%j)", (network, tail) => {
    for (const asked of [{}, { servesLoopback: false }]) {
      const of = (preferences: boolean) =>
        buildSeatbeltProfile({ ...INPUT, network, preferences, ...asked }).profile;
      expect(of(false)).toBe(HEAD + REST + tail);
      expect(of(true)).toBe(HEAD + PREFERENCES + REST + tail);
    }
  });

  describe("a box that serves on loopback (M4-2i-1)", () => {
    const SERVES = [
      '(allow file-read-metadata (literal "/etc"))',
      '(allow file-read* (literal "/private/etc/hosts"))',
      '(allow network-bind network-inbound (local tcp4 "localhost:*"))',
    ];
    const proxy = { kind: "proxy" as const, port: 49152 };
    const lines = (input: Partial<Parameters<typeof buildSeatbeltProfile>[0]>) =>
      buildSeatbeltProfile({ ...INPUT, network: proxy, ...input }).profile.split("\n");

    it.each([false, true])(
      "adds its three rules once each and nothing else (preferences: %s)",
      (preferences) => {
        const plain = lines({ preferences });
        const serving = lines({ preferences, servesLoopback: true });
        for (const rule of SERVES) expect(serving.filter((line) => line === rule)).toHaveLength(1);
        expect(serving.filter((line) => !SERVES.includes(line))).toEqual(
          plain.filter((line) => !SERVES.includes(line)),
        );
      },
    );

    it("still reaches only its proxy's port", () => {
      expect(
        lines({ servesLoopback: true }).filter((line) =>
          /network-outbound.*\bip\b|remote (ip|tcp|udp)/.test(line),
        ),
      ).toEqual(['(allow network-outbound (remote ip "localhost:49152"))']);
    });

    it.each([{ kind: "none" as const }, { kind: "loopback" as const }, proxy])(
      "adds nothing when not asked, or when there is no proxy ($kind)",
      (network) => {
        const plain = lines({ network });
        expect(lines({ network, servesLoopback: false })).toEqual(plain);
        for (const rule of SERVES) expect(plain).not.toContain(rule);
        if (network.kind !== "proxy")
          expect(lines({ network, servesLoopback: true })).toEqual(plain);
      },
    );

    it("is passed on from the spec, apart from the preferences", () => {
      const of = (spec: Pick<BoxSpec, "macPreferences" | "macServesLoopback">) => {
        const input = macProfileInput(
          { mounts: [], hide: [], ...spec },
          "/private/tmp/b",
          proxy,
          (p) => [p],
        );
        return [input.preferences, input.servesLoopback];
      };
      expect(of({ macServesLoopback: true })).toEqual([undefined, true]);
      expect(of({ macPreferences: true })).toEqual([true, undefined]);
      expect(of({ macPreferences: true, macServesLoopback: true })).toEqual([true, true]);
      expect(of({ macServesLoopback: false })).toEqual([undefined, undefined]);
    });
  });

  describe("a box with a browser (#58)", () => {
    const lines = (input: Partial<Parameters<typeof buildSeatbeltProfile>[0]>) =>
      buildSeatbeltProfile({ ...INPUT, network: { kind: "none" }, ...input }).profile.split("\n");
    const plain = lines({});

    it("adds these rules and nothing else, and those of the ports for each alone", () => {
      const more = lines({ appPorts: [20_001, 31_999] });
      expect(more.filter((line) => !plain.includes(line))).toEqual([
        '(allow file-read-metadata (literal "/etc"))',
        '(allow file-read* (literal "/private/etc/hosts") (literal "/private/etc/ssl/openssl.cnf"))',
        '(allow mach-register mach-lookup (global-name-regex #"^org\\.chromium\\.Chromium\\.MachPortRendezvousServer\\.[0-9]+$"))',
        '(allow network-bind network-inbound (local tcp "localhost:20001"))',
        '(allow network-outbound (remote tcp "localhost:20001"))',
        '(allow network-bind network-inbound (local tcp "localhost:31999"))',
        '(allow network-outbound (remote tcp "localhost:31999"))',
      ]);
      expect(more.filter((line) => plain.includes(line))).toEqual(plain);
    });

    it("takes the ports 1024 to 65535 alone, each a whole number", () => {
      for (const port of [1024, 65_535])
        expect(lines({ appPorts: [port] }).join()).toContain(`"localhost:${port}"`);
      for (const port of [1023, 65_536, 0, -1, 3000.5, Number.NaN, "*" as unknown as number])
        expect(() => lines({ appPorts: [20_001, port] }), String(port)).toThrow("bad app ports");
    });

    it("is one whose spec says so, and no other", () => {
      const of = (spec: Pick<BoxSpec, "appPorts">) =>
        macProfileInput(
          { mounts: [], hide: [], ...spec },
          "/private/tmp/b",
          { kind: "none" },
          (p) => [p],
        );
      expect(of({ appPorts: [20_001] }).appPorts).toEqual([20_001]);
      expect(of({})).not.toHaveProperty("appPorts");
    });
  });

  it("names every path through a parameter, never inline", () => {
    for (const path of [...INPUT.reads, ...INPUT.writes, ...INPUT.hide]) {
      expect(profile).not.toContain(path);
      expect(params).toContainEqual([expect.any(String), path]);
    }
    expect(params.map(([name]) => name)).toEqual([...new Set(params.map(([name]) => name))]);
    for (const [name] of params) expect(name).toMatch(/^[A-Z][0-9]+$/);
  });

  it("allows reading read mounts and reading and writing write mounts", () => {
    const reads = params.filter(([, value]) => value === "/opt/node").map(([name]) => name);
    const writes = params.filter(([, value]) => INPUT.writes.includes(value)).map(([name]) => name);
    expect(profile).toContain(`(allow file-read* (subpath (param "${reads[0]}")))`);
    for (const name of writes) {
      expect(profile).toContain(`(allow file-read* file-write* (subpath (param "${name}")))`);
    }
  });

  it("denies hidden paths after the allows, including renaming them or their parents", () => {
    const [hidden] = params.filter(([, value]) => value === INPUT.hide[0]).map(([name]) => name);
    const deny = profile.indexOf(`(deny file-read* file-write* (subpath (param "${hidden}")))`);
    expect(deny).toBeGreaterThan(profile.lastIndexOf("(allow file-read* file-write*"));
    expect(profile).toContain(
      `(deny file-write-unlink file-write-create (literal (param "${hidden}")))`,
    );
    const work = params.find(([, value]) => value === INPUT.writes[0])![0];
    expect(profile).toContain(
      `(deny file-write-unlink file-write-create (literal (param "${work}")))`,
    );
  });

  it("protects every directory between a hidden path and its write root from renaming", () => {
    const nested = buildSeatbeltProfile({
      ...INPUT,
      hide: ["/private/var/folders/x/work/sub/deep/.git"],
    });
    const named = (value: string) =>
      nested.params
        .filter(([, v]) => v === value)
        .map(([name]) => `(deny file-write-unlink file-write-create (literal (param "${name}")))`);
    for (const dir of ["/private/var/folders/x/work/sub", "/private/var/folders/x/work/sub/deep"]) {
      expect(named(dir).some((rule) => nested.profile.includes(rule))).toBe(true);
    }
    expect(nested.params.some(([, v]) => v === "/private/var/folders/x")).toBe(true);
    const outer = nested.params.filter(
      ([name, v]) => v === "/private/var/folders/x" && name.startsWith("P"),
    );
    expect(outer).toEqual([]);
  });

  it("allows metadata reads only on ancestors of the mounts", () => {
    const ancestorValues = params
      .filter(([name]) => name.startsWith("A"))
      .map(([, value]) => value);
    expect(new Set(ancestorValues)).toEqual(
      new Set([
        "/",
        "/opt",
        "/private",
        "/private/var",
        "/private/var/folders",
        "/private/var/folders/x",
      ]),
    );
    expect(profile).not.toMatch(/\(allow file-read-metadata\)/);
  });

  it("opens no network for a box without network, except Unix sockets in write mounts", () => {
    expect(profile).not.toContain("remote ip");
    expect(profile).not.toContain("local ip");
  });

  it("lets a proxy box reach only its own proxy port", () => {
    const proxied = buildSeatbeltProfile({ ...INPUT, network: { kind: "proxy", port: 49152 } });
    expect(proxied.profile).toContain('(allow network-outbound (remote ip "localhost:49152"))');
    expect(proxied.profile).not.toContain('localhost:*"');
  });

  it("lets a box without network use loopback (Mode A runs trusted repos only)", () => {
    const loop = buildSeatbeltProfile({ ...INPUT, network: { kind: "loopback" } });
    expect(loop.profile).toContain('(allow network-bind network-inbound (local ip "localhost:*"))');
    expect(loop.profile).toContain('(allow network-outbound (remote ip "localhost:*"))');
  });

  it("denies writes to a read mount inside a write mount after the write allow (audit B4)", () => {
    const nested = buildSeatbeltProfile({
      ...INPUT,
      reads: ["/private/var/folders/x/work/sub/settings"],
    });
    const name = (value: string, prefix: string) =>
      nested.params.find(([n, v]) => v === value && n.startsWith(prefix))![0];
    const ro = name("/private/var/folders/x/work/sub/settings", "R");
    const rw = name("/private/var/folders/x/work", "W");
    const deny = nested.profile.indexOf(`(deny file-write* (subpath (param "${ro}")))`);
    expect(deny).toBeGreaterThan(
      nested.profile.indexOf(`(allow file-read* file-write* (subpath (param "${rw}")))`),
    );
    expect(nested.profile).toContain(
      `(deny network-bind (local unix-socket (subpath (param "${ro}"))))`,
    );
    const sub = nested.params.find(([, v]) => v === "/private/var/folders/x/work/sub")![0];
    expect(nested.profile).toContain(
      `(deny file-write-unlink file-write-create (literal (param "${sub}")))`,
    );
  });

  it("lets a write mount inside a read mount inside a write mount be written again", () => {
    const layered = buildSeatbeltProfile({
      ...INPUT,
      reads: ["/private/var/folders/x/work/ro"],
      writes: [...INPUT.writes, "/private/var/folders/x/work/ro/rw"],
    });
    const name = (value: string, prefix: string) =>
      layered.params.find(([n, v]) => v === value && n.startsWith(prefix))![0];
    const ro = name("/private/var/folders/x/work/ro", "R");
    const inner = name("/private/var/folders/x/work/ro/rw", "W");
    expect(
      layered.profile.indexOf(`(allow file-read* file-write* (subpath (param "${inner}")))`),
    ).toBeGreaterThan(layered.profile.indexOf(`(deny file-write* (subpath (param "${ro}")))`));
  });

  it("leaves a read mount outside every write mount without a write deny", () => {
    expect(profile).not.toContain("(deny file-write* (subpath");
  });

  it("refuses Unix sockets under a hidden path (audit B6)", () => {
    const [hidden] = params.filter(([, value]) => value === INPUT.hide[0]).map(([name]) => name);
    const deny = profile.indexOf(
      `(deny network-bind network-inbound network-outbound (local unix-socket (subpath (param "${hidden}"))) (remote unix-socket (subpath (param "${hidden}"))))`,
    );
    expect(deny).toBeGreaterThan(profile.lastIndexOf("(allow network-bind"));
  });

  it("refuses running launchctl, which reads launchd's GUI domain (audit B7)", () => {
    expect(profile).toContain('(deny process-exec (literal "/bin/launchctl"))');
    expect(profile.indexOf('(deny process-exec (literal "/bin/launchctl"))')).toBeGreaterThan(
      profile.indexOf("(allow process-exec process-fork)"),
    );
  });

  it("orders mounts by path depth, not by length or input order", () => {
    const ordered = buildSeatbeltProfile({
      ...INPUT,
      reads: ["/zzzzzzzz", "/x"],
      writes: ["/a/b", "/"],
    });
    const line = (value: string, prefix: string) => {
      const name = ordered.params.find(([n, v]) => v === value && n.startsWith(prefix))![0];
      return ordered.profile.indexOf(`(subpath (param "${name}")))`);
    };
    expect(line("/zzzzzzzz", "R")).toBeLessThan(line("/a/b", "W"));
    expect(line("/", "W")).toBeLessThan(line("/x", "R"));
    const x = ordered.params.find(([n, v]) => v === "/x" && n.startsWith("R"))![0];
    expect(ordered.profile.indexOf(`(deny file-write* (subpath (param "${x}")))`)).toBeGreaterThan(
      line("/", "W"),
    );
  });

  it("writes nothing but rules (a long rule continues on indented lines)", () => {
    for (const line of profile.trimEnd().split("\n")) expect(line).toMatch(/^(?:  )?\(.*\)$/);
  });

  it.each([0, 65536, 1.5, -1])("refuses the proxy port %s", (port) => {
    expect(() => buildSeatbeltProfile({ ...INPUT, network: { kind: "proxy", port } })).toThrow(
      /port/,
    );
  });
});

describe("macEnv", () => {
  it("adds the box TMPDIR and, for a proxy box, every proxy variable", () => {
    expect(macEnv({ HOME: "/h" }, "/t", undefined)).toEqual({ HOME: "/h", TMPDIR: "/t/" });
    const url = "http://fck:tok@127.0.0.1:5000";
    expect(macEnv({ TMPDIR: "/x" }, "/t", url)).toEqual({
      TMPDIR: "/t/",
      HTTPS_PROXY: url,
      https_proxy: url,
      HTTP_PROXY: url,
      http_proxy: url,
      NO_PROXY: "",
      no_proxy: "",
    });
  });
});

describe("macProfileInput", () => {
  const spec = {
    mounts: [
      { host: "/a", box: "/a", mode: "ro" as const },
      { host: "/tmp/w", box: "/tmp/w", mode: "rw" as const },
    ],
    hide: ["/tmp/w/.git"],
  };
  const spell = (path: string) => (path.startsWith("/tmp") ? [path, `/private${path}`] : [path]);

  it("splits mounts by mode, adds the box tmp to writes, and spells every path both ways", () => {
    expect(macProfileInput(spec, "/private/t", { kind: "loopback" }, spell)).toEqual({
      reads: ["/a"],
      writes: ["/tmp/w", "/private/tmp/w", "/private/t"],
      hide: ["/tmp/w/.git", "/private/tmp/w/.git"],
      network: { kind: "loopback" },
    });
  });
});

describe("buildSeatbeltProfile with a broker", () => {
  it("allows connecting to the broker socket only, by parameter", () => {
    const { profile, params } = buildSeatbeltProfile({
      ...INPUT,
      brokers: ["/private/tmp/b/broker.sock"],
    });
    const [name] = params.filter(([, v]) => v === "/private/tmp/b/broker.sock").map(([n]) => n);
    expect(name).toMatch(/^B\d+$/);
    expect(profile).toContain(
      `(allow network-outbound (remote unix-socket (path-literal (param "${name}"))))`,
    );
    expect(profile).not.toContain("/private/tmp/b");
  });
});

describe("macProfileInput with a broker", () => {
  it("reads the box tools and connects to both spellings of the broker", () => {
    const spell = (path: string) => (path.startsWith("/tmp") ? [path, `/private${path}`] : [path]);
    const input = macProfileInput(
      { mounts: [], hide: [], broker: { host: "/tmp/b.sock", box: "/tmp/b.sock" } },
      "/t",
      { kind: "none" },
      spell,
      ["/opt/node", "/opt/lib/mcp-bridge.ts"],
    );
    expect(input.reads).toEqual(["/opt/node", "/opt/lib/mcp-bridge.ts"]);
    expect(input.brokers).toEqual(["/tmp/b.sock", "/private/tmp/b.sock"]);
  });
});

describe("buildSeatbeltProfile details", () => {
  const { profile, params } = buildSeatbeltProfile(INPUT);

  it("carries the system rules once, with no blank lines", () => {
    expect(profile).toContain("(allow process-exec process-fork)");
    expect(profile).toContain('(allow file-read* (literal "/") (subpath "/usr")');
    expect(profile).not.toContain("\n\n");
  });

  it("names no broker parameter without a broker", () => {
    expect(params.some(([name]) => name.startsWith("B"))).toBe(false);
  });

  it("names the between-directories with P", () => {
    const nested = buildSeatbeltProfile({
      ...INPUT,
      hide: ["/private/var/folders/x/work/sub/.git"],
    });
    expect(nested.params).toContainEqual(["P0", "/private/var/folders/x/work/sub"]);
  });

  it.each([1, 65535])("accepts the proxy port %i", (port) => {
    expect(() =>
      buildSeatbeltProfile({ ...INPUT, network: { kind: "proxy", port } }),
    ).not.toThrow();
  });
});
