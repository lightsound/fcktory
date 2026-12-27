import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  decideConnect,
  isForbiddenAddress,
  normalizeHost,
  pickAddress,
  proxyAuthMatches,
  splitHead,
  statusLine,
} from "../../src/sandbox/connect-policy.ts";

const ALLOW = new Set(["api.anthropic.com", "statsig.anthropic.com"]);
const head = (line: string, ...headers: ReadonlyArray<string>) =>
  [line, ...headers, "", ""].join("\r\n");

describe("normalizeHost", () => {
  it.each([
    ["api.anthropic.com", "api.anthropic.com"],
    ["API.Anthropic.COM", "api.anthropic.com"],
    ["api.anthropic.com.", "api.anthropic.com"],
    ["a-b.c0.example", "a-b.c0.example"],
    [`${"a".repeat(63)}.com`, `${"a".repeat(63)}.com`],
  ])("accepts %s as %s", (raw, expected) => {
    expect(normalizeHost(raw)).toBe(expected);
  });

  it.each([
    "",
    ".",
    "localhost",
    "com",
    "api..anthropic.com",
    "api.anthropic.com..",
    ".api.anthropic.com",
    "-api.anthropic.com",
    "api-.anthropic.com",
    "api.anthropic.-com",
    "api_x.anthropic.com",
    "api.anthropic.com:443",
    "user@api.anthropic.com",
    "api.anthropic.com%2e",
    "api anthropic.com",
    "api.anthropic.com\u0000",
    "api.anthropic.com\r\n",
    "ａpi.anthropic.com",
    "xn--api.anthropic.com\u200b",
    "[::1]",
    "127.0.0.1",
    "127.1",
    "2852039166",
    "0x7f.1",
    "0x7f000001",
    "1.2.3.0x4",
    "example.123",
    "example.0x",
    `${"a".repeat(64)}.com`,
    `${"a.".repeat(126)}com`,
  ])("rejects %j", (raw) => {
    expect(normalizeHost(raw)).toBeUndefined();
  });

  it("accepts exactly 253 characters and rejects 254", () => {
    const label = "a".repeat(61);
    const at253 = `${label}.${label}.${label}.${label}a.coma`;
    expect(at253).toHaveLength(253);
    expect(normalizeHost(at253)).toBe(at253);
    expect(normalizeHost(`a${at253}`)).toBeUndefined();
  });

  it("is idempotent", () => {
    fc.assert(
      fc.property(fc.domain(), (domain) => {
        const once = normalizeHost(domain);
        if (once !== undefined) expect(normalizeHost(once)).toBe(once);
      }),
    );
  });
});

