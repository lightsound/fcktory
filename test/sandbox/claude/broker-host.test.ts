import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Deferred, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { BrokerHost } from "../../../src/engine/services.ts";
import { execKey } from "../../../src/sandbox/claude/args.ts";
import type { socketBrokerHostLayer } from "../../../src/sandbox/claude/broker-host.ts";
import { SandboxError } from "../../../src/sandbox/types.ts";
import { append, readRunEvents } from "../../../src/store/events.ts";
import { openExecution } from "../../../src/store/executions.ts";
import { boundTo, CLAUDE_BINDING, created } from "../../support/created.ts";
import { mcpClient, type Store, withStore } from "../../support/harness.ts";
import { overSocket } from "../../support/over-socket.ts";
import { claudeBrokerHostLayer } from "./compose.ts";

/*
 * The real BrokerHost (3a-5): the submit broker of each execution on its own Unix socket,
 * and a submission carrying a secret refused before the store takes it (review #3, #9).
 */

const TOKEN = `sk-ant-oat01-${"T".repeat(40)}`;
const CAPABILITY = "capability-for-x-0123456789";
const EXEC = "r:x1:impl";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Adapters = Parameters<typeof socketBrokerHostLayer>[0]["adapters"];

const CODEX = { ...CLAUDE_BINDING, vendor: "openai", cli: "codex" };

const submitThrough = (
  values: ReadonlyArray<unknown>,
  /** Runs on the token file once the broker is open (a rotation, a lost file). */
  afterOpen?: (tokenFile: string) => void,
  tune: {
    readonly run?: ReturnType<typeof created>;
    readonly others?: Adapters;
    /** What node.started says of the binding the execution runs on. */
    readonly binding?: { index: number; vendor: "openai" | "google"; model: string };
    /** Moves the test's clock on, a second at a time, as long as the case runs. */
    readonly ticking?: boolean;
    readonly commands?: Parameters<typeof socketBrokerHostLayer>[0]["commands"];
  } = {},
) => {
  // Short: a Mac socket's path must stay under 104 bytes (audit 3a-5 N4).
  const root = realpathSync(mkdtempSync("/tmp/fbh-"));
  roots.push(root);
  const tokenFile = join(root, "token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  return withStore(
    Effect.gen(function* () {
      if (tune.ticking === true) {
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.andThen(
              TestClock.adjust("1 second"),
              Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5))),
            ),
          ),
        );
      }
      const claim = { scope: [], nodeId: "impl", execId: EXEC, attempt: 1, data: {} };
      yield* append("r", [
        tune.run ?? boundTo(CLAUDE_BINDING),
        { type: "run.started", scope: [], data: {} },
        { type: "node.queued", ...claim },
        {
          type: "node.started",
          ...claim,
          data: tune.binding === undefined ? {} : { binding: tune.binding },
        },
      ]);
      yield* openExecution({
        execId: EXEC,
        runId: "r",
        nodeId: "impl",
        scope: [],
        ports: {
          done: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
            additionalProperties: false,
          },
        },
        maxSchemaFailures: 3,
        expiresAt: tune.ticking === true ? 1e9 : 1_000,
      });
      const context = yield* Effect.context<Store>();
      const host = yield* Effect.provide(
        BrokerHost,
        claudeBrokerHostLayer({
          dir: root,
          tokenFile,
          others: tune.others ?? [],
          ...(tune.commands === undefined ? {} : { commands: tune.commands }),
        }).pipe(Layer.provide(Layer.succeedContext(context))),
      );
      const broker = yield* host.open(EXEC, CAPABILITY);
      const socketPath = "socketPath" in broker ? broker.socketPath : "";
      const mode = statSync(socketPath).mode & 0o777;
      afterOpen?.(tokenFile);
      const client = mcpClient(overSocket(socketPath), CAPABILITY);
      yield* client.initialize;
      const replies: Array<unknown> = [];
      for (const value of values) {
        const reply = yield* client.send("tools/call", { name: "submit_done", arguments: value });
        replies.push(reply.result.structuredContent);
      }
      const { tools } = (yield* client.send("tools/list", {})).result;
      const ran = yield* client.send("tools/call", {
        name: "run_command",
        arguments: { command: "ls" },
      });
      const log = yield* readRunEvents("r", 4);
      return { socketPath, mode, replies, log, root, tools, ran };
    }),
  );
};

