import { spawn } from "node:child_process";
import {
  closeSync,
  constants,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option, Schema } from "effect";
import { refuse } from "../../spec/spec-parts.ts";
import { claudeEnv } from "../../sandbox/claude/args.ts";
import { defaultTokenFile } from "../../sandbox/claude/token.ts";
import { findClaudeOnPath, type GlobalSettings } from "../settings.ts";
import { writeDurably } from "./durable.ts";

/*
 * Whether claude's login on the cloud machine is still good (docs/design/cloud-vm.md §3-10). Nothing
 * but a question shows that, so one short one is asked before a plan is started, and not again for a
 * day while the login is the same one.
 */

export const LOGIN_AGAIN =
  "クラウドの機械で Claude のログインが切れています。Mac で `scripts/cloud/login.sh` を動かしてから、もう一度始めてください";

const GOOD_FOR_MS = 24 * 3_600_000;
const ASK_MS = 120_000;
const MAX_ANSWER_BYTES = 2 ** 20;

const Kept = Schema.fromJsonString(Schema.Struct({ at: Schema.Number, login: Schema.String }));
const Answer = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("result"),
    is_error: Schema.Boolean,
    api_error_status: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
);

const fileOf = (home: string) => join(home, "claude-login.json");

/** The next plan asks anew. */
export const forgetLogin = (home: string) =>
  Effect.sync(() => rmSync(fileOf(home), { force: true }));

/**
 * What claude says to one short question and what it ends with, or undefined when it did not end by
 * itself. It has no tools, and a HOME for this alone.
 */
const ask = (claude: string, tokenFile: string, limit: number) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "fck-login-"))),
    (home) =>
      Effect.callback<{ readonly said: string; readonly code: number } | undefined>((resume) => {
        // On a descriptor: neither its arguments nor its environment have the token.
        const token = openSync(tokenFile, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const child = spawn(
            claude,
            [
              "-p",
              "Reply with the single word OK.",
              "--model",
              "haiku",
              "--max-turns",
              "1",
              "--tools",
              "",
              "--output-format",
              "json",
              "--strict-mcp-config",
              "--setting-sources",
              "user",
              "--disable-slash-commands",
            ],
            {
              cwd: home,
              env: { ...claudeEnv(home, "descriptor") },
              stdio: ["ignore", "pipe", "ignore", token],
              timeout: limit,
              killSignal: "SIGKILL",
            },
          );
          let said = "";
          child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
            said = (said + chunk).slice(0, MAX_ANSWER_BYTES);
          });
          child.on("error", () => resume(Effect.succeed(undefined)));
          child.on("close", (code) =>
            resume(Effect.succeed(code === null ? undefined : { said, code })),
          );
          return Effect.sync(() => child.kill("SIGKILL"));
        } finally {
          closeSync(token);
        }
      }),
    (home) => Effect.sync(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 })),
  );

/** Refuses when a run could not use the login; `machine` is that of the plan's settings. */
export const checkLogin = (home: string, machine: GlobalSettings["machine"], limit = ASK_MS) =>
  Effect.gen(function* () {
    const linux = process.platform === "linux";
    const claude =
      machine?.claude ?? (linux ? "/opt/fck/vendors/claude/bin/claude" : findClaudeOnPath());
    const tokenFile = machine?.tokenFile ?? defaultTokenFile(linux ? "linux" : "mac", homedir());
    const stat = yield* Effect.try({
      try: () => {
        const found = lstatSync(tokenFile);
        if (!found.isFile() || found.size === 0) throw new Error("not a login");
        return found;
      },
      catch: () => refuse(LOGIN_AGAIN),
    });
    const login = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const now = Date.now();
    const kept = yield* Effect.option(
      Effect.flatMap(
        Effect.try(() => readFileSync(fileOf(home), "utf8")),
        Schema.decodeUnknownEffect(Kept),
      ),
    );
    if (
      Option.isSome(kept) &&
      kept.value.login === login &&
      kept.value.at <= now &&
      now - kept.value.at < GOOD_FOR_MS
    )
      return;
    yield* forgetLogin(home);
    const asked =
      claude === undefined
        ? undefined
        : yield* ask(claude, tokenFile, limit).pipe(
            Effect.catchDefect(() => Effect.succeed(undefined)),
          );
    const answer = Schema.decodeUnknownOption(Answer)(asked?.said.trim());
    const status = Option.getOrUndefined(answer)?.api_error_status ?? undefined;
    if (status === 401 || status === 403) return yield* refuse(LOGIN_AGAIN);
    // Who is told that the quota is used up is known there.
    const good = asked?.code === 0 && Option.isSome(answer) && !answer.value.is_error;
    if (!good && status !== 429)
      return yield* refuse(
        `クラウドの機械で Claude のログインが使えるかを確かめられませんでした${status === undefined ? "" : `（API の答え: ${status}）`}。始めていないので、しばらくしてからもう一度始めてください。続くようなら、Mac で \`scripts/cloud/login.sh\` を動かしてください`,
      );
    yield* Effect.try({
      try: () => writeDurably(fileOf(home), JSON.stringify({ at: now, login })),
      catch: () => refuse("ログインを確かめた記録を書けません"),
    });
  });