describe("decideConnect", () => {
  it("allows CONNECT to an allowed host on 443", () => {
    expect(decideConnect(head("CONNECT api.anthropic.com:443 HTTP/1.1", "Host: x"), ALLOW)).toEqual(
      {
        allow: true,
        host: "api.anthropic.com",
        port: 443,
      },
    );
  });

  it("normalizes the host before matching", () => {
    expect(decideConnect(head("CONNECT API.anthropic.com.:443 HTTP/1.0"), ALLOW)).toEqual({
      allow: true,
      host: "api.anthropic.com",
      port: 443,
    });
  });

  it.each([
    ["GET http://api.anthropic.com/ HTTP/1.1", 405],
    ["connect api.anthropic.com:443 HTTP/1.1", 405],
    ["POST api.anthropic.com:443 HTTP/1.1", 405],
    ["CONNECT api.anthropic.com:443 HTTP/2", 400],
    ["CONNECT api.anthropic.com:443", 400],
    ["CONNECT  api.anthropic.com:443 HTTP/1.1", 400],
    ["CONNECT api.anthropic.com:443 HTTP/1.1 extra", 400],
    ["CONNECT api.anthropic.com HTTP/1.1", 400],
    ["CONNECT api.anthropic.com:80 HTTP/1.1", 403],
    ["CONNECT api.anthropic.com:0443 HTTP/1.1", 403],
    ["CONNECT api.anthropic.com:443443 HTTP/1.1", 403],
    ["CONNECT api.anthropic.com: HTTP/1.1", 403],
    ["CONNECT api.anthropic.com:+443 HTTP/1.1", 403],
    ["CONNECT example.com:443 HTTP/1.1", 403],
    ["CONNECT anthropic.com:443 HTTP/1.1", 403],
    ["CONNECT evil.api.anthropic.com:443 HTTP/1.1", 403],
    ["CONNECT api.anthropic.com.evil.com:443 HTTP/1.1", 403],
    ["CONNECT 169.254.169.254:443 HTTP/1.1", 403],
    ["CONNECT 127.1:443 HTTP/1.1", 403],
    ["CONNECT [::1]:443 HTTP/1.1", 403],
    ["CONNECT [fd20:ce::254]:443 HTTP/1.1", 403],
    ["CONNECT user@api.anthropic.com:443 HTTP/1.1", 403],
  ])("refuses %j with %i", (line, status) => {
    const decision = decideConnect(head(line), ALLOW);
    expect(decision.allow).toBe(false);
    if (!decision.allow) {
      expect(decision.status).toBe(status);
      expect(decision.reason).not.toBe("");
    }
  });

  it("refuses a head that is not terminated by an empty line", () => {
    const decision = decideConnect("CONNECT api.anthropic.com:443 HTTP/1.1\r\n", ALLOW);
    expect(decision).toMatchObject({ allow: false, status: 400 });
  });

  it("refuses control characters anywhere in the head", () => {
    for (const bad of ["\u0000", "\u007f", "\u001b", "\u0085"]) {
      const decision = decideConnect(
        head("CONNECT api.anthropic.com:443 HTTP/1.1", `X: a${bad}b`),
        ALLOW,
      );
      expect(decision).toMatchObject({ allow: false, status: 400 });
    }
  });

  it("refuses a bare LF line ending", () => {
    const decision = decideConnect("CONNECT api.anthropic.com:443 HTTP/1.1\n\n", ALLOW);
    expect(decision).toMatchObject({ allow: false, status: 400 });
  });

  it("allows nothing when the allow list is empty", () => {
    fc.assert(
      fc.property(fc.domain(), (domain) => {
        const decision = decideConnect(head(`CONNECT ${domain}:443 HTTP/1.1`), new Set());
        expect(decision.allow).toBe(false);
      }),
    );
  });

  it("only ever allows a host from the allow list, on 443", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary-ascii" }), (raw) => {
        const decision = decideConnect(raw, ALLOW);
        if (decision.allow) {
          expect(ALLOW.has(decision.host)).toBe(true);
          expect(decision.port).toBe(443);
        }
      }),
    );
  });
});

describe("isForbiddenAddress", () => {
  it.each([
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "10.255.255.255",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.255",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fd20:ce::254",
    "fdff:ffff::1",
    "fe80::1",
    "febf::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::FFFF:169.254.169.254",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::10.0.0.1",
    "2002:7f00:0001::",
    "2002:a9fe:a9fe:1234::1",
    "not-an-ip",
    "",
    "1.2.3",
    "01.2.3.4",
  ])("forbids %s", (ip) => {
    expect(isForbiddenAddress(ip, [])).toBe(true);
  });

  it.each([
    "1.1.1.1",
    "8.8.8.8",
    "9.255.255.255",
    "11.0.0.0",
    "100.63.255.255",
    "100.128.0.0",
    "126.255.255.255",
    "128.0.0.0",
    "169.253.255.255",
    "169.255.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.0.1.0",
    "192.167.255.255",
    "192.169.0.0",
    "198.17.255.255",
    "198.20.0.0",
    "223.255.255.255",
    "160.79.104.10",
    "2607:6bc0::10",
    "2001:4860:4860::8888",
    "fbff:ffff::1",
    "fec0::1",
    "::ffff:1.1.1.1",
    "64:ff9b::101:101",
    "2002:0101:0101::1",
  ])("permits %s", (ip) => {
    expect(isForbiddenAddress(ip, [])).toBe(false);
  });

  it("forbids the host's own addresses, in any IPv6 spelling", () => {
    expect(isForbiddenAddress("34.84.1.2", ["34.84.1.2"])).toBe(true);
    expect(isForbiddenAddress("34.84.1.3", ["34.84.1.2"])).toBe(false);
    expect(isForbiddenAddress("2600:1900:0:0::1", ["2600:1900::1"])).toBe(true);
    expect(isForbiddenAddress("2600:1900::1", ["2600:1900:0000:0000:0000:0000:0000:0001"])).toBe(
      true,
    );
    expect(isForbiddenAddress("::ffff:34.84.1.2", ["34.84.1.2"])).toBe(true);
    expect(isForbiddenAddress("2600:1900::2", ["2600:1900::1"])).toBe(false);
  });

  it("judges an IPv4-mapped address as its IPv4 address", () => {
    fc.assert(
      fc.property(fc.ipV4(), (v4) => {
        expect(isForbiddenAddress(`::ffff:${v4}`, [])).toBe(isForbiddenAddress(v4, []));
      }),
    );
  });
});

