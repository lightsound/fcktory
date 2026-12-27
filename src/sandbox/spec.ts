import { normalizeHost } from "./connect-policy.ts";
import type { BoxSpec, Mount } from "./types.ts";

/** C0 controls and DEL: anything that is neither printable ASCII nor beyond ASCII. */
const SEGMENT_FORBIDDEN = /[^\x20-\x7e\u0080-\uffff]/;

/** An absolute path with no empty, `.` or `..` segment, no trailing slash and no control characters. */
export const isCleanAbsolute = (path: string): boolean => {
  if (path === "/") return true;
  if (!path.startsWith("/") || SEGMENT_FORBIDDEN.test(path)) return false;
  return path
    .slice(1)
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
};

/** Whether `child` is `parent` or lies below it (both clean absolute paths). */
export const isWithin = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The driver sets these itself for proxy boxes and clears them otherwise. */
const PROXY_KEYS = new Set(["http_proxy", "https_proxy", "all_proxy", "no_proxy"]);
/** Box paths the drivers populate themselves. */
const RESERVED = [
  "/proc",
  "/dev",
  "/usr",
  "/etc",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/opt/fck",
  "/run/fck",
];

/** The one reserved box path a broker socket may use (Linux). */
const BROKER_BOX = "/run/fck/broker.sock";

const isLimit = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

const mountProblems = (mounts: ReadonlyArray<Mount>): ReadonlyArray<string> =>
  mounts.flatMap((mount, index) => {
    const where = `mount ${index} (${JSON.stringify(mount.box)})`;
    if (!isCleanAbsolute(mount.host) || !isCleanAbsolute(mount.box) || mount.box === "/") {
      return [`${where}: host and box must be clean absolute paths other than /`];
    }
    if (mount.mode !== "ro" && mount.mode !== "rw") return [`${where}: mode must be ro or rw`];
    if (RESERVED.some((reserved) => isWithin(mount.box, reserved))) {
      return [`${where}: box path is reserved for the driver`];
    }
    if (mounts.some((other, at) => at < index && other.box === mount.box)) {
      return [`${where}: box path mounted twice`];
    }
    const containers = mounts.filter(
      (other) => other.box !== mount.box && other.box !== "/" && isWithin(mount.box, other.box),
    );
    if (containers.some((other) => !mounts.slice(0, index).some((m) => m.box === other.box))) {
      return [`${where}: must come after the mount that contains it`];
    }
    return [];
  });

/** Every reason the spec cannot be opened; empty when it can. */
export const validateSpec = (spec: BoxSpec): ReadonlyArray<string> => {
  const boxes = spec.mounts.map((mount) => mount.box);
  const inMount = (path: string) => boxes.some((box) => isWithin(path, box));
  const problems: Array<string> = [];
  if (!ID.test(spec.id)) problems.push("id must match ^[a-z0-9][a-z0-9-]{0,31}$");
  if (!isCleanAbsolute(spec.argv[0]) || spec.argv.some((arg) => arg.includes("\u0000"))) {
    problems.push("argv[0] must be a clean absolute path and no argv entry may hold NUL");
  }
  if (!isCleanAbsolute(spec.cwd) || !(spec.cwd === "/tmp" || inMount(spec.cwd))) {
    problems.push("cwd must be /tmp or a clean absolute path inside a mount");
  }
  problems.push(...mountProblems(spec.mounts));
  for (const path of spec.hide) {
    if (!isCleanAbsolute(path) || !boxes.some((box) => box !== path && isWithin(path, box))) {
      problems.push(`hide ${JSON.stringify(path)} must lie strictly inside a mount`);
    }
  }
  for (const [key, value] of Object.entries(spec.env)) {
    if (!ENV_KEY.test(key) || PROXY_KEYS.has(key.toLowerCase()) || value.includes("\u0000")) {
      problems.push(`env ${JSON.stringify(key)} is not allowed`);
    }
  }
  if (spec.network.kind === "proxy") {
    const hosts = spec.network.allowHosts;
    if (
      hosts.length === 0 ||
      new Set(hosts).size !== hosts.length ||
      hosts.some((host) => normalizeHost(host) !== host)
    ) {
      problems.push("allowHosts must be distinct, normalized host names, at least one");
    }
  }
  if (spec.macServesLoopback === true && spec.network.kind !== "proxy") {
    problems.push("macServesLoopback needs a proxy network");
  }
  if (spec.broker !== undefined) {
    const { host, box } = spec.broker;
    const reserved = box !== BROKER_BOX && RESERVED.some((path) => isWithin(box, path));
    if (
      !isCleanAbsolute(host) ||
      !isCleanAbsolute(box) ||
      box === "/" ||
      inMount(box) ||
      reserved
    ) {
      problems.push("broker must be clean absolute paths outside mounts and reserved paths");
    }
  }
  for (const [key, value] of Object.entries(spec.limits)) {
    if (!isLimit(value)) problems.push(`${key} must be a positive safe integer`);
  }
  return problems;
};

/** The host path behind a box path, through the deepest mount containing it. */
export const hostPathOf = (mounts: ReadonlyArray<Mount>, boxPath: string): string | undefined => {
  // A valid spec lists a nested mount after its parent, so the last match is the deepest.
  const mount = mounts.findLast((candidate) => isWithin(boxPath, candidate.box));
  return mount === undefined ? undefined : mount.host + boxPath.slice(mount.box.length);
};

/**
 * Host paths that are symlinks between a nested mount or hidden path and the
 * mount containing it (audit B5, H3). The tree inside a mount is the box's own
 * work, so a link there could carry a nested mount (Mac: its allow rule; Linux:
 * the bind source, the place it is put, the folders pinned above it) or a hidden
 * path out of it; drivers refuse to open on any.
 */
export const nestedSymlinks = (
  spec: Pick<BoxSpec, "mounts" | "hide">,
  isSymlink: (hostPath: string) => boolean,
): ReadonlyArray<string> => {
  const targets = [
    ...spec.mounts.flatMap((mount, index) => {
      const containers = spec.mounts.slice(0, index);
      // Where it is put, too: a mount from elsewhere lands on a path of its container's tree.
      const place = hostPathOf(containers, mount.box) ?? mount.host;
      return [mount.host, place].map((host) => ({ host, containers }));
    }),
    ...spec.hide.flatMap((path) => {
      const host = hostPathOf(spec.mounts, path);
      return host === undefined ? [] : [{ host, containers: spec.mounts }];
    }),
  ];
  const found = new Set<string>();
  for (const { host, containers } of targets) {
    // Any containing mount will do: a deeper one is itself checked against the shallower.
    const root = containers
      .map((mount) => mount.host)
      .find((candidate) => candidate !== host && isWithin(host, candidate));
    if (root === undefined) continue;
    const prefix = root === "/" ? "" : root;
    const tail = host.slice(prefix.length + 1).split("/");
    for (let end = 1; end <= tail.length; end += 1) {
      const path = `${prefix}/${tail.slice(0, end).join("/")}`;
      if (isSymlink(path)) found.add(path);
    }
  }
  return [...found];
};
