import { describe, expect, it } from "vitest";
import {
  BOX_HOSTS,
  boxPasswd,
  buildBwrapArgs,
  hiddenKinds,
  type LinuxHost,
} from "../../../src/sandbox/linux/bwrap-args.ts";
import type { BoxSpec } from "../../../src/sandbox/types.ts";

const SPEC: BoxSpec = {
  id: "impl-1",
  argv: ["/usr/bin/env", "a b", "--x"],
  cwd: "/work",
  mounts: [
    { host: "/srv/trees/r1", box: "/work", mode: "rw" },
    { host: "/srv/deps/nm", box: "/work/node_modules", mode: "ro" },
  ],
  hide: ["/work/.git", "/work/.env"],
  env: { HOME: "/home/fck", PATH: "/usr/bin" },
  network: { kind: "none" },
  limits: { memoryMaxBytes: 1, tasksMax: 1, cpuQuotaPercent: 1, runtimeMaxSec: 1 },
};

const HOST: LinuxHost = {
  arch: "aarch64",
  nodePrefix: "/opt/fck/node-26.15.1",
  boxDir: "/run/fck/box-impl-1",
  relayScript: "/opt/fck/lib/relay.ts",
  bridgeScript: "/opt/fck/lib/mcp-bridge.ts",
  bridgeParts: "/opt/fck/lib/files",
};

const KINDS = new Map([
  ["/work/.git", "dir" as const],
  ["/work/.env", "file" as const],
]);

/** The argument after each occurrence of `flag`, as pairs or triples. */
const occurrences = (args: ReadonlyArray<string>, flag: string, arity: number) =>
  args.flatMap((arg, i) => (arg === flag ? [args.slice(i + 1, i + 1 + arity)] : []));

