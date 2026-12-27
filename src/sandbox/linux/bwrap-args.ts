import { ancestorsOf } from "../mac/sbpl.ts";
import { hostPathOf, isWithin } from "../spec.ts";
import type { BoxSpec, Mount } from "../types.ts";

/** What the driver knows about the Linux host when it builds a box. */
export interface LinuxHost {
  readonly arch: "aarch64" | "x86_64";
  /** The Node installation the relay runs on, mounted at `/opt/fck/node`. */
  readonly nodePrefix: string;
  /** The control-owned directory of this box: `passwd`, `group`, `proxy.sock`. */
  readonly boxDir: string;
  readonly relayScript: string;
  /** The stdio⇄HTTP MCP bridge, mounted at `/opt/fck/mcp-bridge.ts` when the box has a broker. */
  readonly bridgeScript: string;
  /** The directory of what the bridge imports, mounted beside it. */
  readonly bridgeParts: string;
}

/** What each hidden path is on the host; hidden paths that do not exist are absent. */
type HiddenKinds = ReadonlyMap<string, "dir" | "file">;

/** Looks each hidden box path up on the host through its mount (`kindOf` does the I/O). */
export const hiddenKinds = (
  spec: Pick<BoxSpec, "mounts" | "hide">,
  kindOf: (host: string) => "dir" | "file" | undefined,
): HiddenKinds =>
  new Map(
    spec.hide.flatMap((path) => {
      const host = hostPathOf(spec.mounts, path);
      const kind = host === undefined ? undefined : kindOf(host);
      return kind === undefined ? [] : [[path, kind] as const];
    }),
  );

const RELAY_PORT = "3128";
const PROXY_URL = `http://127.0.0.1:${RELAY_PORT}`;
const BOX_SOCKET = "/run/fck/proxy.sock";
const BOX_RELAY = "/opt/fck/relay.ts";
export const BOX_BRIDGE = "/opt/fck/mcp-bridge.mts";
const BOX_BRIDGE_PARTS = "/opt/fck/files";

const SYSTEM_TRY = [
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/alternatives",
  "/etc/ld.so.cache",
  "/etc/localtime",
];

/**
 * What keeps the folders between the write mount `mount` and a read-only mount or hidden
 * path from being renamed, and a fake put in their place: each is bound to itself, still
 * writable, and a mount point cannot be moved (EBUSY). Only folders whose innermost mount
 * is `mount`: a bind would open one of a read-only mount to writes.
 * `--dir` makes a folder the host lacks, with the mode bwrap gives those it makes itself;
 * `--bind-try`, because bwrap looks for the source of a `--bind` before it makes any.
 */
const pinArgs = (
  spec: Pick<BoxSpec, "mounts" | "hide">,
  hidden: HiddenKinds,
  mount: Mount,
): ReadonlyArray<string> => {
  const sealed = [
    ...spec.mounts.filter(({ mode }) => mode === "ro").map(({ box }) => box),
    ...spec.hide.filter((path) => hidden.has(path)),
  ];
  // A folder follows every folder above it, so no pin covers another.
  return [...new Set(sealed.flatMap(ancestorsOf))]
    .filter(
      (path) =>
        path !== mount.box &&
        spec.mounts.findLast((candidate) => isWithin(path, candidate.box)) === mount,
    )
    .flatMap((path) => [
      "--perms",
      "0700",
      "--dir",
      path,
      "--bind-try",
      hostPathOf(spec.mounts, path)!,
      path,
    ]);
};

/**
 * The `bwrap` argument list for a box (docs/design/m2-sandbox.md §3): an empty
 * tmpfs root with only `/usr`, a few `/etc` files, the spec's mounts and the
 * relay, no inherited environment and no shell anywhere. No `--die-with-parent`:
 * `bwrap` does not forward signals, so a graceful SIGTERM reaches the command
 * only if bwrap's death does not SIGKILL it; the cgroup reclaims everything.
 */
export const buildBwrapArgs = (
  spec: BoxSpec,
  host: LinuxHost,
  hidden: HiddenKinds,
): ReadonlyArray<string> => {
  const { options, command } = bwrapParts(spec, host, hidden);
  return [...options, "--", ...command];
};

/**
 * `buildBwrapArgs` in its two parts: the options (the environment among them),
 * which go to bwrap through a file (`--args`), and the command after `--`.
 */
export const bwrapParts = (
  spec: BoxSpec,
  host: LinuxHost,
  hidden: HiddenKinds,
): { readonly options: ReadonlyArray<string>; readonly command: ReadonlyArray<string> } => {
  const proxied = spec.network.kind === "proxy";
  const args: Array<string> = [
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--clearenv",
    "--tmpfs",
    "/",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/sbin",
    "/sbin",
    "--symlink",
    "usr/lib",
    "/lib",
  ];
  if (host.arch === "x86_64") args.push("--symlink", "usr/lib64", "/lib64");
  for (const path of SYSTEM_TRY) args.push("--ro-bind-try", path, path);
  args.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--ro-bind",
    host.nodePrefix,
    "/opt/fck/node",
    "--ro-bind",
    `${host.boxDir}/passwd`,
    "/etc/passwd",
    "--ro-bind",
    `${host.boxDir}/group`,
    "/etc/group",
  );
  if (spec.appPorts !== undefined) args.push("--ro-bind", `${host.boxDir}/hosts`, "/etc/hosts");
  if (proxied) {
    args.push("--ro-bind", host.relayScript, BOX_RELAY);
    args.push("--bind", `${host.boxDir}/proxy.sock`, BOX_SOCKET);
  }
  if (spec.broker !== undefined) {
    args.push("--ro-bind", host.bridgeScript, BOX_BRIDGE);
    args.push("--ro-bind", host.bridgeParts, BOX_BRIDGE_PARTS);
    args.push("--bind", spec.broker.host, spec.broker.box);
  }
  for (const mount of spec.mounts) {
    args.push(mount.mode === "rw" ? "--bind" : "--ro-bind", mount.host, mount.box);
    // Before the next mount: a pin put later would cover what is mounted inside the folder.
    if (mount.mode === "rw") args.push(...pinArgs(spec, hidden, mount));
  }
  for (const path of spec.hide) {
    const kind = hidden.get(path);
    if (kind === "dir") args.push("--tmpfs", path, "--remount-ro", path);
    if (kind === "file") args.push("--ro-bind", "/dev/null", path);
  }
  // The tmpfs root and the mount points bwrap made in it stay read-only; /tmp and rw mounts do not.
  args.push("--remount-ro", "/", "--chdir", spec.cwd);
  for (const [key, value] of Object.entries(spec.env)) args.push("--setenv", key, value);
  if (proxied) {
    for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
      args.push("--setenv", key, PROXY_URL);
    }
    args.push("--setenv", "NO_PROXY", "", "--setenv", "no_proxy", "");
  }
  const relay = proxied ? ["/opt/fck/node/bin/node", BOX_RELAY, BOX_SOCKET, RELAY_PORT, "--"] : [];
  return { options: args, command: [...relay, ...spec.argv] };
};

/** The box's `/etc/passwd` and `/etc/group`: one unprivileged user, no login shell. */
export const boxPasswd = (uid: number, gid: number, home: string) => ({
  passwd: `fck:x:${uid}:${gid}::${home}:/usr/sbin/nologin\n`,
  group: `fck:x:${gid}:\n`,
});

/** The `/etc/hosts` of a box with an app: servers listen on `localhost`, by its name. */
export const BOX_HOSTS = "127.0.0.1 localhost\n::1 localhost\n";
