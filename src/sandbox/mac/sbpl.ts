/**
 * The Seatbelt profile of a Mac box (docs/design/m2-sandbox.md §6): a
 * `(deny default)` whitelist in which every path is a `-D` parameter, so no
 * path can inject SBPL. Paths must already be canonical (see `paths.ts`).
 */
import { isWithin } from "../spec.ts";
import type { BoxSpec } from "../types.ts";

interface ProfileInput {
  readonly reads: ReadonlyArray<string>;
  readonly writes: ReadonlyArray<string>;
  readonly hide: ReadonlyArray<string>;
  /** Broker Unix sockets the box may connect to. */
  readonly brokers?: ReadonlyArray<string>;
  /** See PREFERENCES. */
  readonly preferences?: boolean;
  /** See SERVES; without a proxy network it adds nothing. */
  readonly servesLoopback?: boolean;
  /** See `browses`: the ports of an app, for a box with a browser. */
  readonly appPorts?: ReadonlyArray<number>;
  /** `loopback`: a Tool Box; `proxy`: an AI Box reaching only its proxy's port. */
  readonly network:
    | { readonly kind: "none" }
    | { readonly kind: "loopback" }
    | { readonly kind: "proxy"; readonly port: number };
}

/**
 * System locations every process needs to start (dyld cache, libraries, `/dev/null`).
 * `/dev/fd` names the descriptors a process has already, and nothing more: a login is read from
 * one (claude/adapter.ts), and a shell's `<(…)` is one.
 * `launchctl` is refused as a speed bump only: launchd's GUI domain stays readable
 * through the inherited bootstrap port (capabilities.hidesHostServices is false).
 * Fcntls 64 (F_SETPROTECTIONCLASS), 80 (F_MAKECOMPRESSED, which empties a file) and 110
 * (F_TRANSFEREXTENTS) change a file through a descriptor opened to read. Neither
 * `(deny default)` nor a denied `file-write*` covers them, so they are refused by name.
 */
