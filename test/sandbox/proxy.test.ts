import { mkdtempSync, existsSync } from "node:fs";
import { connect, createServer, type Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Exit, Scope } from "effect";
import { openProxy, type Dialer } from "../../src/sandbox/proxy.ts";

/** An echo server on loopback standing in for the vendor API. */
let echo: Server;
let echoPort = 0;
beforeAll(async () => {
  echo = createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  echoPort = (echo.address() as { port: number }).port;
});
afterAll(() => new Promise<void>((resolve) => echo.close(() => resolve())));

interface Calls {
  readonly lookups: Array<string>;
  readonly connects: Array<readonly [string, number]>;
}

const fakeDialer = (
  addresses: ReadonlyArray<string> | Error,
  calls: Calls,
  refuse = false,
): Dialer => ({
  lookup: async (host) => {
    calls.lookups.push(host);
    if (addresses instanceof Error) throw addresses;
    return addresses;
  },
  connect: (ip, port) => {
    calls.connects.push([ip, port]);
    return connect({ host: "127.0.0.1", port: refuse ? 1 : echoPort });
  },
});

const ALLOWED = "api.anthropic.com";

/**
 * How long a test waits for the proxy to close a connection. The limits under
 * test are a few hundred ms; without them the connection never closes, so a
 * generous wait tells the two apart even on a loaded machine (no elapsed-time asserts).
 */
const PATIENCE_MS = 10_000;
const PUBLIC = "160.79.104.10";

/** Opens a proxy in a fresh scope and returns its address and the scope to close. */
const open = async (
  dialer: Dialer,
  listen: "unix" | "tcp" = "unix",
  token?: string,
  limits?: Parameters<typeof openProxy>[0]["limits"],
) => {
  const scope = Effect.runSync(Scope.make());
  const path = join(mkdtempSync(join(tmpdir(), "fck-proxy-")), "proxy.sock");
  const address = await Effect.runPromise(
    openProxy({
      listen: listen === "unix" ? { path } : { loopbackPort: true },
      allowHosts: [ALLOWED],
      dialer,
      ...(token === undefined ? {} : { token }),
      ...(limits === undefined ? {} : { limits }),
    }).pipe(Scope.provide(scope)),
  );
  return { address, scope, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
};

const dial = (address: { path: string } | { port: number }): Socket =>
  "path" in address ? connect(address.path) : connect({ host: "127.0.0.1", port: address.port });

/** Sends `request`, then `after` once the tunnel answers; resolves with everything received. */
const exchange = (address: { path: string } | { port: number }, request: string, after = "") =>
  new Promise<string>((resolve, reject) => {
    const socket = dial(address);
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
      if (after !== "" && received.includes("\r\n\r\n") && received.startsWith("HTTP/1.1 200")) {
        if (!received.endsWith(after)) {
          if (!socket.writableEnded && received.indexOf("\r\n\r\n") + 4 === received.length) {
            socket.write(after);
          }
        } else socket.end();
      }
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(received));
    socket.write(request);
    if (after === "") setTimeout(() => socket.end(), 300);
  });

const connectHead = (target: string, ...headers: ReadonlyArray<string>) =>
  [`CONNECT ${target} HTTP/1.1`, ...headers, "", ""].join("\r\n");

