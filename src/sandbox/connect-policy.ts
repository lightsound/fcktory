import { timingSafeEqual } from "node:crypto";
import { BlockList, isIP, isIPv4 } from "node:net";

/**
 * What the per-box CONNECT proxy decides from a request head alone, before any
 * DNS lookup (docs/design/m2-sandbox.md §1). Only `CONNECT <allowed FQDN>:443`
 * passes; IP literals never do, so every allowed target goes through one
 * checked resolution.
 */
type ConnectDecision =
  | { readonly allow: true; readonly host: string; readonly port: 443 }
  | { readonly allow: false; readonly status: 400 | 403 | 405; readonly reason: string };

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A last label that WHATWG URL parsing would read as an IPv4 number (`127.1`, `0x7f.1`). */
const NUMERIC_LABEL = /^(?:0x[0-9a-f]*|[0-9]+)$/;

/**
 * The canonical spelling of a fully qualified ASCII host name, or `undefined`
 * for anything else: IP literals and their `inet_aton` short forms, single
 * labels, userinfo, ports, percent-escapes, non-ASCII and control characters.
 */
export const normalizeHost = (raw: string): string | undefined => {
  const lower = raw.toLowerCase();
  const host = lower.endsWith(".") ? lower.slice(0, -1) : lower;
  if (host.length > 253) return undefined;
  const labels = host.split(".");
  if (labels.length < 2) return undefined;
  if (!labels.every((label) => LABEL.test(label))) return undefined;
  if (NUMERIC_LABEL.test(labels[labels.length - 1]!)) return undefined;
  return host;
};

const refuse = (status: 400 | 403 | 405, reason: string): ConnectDecision => ({
  allow: false,
  status,
  reason,
});

/** Anything outside printable ASCII except the CR LF line breaks. */
const CONTROL = /[^\r\n\x20-\x7e]/;

/** Decides a request head (everything up to and including the blank line). */
export const decideConnect = (head: string, allowHosts: ReadonlySet<string>): ConnectDecision => {
  if (!head.endsWith("\r\n\r\n")) return refuse(400, "request head is not terminated");
  if (CONTROL.test(head)) return refuse(400, "control character in request head");
  const lines = head.split("\r\n");
  if (lines.some((line) => line.includes("\n") || line.includes("\r"))) {
    return refuse(400, "bare CR or LF in request head");
  }
  const parts = lines[0]!.split(" ");
  if (parts[0] !== "CONNECT") return refuse(405, "only CONNECT is allowed");
  if (parts.length !== 3) return refuse(400, "malformed request line");
  const [, target, version] = parts as [string, string, string];
  if (version !== "HTTP/1.1" && version !== "HTTP/1.0") return refuse(400, "unsupported version");
  const colon = target.lastIndexOf(":");
  if (colon === -1) return refuse(400, "target has no port");
  if (target.slice(colon + 1) !== "443") return refuse(403, "only port 443 is allowed");
  const host = normalizeHost(target.slice(0, colon));
  if (host === undefined) return refuse(403, "target is not a host name");
  if (!allowHosts.has(host)) return refuse(403, `host ${host} is not allowed`);
  return { allow: true, host, port: 443 };
};

/**
 * Whether the head carries exactly one `Proxy-Authorization: Basic` header for
 * the user `fck` with this box's token (the Mac driver's per-box proxy, whose
 * TCP port other local processes could reach).
 */