describe("buildBwrapArgs", () => {
  const args = buildBwrapArgs(SPEC, HOST, KINDS);

  it("starts with the namespace and privilege flags", () => {
    expect(args.slice(0, 8)).toEqual([
      "--unshare-all",
      "--unshare-user",
      "--disable-userns",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--clearenv",
      "--tmpfs",
    ]);
    expect(args[8]).toBe("/");
  });

  it("shows a hosts file of ours to a box with ports for an app, read-only, and to no other", () => {
    const hosts = (given: BoxSpec) =>
      buildBwrapArgs(given, HOST, KINDS).join(" ").split("/etc/hosts").length - 1;
    expect(hosts(SPEC)).toBe(0);
    const more = buildBwrapArgs({ ...SPEC, appPorts: [21_001] }, HOST, KINDS);
    expect(occurrences(more, "--ro-bind", 2)).toContainEqual([
      `${HOST.boxDir}/hosts`,
      "/etc/hosts",
    ]);
    // Nothing else is any different.
    expect(more.length).toBe(args.length + 3);
    expect(BOX_HOSTS).toBe("127.0.0.1 localhost\n::1 localhost\n");
  });

  it("leaves reclaim to the cgroup, so a SIGTERM to bwrap does not SIGKILL the command", () => {
    expect(args).not.toContain("--die-with-parent");
  });

  it("binds only the system paths it needs, read-only", () => {
    expect(occurrences(args, "--ro-bind", 2)).toEqual([
      ["/usr", "/usr"],
      [HOST.nodePrefix, "/opt/fck/node"],
      [`${HOST.boxDir}/passwd`, "/etc/passwd"],
      [`${HOST.boxDir}/group`, "/etc/group"],
      ["/srv/deps/nm", "/work/node_modules"],
      ["/dev/null", "/work/.env"],
    ]);
    expect(occurrences(args, "--ro-bind-try", 2)).toEqual([
      ["/etc/ssl", "/etc/ssl"],
      ["/etc/ca-certificates", "/etc/ca-certificates"],
      ["/etc/alternatives", "/etc/alternatives"],
      ["/etc/ld.so.cache", "/etc/ld.so.cache"],
      ["/etc/localtime", "/etc/localtime"],
    ]);
    expect(occurrences(args, "--symlink", 2)).toEqual([
      ["usr/bin", "/bin"],
      ["usr/sbin", "/sbin"],
      ["usr/lib", "/lib"],
    ]);
    expect(occurrences(args, "--proc", 1)).toEqual([["/proc"]]);
    expect(occurrences(args, "--dev", 1)).toEqual([["/dev"]]);
  });

  it("links /lib64 on x86_64 only", () => {
    const x86 = buildBwrapArgs(SPEC, { ...HOST, arch: "x86_64" }, KINDS);
    expect(occurrences(x86, "--symlink", 2)).toContainEqual(["usr/lib64", "/lib64"]);
    expect(occurrences(args, "--symlink", 2)).not.toContainEqual(["usr/lib64", "/lib64"]);
  });

  it("mounts in spec order, then hides, then sets cwd and env", () => {
    const at = (needle: ReadonlyArray<string>) =>
      args.findIndex((_, i) => needle.every((part, k) => args[i + k] === part));
    const work = at(["--bind", "/srv/trees/r1", "/work"]);
    const nm = at(["--ro-bind", "/srv/deps/nm", "/work/node_modules"]);
    const git = at(["--tmpfs", "/work/.git"]);
    const gitRo = at(["--remount-ro", "/work/.git"]);
    const env = at(["--ro-bind", "/dev/null", "/work/.env"]);
    const chdir = at(["--chdir", "/work"]);
    const rootRo = at(["--remount-ro", "/"]);
    expect([work, nm, git, gitRo, env, chdir, rootRo].every((i) => i > 0)).toBe(true);
    expect(env).toBeLessThan(rootRo);
    expect(rootRo).toBeLessThan(chdir);
    expect(work).toBeLessThan(nm);
    expect(nm).toBeLessThan(git);
    expect(git).toBeLessThan(gitRo);
    expect(gitRo).toBeLessThan(env);
    expect(env).toBeLessThan(chdir);
    const tmp = at(["--tmpfs", "/tmp"]);
    expect(tmp).toBeGreaterThan(0);
    expect(tmp).toBeLessThan(work);
  });

  it("skips a hidden path that does not exist", () => {
    const only = buildBwrapArgs(SPEC, HOST, new Map([["/work/.git", "dir" as const]]));
    expect(only).not.toContain("/work/.env");
  });

  it("sets exactly the spec environment for a box without network", () => {
    expect(occurrences(args, "--setenv", 2)).toEqual([
      ["HOME", "/home/fck"],
      ["PATH", "/usr/bin"],
    ]);
  });

  it("ends with -- and the argv untouched", () => {
    expect(args.slice(-4)).toEqual(["--", "/usr/bin/env", "a b", "--x"]);
    expect(args.filter((arg) => arg === "--")).toHaveLength(1);
  });

  it("does not mount the proxy or relay without network", () => {
    expect(args).not.toContain("/run/fck/proxy.sock");
    expect(args).not.toContain("/opt/fck/relay.ts");
  });

  describe("with the proxy", () => {
    const proxied = buildBwrapArgs(
      { ...SPEC, network: { kind: "proxy", allowHosts: ["api.anthropic.com"] } },
      HOST,
      KINDS,
    );

    it("binds the box's own socket and the relay", () => {
      expect(occurrences(proxied, "--ro-bind", 2)).toContainEqual([
        "/opt/fck/lib/relay.ts",
        "/opt/fck/relay.ts",
      ]);
      expect(occurrences(proxied, "--bind", 2)).toContainEqual([
        `${HOST.boxDir}/proxy.sock`,
        "/run/fck/proxy.sock",
      ]);
    });

    it("points every proxy variable at the relay", () => {
      expect(occurrences(proxied, "--setenv", 2)).toEqual([
        ["HOME", "/home/fck"],
        ["PATH", "/usr/bin"],
        ["HTTPS_PROXY", "http://127.0.0.1:3128"],
        ["https_proxy", "http://127.0.0.1:3128"],
        ["HTTP_PROXY", "http://127.0.0.1:3128"],
        ["http_proxy", "http://127.0.0.1:3128"],
        ["NO_PROXY", ""],
        ["no_proxy", ""],
      ]);
    });

    it("runs the argv behind the relay", () => {
      const end = proxied.indexOf("--");
      expect(proxied.slice(end)).toEqual([
        "--",
        "/opt/fck/node/bin/node",
        "/opt/fck/relay.ts",
        "/run/fck/proxy.sock",
        "3128",
        "--",
        "/usr/bin/env",
        "a b",
        "--x",
      ]);
    });
  });
});