describe("proxyAuthMatches", () => {
  const token = "0123456789abcdef0123456789abcdef";
  const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString("base64")}`;
  const withAuth = (...headers: ReadonlyArray<string>) =>
    head("CONNECT api.anthropic.com:443 HTTP/1.1", ...headers);

  it("accepts the box's token as the fck user", () => {
    expect(proxyAuthMatches(withAuth(`Proxy-Authorization: ${basic(`fck:${token}`)}`), token)).toBe(
      true,
    );
    expect(proxyAuthMatches(withAuth(`proxy-authorization:${basic(`fck:${token}`)}`), token)).toBe(
      true,
    );
    expect(
      proxyAuthMatches(
        withAuth("Host: x", `PROXY-AUTHORIZATION:  ${basic(`fck:${token}`)} `),
        token,
      ),
    ).toBe(true);
  });

  it.each([
    [[]],
    [[`Proxy-Authorization: ${basic(`fck:${token}x`)}`]],
    [[`Proxy-Authorization: ${basic(`fck:${token.slice(1)}`)}`]],
    [[`Proxy-Authorization: ${basic(`other:${token}`)}`]],
    [[`Proxy-Authorization: Bearer ${token}`]],
    [[`Authorization: ${basic(`fck:${token}`)}`]],
    [[`X-Proxy-Authorization: ${basic(`fck:${token}`)}`]],
    [
      [
        `Proxy-Authorization: ${basic(`fck:${token}`)}`,
        `Proxy-Authorization: ${basic(`fck:${token}`)}`,
      ],
    ],
  ])("refuses %j", (headers) => {
    expect(proxyAuthMatches(withAuth(...headers), token)).toBe(false);
  });

  it("never matches an empty token", () => {
    expect(proxyAuthMatches(withAuth(`Proxy-Authorization: ${basic("fck:")}`), "")).toBe(false);
  });
});

describe("connect-policy: boundaries found by mutation", () => {
  it.each(["a.com", "x.y.example", "example.a1", "example.12a", "example.0xz", "a-1.b2"])(
    "accepts the host %s",
    (host) => {
      expect(normalizeHost(host)).toBe(host);
    },
  );

  it("refuses a head whose request line runs into the terminator", () => {
    expect(decideConnect("CONNECT api.anthropic.com:443 HTTP/1.1abcd", ALLOW)).toEqual({
      allow: false,
      status: 400,
      reason: "request head is not terminated",
    });
  });

  it.each([
    ["CONNECT api.anthropic.com:443 HTTP/1.1\nX: y\r\n\r\n", "bare CR or LF in request head"],
    ["CONNECT api.anthropic.com:443 HTTP/1.1\rX: y\r\n\r\n", "bare CR or LF in request head"],
    [
      "CONNECT api.anthropic.com:443 HTTP/1.1\r\nX: \u0001\r\n\r\n",
      "control character in request head",
    ],
    ["GET / HTTP/1.1\r\n\r\n", "only CONNECT is allowed"],
    ["CONNECT a b c d\r\n\r\n", "malformed request line"],
    ["CONNECT api.anthropic.com:443 HTTP/2\r\n\r\n", "unsupported version"],
    ["CONNECT api.anthropic.com HTTP/1.1\r\n\r\n", "target has no port"],
    ["CONNECT api.anthropic.com:80 HTTP/1.1\r\n\r\n", "only port 443 is allowed"],
    ["CONNECT 10.0.0.1:443 HTTP/1.1\r\n\r\n", "target is not a host name"],
    ["CONNECT example.com:443 HTTP/1.1\r\n\r\n", "host example.com is not allowed"],
  ])("gives the reason for %j", (raw, reason) => {
    const decision = decideConnect(raw, ALLOW);
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.reason).toBe(reason);
  });

  it("does not take the request line for a Proxy-Authorization header", () => {
    const token = "t".repeat(32);
    const value = `Basic ${Buffer.from(`fck:${token}`).toString("base64")}`;
    expect(proxyAuthMatches(`Proxy-Authorization: ${value}\r\n\r\n`, token)).toBe(false);
  });

  it("counts only header lines with a colon", () => {
    const token = "t".repeat(32);
    const value = `Basic ${Buffer.from(`fck:${token}`).toString("base64")}`;
    const raw = head(
      "CONNECT api.anthropic.com:443 HTTP/1.1",
      "Proxy-AuthorizationX",
      `Proxy-Authorization: ${value}`,
    );
    expect(proxyAuthMatches(raw, token)).toBe(true);
  });

  it.each([
    ["2600::ffff:7f00:1", false],
    ["::7f00:1", true],
    ["::1234:7f00:1", true],
    ["1::ffff:7f00:1", true],
    ["ff:ffff::1", true],
    ["100::1", false],
    ["164:ff9b::a9fe:a9fe", false],
    ["2600:ff9b::a9fe:a9fe", false],
  ] as const)("judges %s as forbidden: %s", (ip, forbidden) => {
    expect(isForbiddenAddress(ip, [])).toBe(forbidden);
  });

  it("compares the host's own IPv6 addresses group by group", () => {
    expect(isForbiddenAddress("2600:c:3::", ["2600:1:17::"])).toBe(false);
    expect(isForbiddenAddress("2600:1:23::", ["2600:1:23::", "not-an-ip"])).toBe(true);
  });
});

describe("statusLine", () => {
  it.each([
    [400, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"],
    [403, "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"],
    [405, "HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n"],
    [
      407,
      'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fck"\r\nConnection: close\r\n\r\n',
    ],
    [502, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"],
  ] as const)("answers %i", (status, text) => {
    expect(statusLine(status)).toBe(text);
  });
});

describe("splitHead", () => {
  it("waits for the blank line, then splits off what follows", () => {
    expect(splitHead(Buffer.from("CONNECT a:443 HTTP/1.1\r\n"))).toBe("more");
    expect(splitHead(Buffer.from("CONNECT a:443 HTTP/1.1\r\n\r\nrest"))).toEqual({
      head: "CONNECT a:443 HTTP/1.1\r\n\r\n",
      rest: Buffer.from("rest"),
    });
  });

  it("gives up after 8 KiB without a blank line, not before", () => {
    expect(splitHead(Buffer.alloc(8192, 97))).toBe("more");
    expect(splitHead(Buffer.alloc(8193, 97))).toBe("too-large");
  });

  it("refuses a complete head longer than 8 KiB, blank line included", () => {
    const line = "CONNECT a:443 HTTP/1.1\r\nX: ";
    const exactly = (total: number) =>
      Buffer.from(`${line}${"a".repeat(total - line.length - 4)}\r\n\r\nrest`);
    expect(splitHead(exactly(8192))).toMatchObject({ rest: Buffer.from("rest") });
    expect(splitHead(exactly(8193))).toBe("too-large");
    expect(splitHead(exactly(20_000))).toBe("too-large");
  });
});

describe("pickAddress", () => {
  it("takes the first address only when every address is allowed", () => {
    expect(pickAddress(["160.79.104.10", "160.79.104.11"], [])).toBe("160.79.104.10");
    expect(pickAddress(["160.79.104.10", "10.0.0.1"], [])).toBeUndefined();
    expect(pickAddress([], [])).toBeUndefined();
    expect(pickAddress(["160.79.104.10"], ["160.79.104.10"])).toBeUndefined();
  });
});