describe("socketBrokerHostLayer", () => {
  it("serves the broker on <dir>/<execKey>.sock and seals a clean submission", async () => {
    const { socketPath, mode, replies, log, root } = await submitThrough([{ answer: "ok" }]);
    expect(socketPath).toBe(join(root, `${execKey(EXEC)}.sock`));
    expect(mode).toBe(0o660);
    expect(replies).toEqual([{ accepted: true, port: "done" }]);
    expect(log.map((e) => e.type)).toEqual(["exec.sealing"]);
  });

  it("runs the commands of its own execution, and has no such tool without them", async () => {
    const asked: Array<unknown> = [];
    const { tools, ran } = await submitThrough([], undefined, {
      commands: {
        has: (execId) => execId === EXEC,
        run: (execId, args) =>
          Effect.sync(() => {
            asked.push([execId, args]);
            return "said";
          }),
      },
    });
    const names = tools.map(({ name }: { name: string }) => name);
    expect(names).toEqual(["submit_done", "run_command"]);
    const browsing = await submitThrough([], undefined, {
      commands: {
        has: (execId) => execId === EXEC,
        run: () => Effect.succeed("said"),
        view: () => Effect.succeed("seen"),
      },
    });
    expect(browsing.tools.map(({ name }: { name: string }) => name)).toEqual([
      "submit_done",
      "run_command",
      "view_image",
    ]);
    expect(asked).toEqual([[EXEC, { command: "ls" }]]);
    expect(ran.result.content).toEqual([{ type: "text", text: "said" }]);
    expect((await submitThrough([])).tools).toHaveLength(1);
  });

  it("refuses the token, the capability or a rule's match before the events see it", async () => {
    const { replies, log } = await submitThrough([
      { answer: `t ${TOKEN}` },
      { answer: `c ${CAPABILITY}` },
      { answer: `k AKIA${"A".repeat(16)}` },
    ]);
    expect(replies).toEqual([
      expect.objectContaining({ accepted: false, remaining: 2 }),
      expect.objectContaining({ accepted: false, remaining: 1 }),
      expect.objectContaining({ accepted: false, reason: "schema_unmet" }),
    ]);
    const text = JSON.stringify({ replies, log });
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(CAPABILITY);
    expect(log.map((e) => e.type)).toEqual(["node.failed"]);
  });
});

describe("socketBrokerHostLayer and the token's rotation (audit 3a-5 N1)", () => {
  const NEW = `sk-ant-oat01-${"N".repeat(40)}`;

  it("refuses the token that replaced the one read at open", async () => {
    const { replies, log } = await submitThrough([{ answer: `x_${NEW}` }], (tokenFile) =>
      writeFileSync(tokenFile, `${NEW}\n`),
    );
    expect(replies).toEqual([expect.objectContaining({ accepted: false, remaining: 2 })]);
    expect(JSON.stringify({ replies, log })).not.toContain(NEW);
  });

  it("refuses every submission while the token cannot be read (fail closed)", async () => {
    const { replies, log } = await submitThrough([{ answer: "ok" }], (tokenFile) =>
      rmSync(tokenFile),
    );
    expect(replies).toEqual([expect.objectContaining({ accepted: false, remaining: 2 })]);
    expect(log.map((e) => e.type)).toEqual([]);
  });
});