describe("buildBwrapArgs with folders between a write mount and what lies sealed in it", () => {
  /** The arguments for the mounts, the pins and the hidden paths. */
  const mountArgs = (
    mounts: BoxSpec["mounts"],
    hide: ReadonlyArray<string> = [],
    hidden: Parameters<typeof buildBwrapArgs>[2] = new Map(),
  ) => {
    const args = buildBwrapArgs({ ...SPEC, mounts, hide }, HOST, hidden);
    const start = args.indexOf(`${HOST.boxDir}/group`) + 2;
    return args.slice(start, args.lastIndexOf("--remount-ro"));
  };
  const pin = (host: string, box: string) => [
    "--perms",
    "0700",
    "--dir",
    box,
    "--bind-try",
    host,
    box,
  ];
  const W = { host: "/h/w", box: "/work", mode: "rw" } as const;

  it("adds nothing to a box where nothing sealed lies deeper than a write mount's own entries", () => {
    expect(mountArgs(SPEC.mounts, SPEC.hide, KINDS)).toEqual([
      "--bind",
      "/srv/trees/r1",
      "/work",
      "--ro-bind",
      "/srv/deps/nm",
      "/work/node_modules",
      "--tmpfs",
      "/work/.git",
      "--remount-ro",
      "/work/.git",
      "--ro-bind",
      "/dev/null",
      "/work/.env",
    ]);
  });

  it("pins every folder above a read-only mount, shallow first, before that mount", () => {
    expect(mountArgs([W, { host: "/h/ro", box: "/work/a/b/ro", mode: "ro" }])).toEqual(
      [
        ["--bind", "/h/w", "/work"],
        pin("/h/w/a", "/work/a"),
        pin("/h/w/a/b", "/work/a/b"),
        ["--ro-bind", "/h/ro", "/work/a/b/ro"],
      ].flat(),
    );
  });

  it("pins a folder once, however many sealed paths lie in it", () => {
    const mounts = [
      W,
      { host: "/h/1", box: "/work/a/1", mode: "ro" },
      { host: "/h/2", box: "/work/a/b/2", mode: "ro" },
    ] as const;
    expect(mountArgs(mounts, ["/work/a/.env"], new Map([["/work/a/.env", "file"]]))).toEqual(
      [
        ["--bind", "/h/w", "/work"],
        pin("/h/w/a", "/work/a"),
        pin("/h/w/a/b", "/work/a/b"),
        ["--ro-bind", "/h/1", "/work/a/1"],
        ["--ro-bind", "/h/2", "/work/a/b/2"],
        ["--ro-bind", "/dev/null", "/work/a/.env"],
      ].flat(),
    );
  });

  it("pins the folders above a hidden path, but none for one the host does not have", () => {
    const hide = ["/work/a/.git", "/work/b/.env"];
    expect(mountArgs([W], hide, new Map([["/work/a/.git", "dir"]]))).toEqual(
      [
        ["--bind", "/h/w", "/work"],
        pin("/h/w/a", "/work/a"),
        ["--tmpfs", "/work/a/.git", "--remount-ro", "/work/a/.git"],
      ].flat(),
    );
  });

  it("pins through nested write mounts, each folder right after the mount it lies in", () => {
    expect(
      mountArgs([
        W,
        { host: "/h/other", box: "/other", mode: "rw" },
        { host: "/h/m", box: "/work/x/m", mode: "rw" },
        { host: "/h/ro", box: "/work/x/m/y/ro", mode: "ro" },
      ]),
    ).toEqual(
      [
        ["--bind", "/h/w", "/work"],
        pin("/h/w/x", "/work/x"),
        ["--bind", "/h/other", "/other"],
        ["--bind", "/h/m", "/work/x/m"],
        pin("/h/m/y", "/work/x/m/y"),
        ["--ro-bind", "/h/ro", "/work/x/m/y/ro"],
      ].flat(),
    );
  });

  it("never binds a folder of a read-only mount, which would make it writable", () => {
    expect(
      mountArgs(
        [
          W,
          { host: "/h/ro", box: "/work/ro", mode: "ro" },
          { host: "/h/in", box: "/work/ro/p/in", mode: "rw" },
          { host: "/h/deep", box: "/work/ro/p/in/q/deep", mode: "ro" },
        ],
        ["/work/ro/s/.env"],
        new Map([["/work/ro/s/.env", "file"]]),
      ),
    ).toEqual(
      [
        ["--bind", "/h/w", "/work"],
        ["--ro-bind", "/h/ro", "/work/ro"],
        ["--bind", "/h/in", "/work/ro/p/in"],
        pin("/h/in/q", "/work/ro/p/in/q"),
        ["--ro-bind", "/h/deep", "/work/ro/p/in/q/deep"],
        ["--ro-bind", "/dev/null", "/work/ro/s/.env"],
      ].flat(),
    );
  });

  it("pins nothing for write mounts alone, or for a read-only mount outside them", () => {
    expect(
      mountArgs([
        W,
        { host: "/h/m", box: "/work/x/m", mode: "rw" },
        { host: "/h/ro", box: "/far/away/ro", mode: "ro" },
      ]),
    ).toEqual([
      "--bind",
      "/h/w",
      "/work",
      "--bind",
      "/h/m",
      "/work/x/m",
      "--ro-bind",
      "/h/ro",
      "/far/away/ro",
    ]);
  });
});

