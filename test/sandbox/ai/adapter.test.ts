import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  type AiAdapter,
  type AiSession,
  loginOf,
  readsWork,
  selectAdapter,
  writesWork,
} from "../../../src/sandbox/ai/adapter.ts";

const claude = { cli: "claude", authProfile: "subscription" } as const;
const codex = { cli: "codex", authProfile: "subscription" } as const;

describe("selectAdapter", () => {
  it("picks the adapter of the role's CLI, wherever it is in the list", () => {
    expect(selectAdapter([claude, codex], claude)).toEqual({ ok: true, adapter: claude });
    expect(selectAdapter([claude, codex], codex)).toEqual({ ok: true, adapter: codex });
  });

  it("refuses a CLI no adapter is registered for, naming those that are", () => {
    expect(selectAdapter([claude], codex)).toEqual({
      ok: false,
      reason: "the claude executor got a codex binding",
    });
    expect(selectAdapter([claude, codex], { cli: "agy", authProfile: "subscription" })).toEqual({
      ok: false,
      reason: "the claude/codex executor got a agy binding",
    });
  });

  it("refuses a login the CLI's adapter does not hold, though another adapter does (audit B3)", () => {
    expect(
      selectAdapter([{ cli: "codex", authProfile: "api_key" }, claude], {
        cli: "claude",
        authProfile: "api_key",
      }),
    ).toEqual({
      ok: false,
      reason: "the claude executor has the subscription's token only, not api_key",
    });
  });
});

describe("loginOf", () => {
  it("fails a login that has not come in 10 seconds, naming the CLI", async () => {
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const waiting = yield* Effect.forkChild(
          Effect.flip(loginOf({ cli: "codex", login: Effect.never })),
          { startImmediately: true },
        );
        yield* TestClock.adjust("10 seconds");
        return yield* Fiber.join(waiting);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(error).toMatchObject({
      kind: "LaunchFailed",
      message: "the codex login did not come in 10000 ms",
    });
  });
});

describe("AiSession.failure", () => {
  type Failure = ReturnType<AiSession["failure"]>;

  it("cannot name what the common part or the engine decides (checked by the compiler)", () => {
    const theirs: ReadonlyArray<Failure> = [
      "crash",
      "no_submit",
      "refusal",
      "cli_version_mismatch",
      "lease_lost",
      "auth_required",
      "rate_limited",
      "quota_exhausted",
    ];
    const ours: ReadonlyArray<Failure> = [
      // @ts-expect-error the scan of the sealed tree says it
      "secret_detected",
      // @ts-expect-error the sealed tree's scan says it
      "sandbox_violation",
      // @ts-expect-error our limit, or the box's
      "timeout",
      // @ts-expect-error our limit
      "idle_stalled",
      // @ts-expect-error the store's row says it
      "schema_unmet",
      // @ts-expect-error the engine's
      "budget_exceeded",
      // @ts-expect-error the engine's
      "cancelled",
      // @ts-expect-error a check's
      "check_inconclusive",
      // @ts-expect-error a check's
      "check_unmapped_exit",
    ];
    expect(new Set([...theirs, ...ours]).size).toBe(17);
  });
});

describe("readsWork", () => {
  it("is so for each workspace that shows the AI its files, and for no other", () => {
    for (const workspace of ["readonly", "isolated_write", "write_exclusive"])
      expect(readsWork(workspace)).toBe(true);
    for (const workspace of ["empty", "", undefined, "toString", "something_new"])
      expect(readsWork(workspace)).toBe(false);
  });
});

describe("writesWork", () => {
  it("is so for the two workspaces whose files are the AI's work, and for no other", () => {
    for (const workspace of ["isolated_write", "write_exclusive"])
      expect(writesWork(workspace)).toBe(true);
    for (const workspace of ["readonly", "empty", "", undefined, "toString", "something_new"])
      expect(writesWork(workspace)).toBe(false);
  });
});

describe("AiAdapter: where its violations show (M4-2e)", () => {
  it("does not type-check left out, nor against what its sessions tell", () => {
    const session = {
      argv: [],
      env: {},
      mounts: [],
      allowHosts: [],
      input: () => Effect.void,
      onLine: () => Effect.succeed([]),
      failure: () => "crash" as const,
    };
    const telling = {
      ...session,
      violated: () => false,
      onDropped: () => undefined,
      onEnd: () => undefined,
    };
    const { onDropped: _, ...deaf } = telling;
    const { onEnd: _end, ...endless } = telling;
    const of = <S>(open: S) => ({
      cli: "agy" as const,
      authProfile: "subscription" as const,
      login: Effect.succeed({ secrets: [], open: () => Effect.succeed(open) }),
    });
    const adapters: ReadonlyArray<AiAdapter> = [
      { ...of(telling), violations: "stream" },
      { ...of(session), violations: "none" },
      // @ts-expect-error: left out
      of(session),
      // @ts-expect-error: its sessions tell of violations a resumed seal would not know
      { ...of(telling), violations: "none" },
      // @ts-expect-error: its sessions never tell of one
      { ...of(session), violations: "stream" },
      // @ts-expect-error: a line too long to read could be a violation nobody hears of (R2-N1)
      { ...of(deaf), violations: "stream" },
      // @ts-expect-error: what was still open at the end would be judged by nobody (M4-2i-2)
      { ...of(endless), violations: "stream" },
    ];
    expect(adapters).toHaveLength(7);
  });
});
