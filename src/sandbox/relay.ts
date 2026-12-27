/**
 * Runs inside an AI Box (docs/design/m2-sandbox.md §3): listens on
 * `127.0.0.1:<port>` in the box's private network namespace, passes every
 * connection through to the box's own proxy socket, and only then starts the
 * real command, so its first request cannot race the listener. Node built-ins only.
 *
 * Usage: node relay.ts <proxy socket> <port> -- <argv…>
 */
import { spawn } from "node:child_process";
import { connect, createServer, type Server } from "node:net";

export const parseRelayArgs = (
  args: ReadonlyArray<string>,
): { socket: string; port: number; argv: readonly [string, ...Array<string>] } | undefined => {
  const [socket, port, separator, command, ...rest] = args;
  if (socket === undefined || socket === "" || separator !== "--" || command === undefined) {
    return undefined;
  }
  // A "--" separator in third place means the port argument is there.
  if (!/^[1-9][0-9]{0,4}$/.test(port!) || Number(port) > 65535) return undefined;
  return { socket, port: Number(port), argv: [command, ...rest] };
};

// mutator-disable: socket and child-process plumbing — covered by relay.test.ts (real sockets and processes) and the FCK_SANDBOX_IT conformance suite
export const startRelay = (socket: string, port: number): Promise<Server> =>
  new Promise((resolve, reject) => {
    const server = createServer((client) => {
      const upstream = connect(socket);
      client.pipe(upstream);
      upstream.pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });

const FORWARDED = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

const main = async (args: ReadonlyArray<string>) => {
  const parsed = parseRelayArgs(args);
  if (parsed === undefined) {
    process.stderr.write("usage: relay.ts <proxy socket> <port> -- <argv…>\n");
    process.exit(64);
  }
  const server = await startRelay(parsed.socket, parsed.port);
  const [command, ...rest] = parsed.argv;
  const child = spawn(command, rest, { stdio: "inherit" });
  for (const signal of FORWARDED) process.on(signal, () => child.kill(signal));
  child.on("error", (cause) => {
    process.stderr.write(`relay: ${cause.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    server.close();
    if (signal === null) process.exit(code ?? 1);
    for (const forwarded of FORWARDED) process.removeAllListeners(forwarded);
    process.kill(process.pid, signal);
  });
};

if (import.meta.main) await main(process.argv.slice(2));
// mutator-enable