describe("boxPasswd", () => {
  it("names the worker uid and gid with no login shell", () => {
    expect(boxPasswd(1001, 1002, "/home/fck")).toEqual({
      passwd: "fck:x:1001:1002::/home/fck:/usr/sbin/nologin\n",
      group: "fck:x:1002:\n",
    });
  });
});

describe("hiddenKinds", () => {
  it("looks each hidden path up through its mount and drops missing ones", () => {
    const seen: Array<string> = [];
    const kinds = hiddenKinds(SPEC, (host) => {
      seen.push(host);
      return host.endsWith(".git") ? "dir" : undefined;
    });
    expect(seen).toEqual(["/srv/trees/r1/.git", "/srv/trees/r1/.env"]);
    expect([...kinds]).toEqual([["/work/.git", "dir"]]);
  });
});

describe("buildBwrapArgs with a broker", () => {
  const withBroker = buildBwrapArgs(
    { ...SPEC, broker: { host: "/run/fck/box-impl-1/broker.sock", box: "/run/fck/broker.sock" } },
    HOST,
    KINDS,
  );

  it("binds the broker socket and the MCP bridge before the spec mounts", () => {
    const at = (needle: ReadonlyArray<string>) =>
      withBroker.findIndex((_, i) => needle.every((part, k) => withBroker[i + k] === part));
    const socket = at(["--bind", "/run/fck/box-impl-1/broker.sock", "/run/fck/broker.sock"]);
    const bridge = at(["--ro-bind", "/opt/fck/lib/mcp-bridge.ts", "/opt/fck/mcp-bridge.mts"]);
    expect(socket).toBeGreaterThan(0);
    expect(bridge).toBeGreaterThan(0);
    // What the bridge imports, beside it.
    expect(at(["--ro-bind", "/opt/fck/lib/files", "/opt/fck/files"])).toBeGreaterThan(0);
    expect(socket).toBeLessThan(at(["--bind", "/srv/trees/r1", "/work"]));
  });

  it("mounts neither without a broker", () => {
    const args = buildBwrapArgs(SPEC, HOST, KINDS);
    expect(args).not.toContain("/run/fck/broker.sock");
    expect(args).not.toContain("/opt/fck/mcp-bridge.mts");
    expect(args).not.toContain("/opt/fck/files");
  });
});
