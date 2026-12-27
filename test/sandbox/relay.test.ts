import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseRelayArgs, startRelay } from "../../src/sandbox/relay.ts";

const RELAY = fileURLToPath(new URL("../../src/sandbox/relay.ts", import.meta.url));

describe("parseRelayArgs", () => {
  it("splits the socket, port and argv", () => {
    expect(
      parseRelayArgs(["/run/fck/proxy.sock", "3128", "--", "/usr/bin/env", "--", "x"]),
    ).toEqual({
      socket: "/run/fck/proxy.sock",
      port: 3128,
      argv: ["/usr/bin/env", "--", "x"],
    });
    expect(parseRelayArgs(["/s", "1", "--", "c"])).toEqual({ socket: "/s", port: 1, argv: ["c"] });
    expect(parseRelayArgs(["/s", "65535", "--", "c"])?.port).toBe(65535);
  });

  it.each([
    [[]],
    [["/s", "3128", "--"]],
    [["/s", "3128", "-", "c"]],
    [["", "3128", "--", "c"]],
    [["/s", "0", "--", "c"]],
    [["/s", "03128", "--", "c"]],
    [["/s", "65536", "--", "c"]],
    [["/s", "123456", "--", "c"]],
    [["/s", "31a", "--", "c"]],
    [["/s", "", "--", "c"]],
  ])("refuses %j", (args) => {
    expect(parseRelayArgs(args)).toBeUndefined();
  });
});

describe("startRelay", () => {
  it("passes loopback connections through to the Unix socket both ways", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "fck-relay-")), "proxy.sock");
    const upstream = createServer((socket) =>
      socket.on("data", (chunk) => socket.end(`<${String(chunk)}>`)),
    );
    await new Promise<void>((resolve) => upstream.listen(path, resolve));
    const relay = await startRelay(path, 0);
    const port = (relay.address() as { port: number }).port;
    const received = await new Promise<string>((resolve, reject) => {
      const client = connect({ host: "127.0.0.1", port });
      let data = "";
      client.on("data", (chunk) => (data += chunk));
      client.on("close", () => resolve(data));
      client.on("error", reject);
      client.write("hi");
    });
    expect(received).toBe("<hi>");
    expect((relay.address() as { address: string }).address).toBe("127.0.0.1");
    relay.close();
    upstream.close();
  });

  it("rejects when the port is taken", async () => {
    const first = await startRelay("/unused", 0);
    const port = (first.address() as { port: number }).port;
    await expect(startRelay("/unused", port)).rejects.toThrow();
    first.close();
  });
});

describe("relay.ts as a program", () => {
  const run = (...args: ReadonlyArray<string>) =>
    spawnSync(process.execPath, [RELAY, ...args], { encoding: "utf8", timeout: 10_000 });
  /** A loopback port that was free a moment ago. */
  const freePort = async () => {
    const probe = await startRelay("/unused", 0);
    const port = (probe.address() as { port: number }).port;
    await new Promise((resolve) => probe.close(resolve));
    return String(port);
  };

  it("runs the command after listening and exits with its code", async () => {
    const result = run(
      "/unused",
      await freePort(),
      "--",
      process.execPath,
      "-e",
      "process.stdout.write('out'); process.exit(7)",
    );
    expect(result.stdout).toBe("out");
    expect(result.status).toBe(7);
  });

  it("dies by the command's signal", async () => {
    const result = run(
      "/unused",
      await freePort(),
      "--",
      process.execPath,
      "-e",
      "process.kill(process.pid, 'SIGTERM')",
    );
    expect(result.signal).toBe("SIGTERM");
  });

  it("exits 64 on bad arguments and 127 when the command cannot start", async () => {
    expect(run("/unused").status).toBe(64);
    const missing = run("/unused", await freePort(), "--", "/nonexistent/command");
    expect(missing.status).toBe(127);
    expect(missing.stderr).toContain("relay:");
  });
});