const SYSTEM = `(allow process-exec process-fork)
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

/** `/etc` is a link to `/private/etc`: following it takes its metadata, not its contents. */
const ETC_LINK = '(allow file-read-metadata (literal "/etc"))';

/**
 * What codex 0.179.0 needs to start: it asks for managed preferences, and gives up when it
 * cannot. The service checks `user-preference-read` itself, which stays denied, so the box
 * is told of no preference (measured 2026-12-22 with `defaults read`).
 */
const PREFERENCES = [
  ETC_LINK,
  '(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))',
  '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))',
];

/**
 * What agy 1.6.2 needs to start: it looks `localhost` up and listens on a free port of
 * 127.0.0.1. Seatbelt cannot keep a box from taking a port of its choice or from listening
 * on 0.0.0.0, so whoever reaches this Mac may reach the box; the box itself reaches no more
 * than before (docs/research/2026-12-23-agy-fake-server.md).
 */
const SERVES = [
  '(allow file-read* (literal "/private/etc/hosts"))',
  '(allow network-bind network-inbound (local tcp4 "localhost:*"))',
];

/**
 * What Chromium needs (#58), measured 2026-12-27 with Chrome Headless Shell
 * 159.0.8154.112: its processes find each other by a Mach name of their own. And what an app and
 * a page of it need: to listen on these ports, and to reach them. The host's loopback is the
 * box's too, so every other port stays shut.
 */
const browses = (ports: ReadonlyArray<number>): ReadonlyArray<string> => {
  if (!ports.every((port) => Number.isInteger(port) && port >= 1024 && port <= 65535))
    throw new Error(`bad app ports ${ports.join()}`);
  return [
    ETC_LINK,
    // The second for curl, which ends without it.
    '(allow file-read* (literal "/private/etc/hosts") (literal "/private/etc/ssl/openssl.cnf"))',
    '(allow mach-register mach-lookup (global-name-regex #"^org\\.chromium\\.Chromium\\.MachPortRendezvousServer\\.[0-9]+$"))',
    ...ports.flatMap((port) => [
      `(allow network-bind network-inbound (local tcp "localhost:${port}"))`,
      `(allow network-outbound (remote tcp "localhost:${port}"))`,
    ]),
  ];
};

/** Every proper ancestor of a canonical path, `/` first. */
export const ancestorsOf = (path: string): ReadonlyArray<string> => {
  if (path === "/") return [];
  const segments = path.slice(1).split("/");
  return segments.map((_, i) => `/${segments.slice(0, i).join("/")}`);
};

export const buildSeatbeltProfile = (
  input: ProfileInput,
): { readonly profile: string; readonly params: ReadonlyArray<readonly [string, string]> } => {
  if (input.network.kind === "proxy") {
    const { port } = input.network;
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error(`bad proxy port ${port}`);
  }
  const params: Array<readonly [string, string]> = [];
  const param = (prefix: string, value: string, index: number) => {
    const name = `${prefix}${index}`;
    params.push([name, value]);
    return `(param "${name}")`;
  };
  const reads = input.reads.map((path, i) => param("R", path, i));
  const writes = input.writes.map((path, i) => param("W", path, i));
  const depth = (path: string) => (path === "/" ? 0 : path.split("/").length);
  const mountsByDepth = [
    ...input.reads.map((path, i) => ({ path, name: reads[i]!, write: false })),
    ...input.writes.map((path, i) => ({ path, name: writes[i]!, write: true })),
  ].toSorted((a, b) => depth(a.path) - depth(b.path));
  const hidden = input.hide.map((path, i) => param("H", path, i));
  const brokers = (input.brokers ?? []).map((path, i) => param("B", path, i));
  const insideWrites = (path: string) =>
    input.writes.some((root) => root !== path && isWithin(path, root));
  /** Read mounts a write mount contains: writable unless denied after that write allow. */
  const sheltered = new Set(input.reads.filter(insideWrites));
  const between = [
    ...new Set(
      [...input.hide, ...sheltered].flatMap((path) => ancestorsOf(path).filter(insideWrites)),
    ),
  ].map((path, i) => param("P", path, i));
  const ancestors = [
    ...new Set([...input.reads, ...input.writes].flatMap((path) => ancestorsOf(path))),
  ].map((path, i) => param("A", path, i));
  const serves = input.servesLoopback === true && input.network.kind === "proxy";
  const lines = [
    "(version 1)",
    "(deny default)",
    SYSTEM.trimEnd(),
    ...(input.preferences === true ? PREFERENCES : []),
    ...(serves ? [...(input.preferences === true ? [] : [ETC_LINK]), ...SERVES] : []),
    ...ancestors.map((name) => `(allow file-read-metadata (literal ${name}))`),
    // Shallow mounts first: Seatbelt's last match wins, so a deeper mount overrides its container.
    ...mountsByDepth.flatMap(({ path, name, write }) =>
      write
        ? [
            `(allow file-read* file-write* (subpath ${name}))`,
            `(allow network-bind network-inbound network-outbound (local unix-socket (subpath ${name})) (remote unix-socket (subpath ${name})))`,
          ]
        : [
            `(allow file-read* (subpath ${name}))`,
            ...(sheltered.has(path)
              ? [
                  `(deny file-write* (subpath ${name}))`,
                  `(deny network-bind (local unix-socket (subpath ${name})))`,
                ]
              : []),
          ],
    ),
    ...brokers.map(
      (name) => `(allow network-outbound (remote unix-socket (path-literal ${name})))`,
    ),
    ...hidden.map((name) => `(deny file-read* file-write* (subpath ${name}))`),
    ...hidden.map(
      (name) =>
        `(deny network-bind network-inbound network-outbound (local unix-socket (subpath ${name})) (remote unix-socket (subpath ${name})))`,
    ),
    // A hidden path or sheltered read mount, and the roots it lies in, must not be renamed or replaced.
    ...[...hidden, ...between, ...writes].map(
      (name) => `(deny file-write-unlink file-write-create (literal ${name}))`,
    ),
  ];
  if (input.appPorts !== undefined) lines.push(...browses(input.appPorts));
  if (input.network.kind === "proxy") {
    lines.push(`(allow network-outbound (remote ip "localhost:${input.network.port}"))`);
  }
  if (input.network.kind === "loopback") {
    lines.push(
      '(allow network-bind network-inbound (local ip "localhost:*"))',
      '(allow network-outbound (remote ip "localhost:*"))',
    );
  }
  return { profile: `${lines.join("\n")}\n`, params };
};

const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/** The environment of a Mac box: the spec's, its own TMPDIR, and the proxy variables. */
export const macEnv = (
  env: Readonly<Record<string, string>>,
  boxTmp: string,
  proxyUrl: string | undefined,
): Record<string, string> => ({
  ...env,
  TMPDIR: `${boxTmp}/`,
  ...(proxyUrl === undefined
    ? {}
    : {
        ...Object.fromEntries(PROXY_KEYS.map((key) => [key, proxyUrl])),
        NO_PROXY: "",
        no_proxy: "",
      }),
});

/** The profile input of a Mac box, every path in all its spellings. */
export const macProfileInput = (
  spec: Pick<
    BoxSpec,
    "mounts" | "hide" | "broker" | "macPreferences" | "macServesLoopback" | "appPorts"
  >,
  boxTmp: string,
  network: ProfileInput["network"],
  spellings: (path: string) => ReadonlyArray<string>,
  toolReads: ReadonlyArray<string> = [],
): ProfileInput => ({
  reads: [
    ...toolReads,
    ...spec.mounts.filter((m) => m.mode === "ro").flatMap((m) => spellings(m.host)),
  ],
  ...(spec.broker === undefined ? {} : { brokers: spellings(spec.broker.host) }),
  ...(spec.macPreferences === true ? { preferences: true } : {}),
  ...(spec.macServesLoopback === true ? { servesLoopback: true } : {}),
  ...(spec.appPorts === undefined ? {} : { appPorts: spec.appPorts }),
  writes: [...spec.mounts.filter((m) => m.mode === "rw").flatMap((m) => spellings(m.host)), boxTmp],
  hide: spec.hide.flatMap(spellings),
  network,
});