describe("openProxy", { timeout: 2 * PATIENCE_MS }, () => {
  it("tunnels an allowed host to the checked address on 443", async () => {
    const calls: Calls = { lookups: [], connects: [] };
    const proxy = await open(fakeDialer([PUBLIC], calls));
    const received = await exchange(proxy.address, connectHead(`${ALLOWED}:443`), "ping");
    expect(received).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping");
    expect(calls).toEqual({ lookups: [ALLOWED], connects: [[PUBLIC, 443]] });
    await proxy.close();
  });

  it("forwards bytes sent together with the head", async () => {
    const calls: Calls = { lookups: [], connects: [] };
    const proxy = await open(fakeDialer([PUBLIC], calls));
    const received = await exchange(proxy.address, `${connectHead(`${ALLOWED}:443`)}early`, "late");
    expect(received).toBe("HTTP/1.1 200 Connection Established\r\n\r\nearlylate");
    await proxy.close();
  });

  it.each([
    [`example.com:443`, 403],
    [`${ALLOWED}:80`, 403],
    [`169.254.169.254:443`, 403],
  ])("refuses %s with %i before resolving", async (target, status) => {
    const calls: Calls = { lookups: [], connects: [] };
    const proxy = await open(fakeDialer([PUBLIC], calls));
    const received = await exchange(proxy.address, connectHead(target));
    expect(received.startsWith(`HTTP/1.1 ${status} `)).toBe(true);
    expect(calls).toEqual({ lookups: [], connects: [] });
    await proxy.close();
  });

  it("tells the dialer what it refused before resolving, and nothing of what it allowed", async () => {
    const refused: Array<string> = [];
    const calls: Calls = { lookups: [], connects: [] };
    const proxy = await open({
      ...fakeDialer([PUBLIC], calls),
      refused: (reason) => refused.push(reason),
    });
    await exchange(proxy.address, connectHead(`${ALLOWED}:443`), "ping");
    await exchange(proxy.address, connectHead("example.com:443"));
    expect(refused).toEqual(["host example.com is not allowed"]);
    await proxy.close();
  });

  it.each([[["169.254.169.254"]], [[PUBLIC, "10.0.0.1"]], [["::1"]], [[]]])(
    "refuses when the host resolves to %j",
    async (addresses) => {
      const calls: Calls = { lookups: [], connects: [] };
      const proxy = await open(fakeDialer(addresses, calls));
      const received = await exchange(proxy.address, connectHead(`${ALLOWED}:443`));
      expect(received.startsWith("HTTP/1.1 403 ")).toBe(true);
      expect(calls.connects).toEqual([]);
      await proxy.close();
    },
  );

  it("answers 502 when resolution or the upstream connection fails", async () => {
    const failing = await open(fakeDialer(new Error("ENOTFOUND"), { lookups: [], connects: [] }));
    expect(
      (await exchange(failing.address, connectHead(`${ALLOWED}:443`))).startsWith("HTTP/1.1 502 "),
    ).toBe(true);
    await failing.close();
    const refused = await open(fakeDialer([PUBLIC], { lookups: [], connects: [] }, true));
    expect(
      (await exchange(refused.address, connectHead(`${ALLOWED}:443`))).startsWith("HTTP/1.1 502 "),
    ).toBe(true);
    await refused.close();
  });

  it("refuses a head longer than 8 KiB", async () => {
    const calls: Calls = { lookups: [], connects: [] };
    const proxy = await open(fakeDialer([PUBLIC], calls));
    const received = await exchange(
      proxy.address,
      `CONNECT ${ALLOWED}:443 HTTP/1.1\r\nX: ${"a".repeat(9000)}`,
    );
    expect(received.startsWith("HTTP/1.1 400 ")).toBe(true);
    await proxy.close();
  });

  it("refuses a complete head longer than 8 KiB, sent at once or in two parts", async () => {
    const calls: Calls = { lookups: [], connects: [] };
    const proxy = await open(fakeDialer([PUBLIC], calls));
    const line = `CONNECT ${ALLOWED}:443 HTTP/1.1\r\nX: `;
    const once = await exchange(proxy.address, `${line}${"a".repeat(20_000)}\r\n\r\n`);
    expect(once.startsWith("HTTP/1.1 400 ")).toBe(true);
    const twice = await new Promise<string>((resolve) => {
      const socket = dial(proxy.address);
      let received = "";
      socket.on("data", (chunk) => (received += chunk.toString("latin1")));
      socket.on("error", () => undefined);
      socket.on("close", () => resolve(received));
      socket.write(`${line}${"a".repeat(7900)}`);
      setTimeout(() => socket.write(`${"b".repeat(8000)}\r\n\r\n`), 50);
      setTimeout(() => socket.end(), 400);
    });
    expect(twice.startsWith("HTTP/1.1 400 ")).toBe(true);
    expect(calls.lookups).toEqual([]);
    await proxy.close();
  });

  it("drops a client whose head never ends", async () => {
    const proxy = await open(
      fakeDialer([PUBLIC], { lookups: [], connects: [] }),
      "unix",
      undefined,
      {
        headMs: 200,
      },
    );
    const closed = await new Promise<boolean>((resolve) => {
      const socket = dial(proxy.address);
      const timer = setTimeout(() => resolve(false), PATIENCE_MS);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        clearTimeout(timer);
        resolve(true);
      });
      socket.write(`CONNECT ${ALLOWED}:443 HTTP/1.1\r\nX: slow`);
    });
    expect(closed).toBe(true);
    await proxy.close();
  });

  it("drops a client that trickles its head a byte at a time (audit R2-N2)", async () => {
    const proxy = await open(
      fakeDialer([PUBLIC], { lookups: [], connects: [] }),
      "unix",
      undefined,
      {
        headMs: 300,
      },
    );
    const closed = await new Promise<boolean>((resolve) => {
      const socket = dial(proxy.address);
      const timer = setTimeout(() => resolve(false), PATIENCE_MS);
      const trickle = setInterval(() => socket.write("a"), 100);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        clearTimeout(timer);
        clearInterval(trickle);
        resolve(true);
      });
      socket.write(`CONNECT ${ALLOWED}:443 HTTP/1.1\r\nX: `);
    });
    expect(closed).toBe(true);
    await proxy.close();
  });

  it("keeps an established tunnel open past the head timeout", async () => {
    const proxy = await open(
      fakeDialer([PUBLIC], { lookups: [], connects: [] }),
      "unix",
      undefined,
      {
        headMs: 150,
      },
    );
    const received = await new Promise<string>((resolve) => {
      const socket = dial(proxy.address);
      let text = "";
      socket.on("data", (chunk) => (text += chunk.toString("latin1")));
      socket.on("error", () => undefined);
      socket.on("close", () => resolve(text));
      socket.write(connectHead(`${ALLOWED}:443`));
      setTimeout(() => socket.write("late"), 400);
      setTimeout(() => socket.end(), 600);
    });
    expect(received).toBe("HTTP/1.1 200 Connection Established\r\n\r\nlate");
    await proxy.close();
  });

  it("answers 502 when resolution or the upstream connection hangs", async () => {
    const hanging: Dialer = {
      lookup: () => new Promise(() => undefined),
      connect: () => new Socket(),
    };
    const lookup = await open(hanging, "unix", undefined, { upstreamMs: 100 });
    expect(await exchange(lookup.address, connectHead(`${ALLOWED}:443`))).toMatch(
      /^HTTP\/1\.1 502 /,
    );
    await lookup.close();
    const silent = await open({ ...hanging, lookup: async () => [PUBLIC] }, "unix", undefined, {
      upstreamMs: 100,
    });
    expect(await exchange(silent.address, connectHead(`${ALLOWED}:443`))).toMatch(
      /^HTTP\/1\.1 502 /,
    );
    await silent.close();
  });

  it("closes connections beyond the limit at once", async () => {
    const proxy = await open(
      fakeDialer([PUBLIC], { lookups: [], connects: [] }),
      "unix",
      undefined,
      {
        maxConnections: 2,
      },
    );
    const held = [dial(proxy.address), dial(proxy.address)];
    for (const socket of held) socket.on("error", () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const closed = await new Promise<boolean>((resolve) => {
      const socket = dial(proxy.address);
      const timer = setTimeout(() => resolve(false), PATIENCE_MS);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(closed).toBe(true);
    for (const socket of held) socket.destroy();
    await proxy.close();
  });

  it("requires the token on the loopback listener", async () => {
    const calls: Calls = { lookups: [], connects: [] };
    const token = "f".repeat(32);
    const proxy = await open(fakeDialer([PUBLIC], calls), "tcp", token);
    expect("port" in proxy.address && proxy.address.port > 0).toBe(true);
    const missing = await exchange(proxy.address, connectHead(`${ALLOWED}:443`));
    expect(missing.startsWith("HTTP/1.1 407 ")).toBe(true);
    expect(missing).toContain('Proxy-Authenticate: Basic realm="fck"');
    const auth = `Proxy-Authorization: Basic ${Buffer.from(`fck:${token}`).toString("base64")}`;
    const ok = await exchange(proxy.address, connectHead(`${ALLOWED}:443`, auth), "x");
    expect(ok).toBe("HTTP/1.1 200 Connection Established\r\n\r\nx");
    await proxy.close();
  });

  it("closes open tunnels and removes the socket file with the scope", async () => {
    const calls: Calls = { lookups: [], connects: [] };
    const proxy = await open(fakeDialer([PUBLIC], calls));
    const path = (proxy.address as { path: string }).path;
    expect(existsSync(path)).toBe(true);
    const socket = dial(proxy.address);
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    socket.on("error", () => undefined);
    socket.write(connectHead(`${ALLOWED}:443`));
    await new Promise((resolve) => socket.once("data", resolve));
    await proxy.close();
    await closed;
    expect(existsSync(path)).toBe(false);
  });

  it("fails to open on a path that cannot be listened on", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        openProxy({
          listen: { path: "/nonexistent-dir/proxy.sock" },
          allowHosts: [ALLOWED],
          dialer: fakeDialer([PUBLIC], { lookups: [], connects: [] }),
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });
});

describe("openProxy on loopback", () => {
  it("cannot be reached through a non-loopback address of this host", async () => {
    const { networkInterfaces } = await import("node:os");
    const external = Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
    const proxy = await open(
      fakeDialer([PUBLIC], { lookups: [], connects: [] }),
      "tcp",
      "f".repeat(32),
    );
    if (external !== undefined && "port" in proxy.address) {
      const port = proxy.address.port;
      const result = await new Promise<string>((resolve) => {
        const socket = connect({ host: external, port });
        socket.on("connect", () => {
          socket.destroy();
          resolve("CONNECTED");
        });
        socket.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
      });
      expect(result).not.toBe("CONNECTED");
    }
    await proxy.close();
  });
});