describe("socketBrokerHostLayer and the run's binding (M4-2b)", () => {
  const LOGIN = "other-login-secret-0123456789";
  const unused = () => Effect.die("the broker opens no session");
  const codex = (login: Adapters[number]["login"]): Adapters => [
    { cli: "codex", authProfile: "subscription", login },
  ];
  const holding = (...secrets: ReadonlyArray<string>) =>
    codex(Effect.succeed({ secrets, open: unused }));
  const noLogin = new SandboxError({ kind: "LaunchFailed", message: `no login ${LOGIN}` });
  const loseToken = (tokenFile: string) => rmSync(tokenFile);
  const refusedOnce = [
    {
      accepted: false,
      remaining: 2,
      errors: ["the control plane cannot check submissions right now; submit again later"],
    },
  ];

  it("takes another CLI's submission though claude's token cannot be read", async () => {
    const { replies, log } = await submitThrough([{ answer: "ok" }], loseToken, {
      run: boundTo(CODEX),
      others: holding(),
    });
    expect(replies).toEqual([{ accepted: true, port: "done" }]);
    expect(log.map((e) => e.type)).toEqual(["exec.sealing"]);
  });

  it("takes claude's submission though another CLI's login fails", async () => {
    const { replies } = await submitThrough([{ answer: "ok" }], undefined, {
      others: codex(Effect.fail(noLogin)),
    });
    expect(replies).toEqual([{ accepted: true, port: "done" }]);
  });

  it("looks for the secrets of the fallback an execution was switched to (M4-3a)", async () => {
    const { replies } = await submitThrough(
      [{ answer: `x ${LOGIN}` }, { answer: "ok" }],
      loseToken,
      {
        run: boundTo({ ...CLAUDE_BINDING, fallback: CODEX }),
        others: holding(LOGIN),
        binding: { index: 1, vendor: "openai", model: CODEX.model },
      },
    );
    expect(replies).toEqual([
      expect.objectContaining({ accepted: false, remaining: 2 }),
      { accepted: true, port: "done" },
    ]);
  });

  it("refuses every submission when the switch names no binding of the cast (M4-3a)", async () => {
    const { replies } = await submitThrough([{ answer: "ok" }], undefined, {
      run: boundTo({ ...CLAUDE_BINDING, fallback: CODEX }),
      others: holding(),
      binding: { index: 2, vendor: "openai", model: CODEX.model },
    });
    expect(replies).toEqual(refusedOnce);
  });

  it("looks for the bound adapter's secrets and the capability, a login that waits included", async () => {
    const { replies, log } = await submitThrough(
      [{ answer: `x ${LOGIN}` }, { answer: `c ${CAPABILITY}` }, { answer: "ok" }],
      undefined,
      {
        run: boundTo(CODEX),
        others: codex(
          Effect.andThen(
            Effect.promise(() => new Promise((resolve) => setImmediate(resolve))),
            Effect.succeed({ secrets: [LOGIN], open: unused }),
          ),
        ),
      },
    );
    expect(replies).toEqual([
      expect.objectContaining({ accepted: false, remaining: 2 }),
      expect.objectContaining({ accepted: false, remaining: 1 }),
      { accepted: true, port: "done" },
    ]);
    expect(JSON.stringify({ replies, log })).not.toContain(LOGIN);
  });

  it("refuses the secret read at open after another replaced it (audit Opus N2)", async () => {
    const NEXT = "next-login-secret-0123456789";
    let current = LOGIN;
    const { replies, log } = await submitThrough(
      [{ answer: `x ${LOGIN}` }, { answer: `x ${NEXT}` }, { answer: "ok" }],
      () => {
        current = NEXT;
      },
      {
        run: boundTo(CODEX),
        others: codex(Effect.sync(() => ({ secrets: [current], open: unused }))),
      },
    );
    expect(replies).toEqual([
      expect.objectContaining({ accepted: false, remaining: 2 }),
      expect.objectContaining({ accepted: false, remaining: 1 }),
      { accepted: true, port: "done" },
    ]);
    expect(JSON.stringify({ replies, log })).not.toContain(LOGIN);
  });

  it("refuses when the login never ends, at open and at each submission (audit Opus N1)", async () => {
    const asked = Effect.runSync(Deferred.make<void>());
    const { replies, log } = await submitThrough([{ answer: "ok" }], undefined, {
      run: boundTo(CODEX),
      others: codex(Effect.andThen(Deferred.succeed(asked, undefined), Effect.never)),
      ticking: true,
    });
    expect(Effect.runSync(Deferred.isDone(asked))).toBe(true);
    expect(replies).toEqual(refusedOnce);
    expect(log).toEqual([]);
  }, 15_000);

  it.each([
    ["fails", codex(Effect.fail(noLogin))],
    ["dies", codex(Effect.die(new Error(LOGIN)))],
    ["is of an adapter nobody registered", []],
  ])("refuses every submission when the bound login %s", async (_, others) => {
    const { replies, log } = await submitThrough([{ answer: "ok" }], undefined, {
      run: boundTo(CODEX),
      others,
    });
    expect(replies).toEqual(refusedOnce);
    expect(log).toEqual([]);
  });

  it.each([
    ["another login profile", boundTo({ ...CLAUDE_BINDING, authProfile: "api_key" })],
    ["no binding", created()],
    [
      "a role the cast only inherits",
      created({
        graph: { nodes: { impl: { kind: "ai", id: "impl", role: "constructor" } } },
      }),
    ],
  ])("refuses every submission of a run with %s", async (_, run) => {
    const { replies } = await submitThrough([{ answer: "ok" }], undefined, { run });
    expect(replies).toEqual(refusedOnce);
  });
});
