import { Console, Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { renderTerminalQr } from "../stream/qr.ts";
import { clearStoredSessions } from "../stream/session.ts";
import { startViewerServer } from "../stream/viewer.ts";
import { refuse } from "../spec/spec-parts.ts";

const dbFlag = Flag.String("db").pipe(
  Flag.withDescription("Path to SQLite database file (takes precedence over --state-dir)"),
  Flag.optional,
);

const stateDirFlag = Flag.String("state-dir").pipe(
  Flag.withDescription("Path to fcktory state directory (default: ~/.fcktory/state)"),
  Flag.optional,
);

const portFlag = Flag.Int("port").pipe(
  Flag.withDescription("Local TCP port on 127.0.0.1 (default: 4570)"),
  Flag.withDefault(4570),
);

const publicHostFlag = Flag.String("public-host").pipe(
  Flag.withDescription("Optional Tailscale Serve hostname to allow (enables Secure cookie)"),
  Flag.optional,
);

const logoutAllFlag = Flag.Boolean("logout-all").pipe(
  Flag.withDescription("Revoke all persisted viewer sessions for this state dir and exit"),
  Flag.withDefault(false),
);

/** Resolves the SQLite database path and sibling session folder path from CLI flags. */
export const resolveViewerPaths = (options: {
  readonly db?: string;
  readonly stateDir?: string;
}): { readonly dbPath: string; readonly sessionStorePath: string } => {
  if (options.db !== undefined && options.db.trim() !== "") {
    const dbPath = resolve(options.db);
    return { dbPath, sessionStorePath: join(dirname(dbPath), "ui-sessions") };
  }
  const stateDir = resolve(options.stateDir ?? join(homedir(), ".fcktory", "state"));
  const controlDir = join(stateDir, "control");
  return {
    dbPath: join(controlDir, "factory.db"),
    sessionStorePath: join(controlDir, "ui-sessions"),
  };
};

/** The link as a QR code; the link itself was told already, so one too long for it only says so. */
const qrOf = (url: string): string => {
  try {
    return renderTerminalQr(url);
  } catch {
    return "（リンクが長すぎて QR コードにできません。上のリンクを使ってください）";
  }
};

export const uiCommand = Command.make(
  "ui",
  {
    db: dbFlag,
    stateDir: stateDirFlag,
    port: portFlag,
    publicHost: publicHostFlag,
    logoutAll: logoutAllFlag,
  },
  ({ db, stateDir, port, publicHost, logoutAll }) =>
    Effect.gen(function* () {
      const paths = resolveViewerPaths({
        ...(Option.isSome(db) ? { db: db.value } : {}),
        ...(Option.isSome(stateDir) ? { stateDir: stateDir.value } : {}),
      });
      if (logoutAll) {
        const removed = clearStoredSessions(paths.sessionStorePath);
        yield* Console.log(
          removed
            ? `fcktory ui: revoked all sessions (${paths.sessionStorePath})`
            : `fcktory ui: no persisted sessions found (${paths.sessionStorePath})`,
        );
        return;
      }
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const running = yield* startViewerServer({
            dbPath: paths.dbPath,
            port,
            sessionStorePath: paths.sessionStorePath,
            ...(Option.isSome(publicHost) ? { publicHost: publicHost.value } : {}),
          }).pipe(Effect.catchTag("ViewerRefused", ({ message }) => Effect.fail(refuse(message))));
          yield* Console.log(`fcktory ui (read-only) watching: ${paths.dbPath}`);
          yield* Console.log(`Login link (one-time, 10 min): ${running.loginUrl}`);
          if (running.publicLoginUrl !== undefined) {
            yield* Console.log(`Public login link: ${running.publicLoginUrl}`);
            yield* Console.log(qrOf(running.publicLoginUrl));
          }
          return yield* Effect.never;
        }),
      );
    }).pipe(Effect.withSpan("fcktory.cli.ui")),
).pipe(Command.withDescription("Start the read-only local web viewer (127.0.0.1)"));