export const proxyAuthMatches = (head: string, token: string): boolean => {
  if (token === "") return false;
  const values = head
    .split("\r\n")
    .slice(1)
    .flatMap((line) => {
      const colon = line.indexOf(":");
      return colon !== -1 && line.slice(0, colon).toLowerCase() === "proxy-authorization"
        ? [line.slice(colon + 1).trim()]
        : [];
    });
  if (values.length !== 1) return false;
  const expected = Buffer.from(`Basic ${Buffer.from(`fck:${token}`).toString("base64")}`);
  const actual = Buffer.from(values[0]!);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

const V4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const V6_RANGES: ReadonlyArray<readonly [string, number]> = [
  // Unspecified, loopback and IPv4-compatible addresses; IPv4-mapped ones are judged as IPv4 first.
  ["::", 8],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
];

/**
 * One block list per family, because a BlockList also matches IPv4 addresses
 * against its IPv6 rules. Built on each call (a few microseconds), so a bad
 * range fails inside the call rather than at import.
 */
const blockList = (ranges: ReadonlyArray<readonly [string, number]>, family: "ipv4" | "ipv6") => {
  const list = new BlockList();
  for (const [network, prefix] of ranges) list.addSubnet(network, prefix, family);
  return list;
};

/** The eight 16-bit groups of a valid IPv6 address (a trailing dotted IPv4 included). */
const hextets = (ip: string): ReadonlyArray<number> => {
  let text = ip;
  const dotted = text.lastIndexOf(":");
  const tail = text.slice(dotted + 1);
  if (isIPv4(tail)) {
    const [a, b, c, d] = tail.split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [left, right] = text.split("::") as [string, string | undefined];
  const parse = (part: string | undefined) =>
    part === undefined || part === "" ? [] : part.split(":").map((group) => parseInt(group, 16));
  const head = parse(left);
  const rest = parse(right);
  return [...head, ...Array.from({ length: 8 - head.length - rest.length }, () => 0), ...rest];
};

const v4From = (high: number, low: number): string =>
  [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");

/**
 * The IPv4 address an IPv6 address carries and routes to: IPv4-mapped
 * (`::ffff:0:0/96`), NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`).
 */
const embeddedV4 = (groups: ReadonlyArray<number>): string | undefined => {
  const prefix = groups.slice(0, 6).join(":");
  if (prefix === "0:0:0:0:0:65535" || prefix === "100:65435:0:0:0:0") {
    return v4From(groups[6]!, groups[7]!);
  }
  if (groups[0] === 0x2002) return v4From(groups[1]!, groups[2]!);
  return undefined;
};

/** One spelling per address, so the host's own addresses match however they are written. */
const canonical = (ip: string): string =>
  isIPv4(ip) ? ip : (embeddedV4(hextets(ip)) ?? hextets(ip).join(":"));

/**
 * Whether the proxy must refuse to connect to a resolved address: anything
 * that is not a valid IP, loopback, private, link-local (cloud metadata),
 * multicast or reserved space, an IPv6 address embedding such an IPv4 address,
 * or one of the host's own addresses (`selfIps`).
 */
export const isForbiddenAddress = (ip: string, selfIps: ReadonlyArray<string>): boolean => {
  const family = isIP(ip);
  if (family === 0) return true;
  if (selfIps.map(canonical).includes(canonical(ip))) {
    return true;
  }
  if (family === 4) return blockList(V4_RANGES, "ipv4").check(ip, "ipv4");
  const v4 = embeddedV4(hextets(ip));
  if (v4 !== undefined) return blockList(V4_RANGES, "ipv4").check(v4, "ipv4");
  return blockList(V6_RANGES, "ipv6").check(ip, "ipv6");
};

const REASONS: Readonly<Record<400 | 403 | 405 | 407 | 502, string>> = {
  400: "Bad Request",
  403: "Forbidden",
  405: "Method Not Allowed",
  407: "Proxy Authentication Required",
  502: "Bad Gateway",
};

/** The whole answer of a refused or failed CONNECT; the proxy closes the connection after it. */
export const statusLine = (status: 400 | 403 | 405 | 407 | 502): string =>
  `HTTP/1.1 ${status} ${REASONS[status]}\r\n${
    status === 407 ? 'Proxy-Authenticate: Basic realm="fck"\r\n' : ""
  }Connection: close\r\n\r\n`;

const MAX_HEAD = 8192;

/** The request head and the bytes after it, once the blank line has arrived. */
export const splitHead = (
  buffered: Buffer,
): { readonly head: string; readonly rest: Buffer } | "more" | "too-large" => {
  const end = buffered.indexOf("\r\n\r\n");
  if (end !== -1) {
    if (end + 4 > MAX_HEAD) return "too-large";
    return {
      head: buffered.subarray(0, end + 4).toString("latin1"),
      rest: buffered.subarray(end + 4),
    };
  }
  return buffered.length > MAX_HEAD ? "too-large" : "more";
};

/** The address to connect to: the first one, and only if none of them is forbidden. */
export const pickAddress = (
  addresses: ReadonlyArray<string>,
  selfIps: ReadonlyArray<string>,
): string | undefined =>
  addresses.some((ip) => isForbiddenAddress(ip, selfIps)) ? undefined : addresses[0];
