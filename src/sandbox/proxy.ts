import { lookup } from "node:dns/promises";
import { rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { Effect, type Scope } from "effect";
import {
  decideConnect,
  pickAddress,
  proxyAuthMatches,
  splitHead,
  statusLine,
} from "./connect-policy.ts";
import { SandboxError } from "./types.ts";

// mutator-disable: socket plumbing only — decisions live in connect-policy.ts; covered by proxy.test.ts (real sockets) and the FCK_SANDBOX_IT conformance suite

/** Resolution and connection, swapped out in tests so nothing leaves the machine. */
export interface Dialer {
  readonly lookup: (host: string) => Promise<ReadonlyArray<string>>;
  readonly connect: (ip: string, port: number) => Socket;
  /** Told why a request was refused before any lookup, its host in it: a run keeps none itself. */
  readonly refused?: (reason: string) => void;
}

export const systemDialer: Dialer = {
  lookup: async (host) =>
    (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address),
  connect: (ip, port) => connect({ host: ip, port }),
};

const ownAddresses = (): ReadonlyArray<string> =>
  Object.values(networkInterfaces()).flatMap((entries) =>
    (entries ?? []).map((entry) => entry.address),
  );

/** What one box may hold of the control plane through its proxy. */
interface ProxyLimits {
  /** Open client connections at once; more are closed on arrival. */
  readonly maxConnections: number;
  /** Time to send a complete request head. */
  readonly headMs: number;
  /** Time for the lookup, and again for the upstream connection. */
  readonly upstreamMs: number;
}

const DEFAULT_LIMITS: ProxyLimits = { maxConnections: 32, headMs: 5_000, upstreamMs: 15_000 };

/** `promise`, or a rejection once `ms` have passed. */
const within = <A>(promise: Promise<A>, ms: number): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (cause: unknown) => {
        clearTimeout(timer);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      },
    );
  });

interface ProxyOptions {
  /** A Unix socket path (Linux), or a loopback TCP port chosen by the OS (Mac). */
  readonly listen: { readonly path: string } | { readonly loopbackPort: true };
  readonly allowHosts: ReadonlyArray<string>;
  /** Required `Proxy-Authorization` token; only for the loopback listener. */
  readonly token?: string;
  readonly dialer: Dialer;
  readonly limits?: Partial<ProxyLimits>;
}

const reply = (client: Socket, status: 400 | 403 | 405 | 407 | 502) => {
  client.end(statusLine(status));
};

/**
 * Handles one box connection: reads the request head, decides it, resolves the
 * host once, refuses if any address is forbidden, and splices the client to the
 * first checked address (docs/design/m2-sandbox.md §1).
 */
const handle = (
  client: Socket,
  options: ProxyOptions,
  limits: ProxyLimits,
  tunnels: Set<Socket>,
) => {
  tunnels.add(client);
  client.on("close", () => tunnels.delete(client));
  client.on("error", () => client.destroy());
  // A deadline from the connection's start, not an idle timer: trickled bytes must not keep it open.
  const headDeadline = setTimeout(() => client.destroy(), limits.headMs);
  client.on("close", () => clearTimeout(headDeadline));
  let buffered = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    const split = splitHead(buffered);
    if (split === "more") return;
    client.off("data", onData);
    clearTimeout(headDeadline);
    if (split === "too-large") return reply(client, 400);
    client.pause();
    const { head, rest } = split;
    if (options.token !== undefined && !proxyAuthMatches(head, options.token)) {
      return reply(client, 407);
    }
    const decision = decideConnect(head, new Set(options.allowHosts));
    if (!decision.allow) {
      options.dialer.refused?.(decision.reason);
      return reply(client, decision.status);
    }
    within(options.dialer.lookup(decision.host), limits.upstreamMs).then(
      (addresses) => {
        const address = pickAddress(addresses, ownAddresses());
        if (address === undefined) return reply(client, 403);
        if (client.destroyed) return;
        const upstream = options.dialer.connect(address, decision.port);
        let established = false;
        tunnels.add(upstream);
        upstream.setTimeout(limits.upstreamMs, () => {
          if (!established) {
            reply(client, 502);
            upstream.destroy();
          }
        });
        upstream.on("close", () => {
          tunnels.delete(upstream);
          if (established) client.destroy();
        });
        upstream.on("error", () => {
          if (!established) reply(client, 502);
          upstream.destroy();
        });
        upstream.on("connect", () => {
          established = true;
          upstream.setTimeout(0);
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
        });
        client.on("close", () => upstream.destroy());
      },
      () => reply(client, 502),
    );
  };
  client.on("data", onData);
};

/** Where a box reaches its proxy. */
type ProxyAddress = { readonly path: string } | { readonly port: number };

/**
 * One box's CONNECT proxy, closed with the scope: the listener stops, every
 * open tunnel is destroyed and a Unix socket file is removed.
 */
export const openProxy = (
  options: ProxyOptions,
): Effect.Effect<ProxyAddress, SandboxError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<{ server: Server; tunnels: Set<Socket>; address: ProxyAddress }, SandboxError>(
      (resume) => {
        const tunnels = new Set<Socket>();
        const limits = { ...DEFAULT_LIMITS, ...options.limits };
        const server = createServer((client) => handle(client, options, limits, tunnels));
        server.maxConnections = limits.maxConnections;
        server.once("error", (cause) =>
          resume(
            Effect.fail(
              new SandboxError({ kind: "LaunchFailed", message: `proxy: ${cause.message}` }),
            ),
          ),
        );
        const ready = () => {
          const bound = server.address();
          const address =
            "path" in options.listen
              ? { path: options.listen.path }
              : { port: typeof bound === "object" && bound !== null ? bound.port : 0 };
          resume(Effect.succeed({ server, tunnels, address }));
        };
        if ("path" in options.listen) server.listen(options.listen.path, ready);
        else server.listen(0, "127.0.0.1", ready);
      },
    ),
    ({ server, tunnels, address }) =>
      Effect.callback<void>((resume) => {
        for (const socket of tunnels) socket.destroy();
        server.close(() => {
          if ("path" in address) rmSync(address.path, { force: true });
          resume(Effect.void);
        });
      }),
  ).pipe(Effect.map(({ address }) => address));
// mutator-enable
