import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  initialSeal,
  nextDeadline,
  SEAL_DEFAULTS,
  sealStep,
  type SealAction,
  type SealEvent,
  type SealState,
} from "../../../src/sandbox/claude/seal.ts";

const run = (events: ReadonlyArray<SealEvent>) => {
  let state: SealState = initialSeal;
  const actions: Array<readonly [SealEvent, SealAction]> = [];
  for (const event of events) {
    const next = sealStep(state, event, SEAL_DEFAULTS);
    state = next.state;
    for (const action of next.actions) actions.push([event, action]);
  }
  return { state, actions };
};

describe("SEAL_DEFAULTS", () => {
  it("waits 6 s for a natural exit, then 2 s after SIGTERM", () => {
    expect(SEAL_DEFAULTS).toEqual({ drainMs: 6000, killGraceMs: 2000 });
  });
});

describe("sealStep", () => {
  it("accepts calls and one submit, then rejects every later MCP call", () => {
    const { actions, state } = run([
      { type: "mcp_call", at: 0 },
      { type: "submit", port: "pass", at: 10 },
      { type: "submit", port: "fail", at: 11 },
      { type: "mcp_call", at: 12 },
      { type: "exited", at: 500, code: 0, signal: null },
    ]);
    expect(actions.map(([, action]) => action)).toEqual([
      { type: "accept_call" },
      { type: "accept_submit", port: "pass" },
      { type: "reject", reason: "sealed" },
      { type: "reject", reason: "sealed" },
      {
        type: "finish",
        outcome: { port: "pass", forced: false, sessionResumable: true, code: 0, signal: null },
      },
    ]);
    expect(state.phase).toBe("finished");
  });

  it("sends SIGTERM once the drain period ends, and SIGKILL after the grace", () => {
    const { actions } = run([
      { type: "submit", port: "pass", at: 1000 },
      { type: "tick", at: 6999 },
      { type: "tick", at: 7000 },
      { type: "tick", at: 7001 },
      { type: "tick", at: 8999 },
      { type: "tick", at: 9000 },
      { type: "tick", at: 9500 },
      { type: "exited", at: 9600, code: null, signal: "SIGKILL" },
    ]);
    expect(actions.map(([event, action]) => [event.at, action])).toEqual([
      [1000, { type: "accept_submit", port: "pass" }],
      [7000, { type: "signal", signal: "SIGTERM" }],
      [9000, { type: "signal", signal: "SIGKILL" }],
      [
        9600,
        {
          type: "finish",
          outcome: {
            port: "pass",
            forced: true,
            sessionResumable: false,
            code: null,
            signal: "SIGKILL",
          },
        },
      ],
    ]);
  });

  it("counts a SIGTERM exit as forced, not as a failure", () => {
    const { state } = run([
      { type: "submit", port: "pass", at: 0 },
      { type: "tick", at: 6000 },
      { type: "exited", at: 6100, code: 143, signal: null },
    ]);
    expect(state).toEqual({
      phase: "finished",
      outcome: { port: "pass", forced: true, sessionResumable: false, code: 143, signal: null },
    });
  });

  it("finishes without a port when the CLI exits before submitting", () => {
    const { state, actions } = run([
      { type: "tick", at: 100_000 },
      { type: "exited", at: 100_001, code: 1, signal: null },
      { type: "submit", port: "pass", at: 100_002 },
      { type: "mcp_call", at: 100_003 },
      { type: "exited", at: 100_004, code: 0, signal: null },
      { type: "tick", at: 200_000 },
    ]);
    expect(state).toEqual({
      phase: "finished",
      outcome: { port: null, forced: false, sessionResumable: true, code: 1, signal: null },
    });
    expect(actions.map(([, action]) => action)).toEqual([
      {
        type: "finish",
        outcome: { port: null, forced: false, sessionResumable: true, code: 1, signal: null },
      },
      { type: "reject", reason: "exited" },
      { type: "reject", reason: "exited" },
    ]);
  });

  it("does nothing on ticks while running", () => {
    expect(sealStep(initialSeal, { type: "tick", at: 1e9 }, SEAL_DEFAULTS)).toEqual({
      state: initialSeal,
      actions: [],
    });
  });

  it("uses the configured periods", () => {
    const config = { drainMs: 10, killGraceMs: 5 };
    let state = sealStep(initialSeal, { type: "submit", port: "p", at: 0 }, config).state;
    expect(sealStep(state, { type: "tick", at: 9 }, config).actions).toEqual([]);
    const termed = sealStep(state, { type: "tick", at: 10 }, config);
    expect(termed.actions).toEqual([{ type: "signal", signal: "SIGTERM" }]);
    state = termed.state;
    expect(sealStep(state, { type: "tick", at: 14 }, config).actions).toEqual([]);
    expect(sealStep(state, { type: "tick", at: 15 }, config).actions).toEqual([
      { type: "signal", signal: "SIGKILL" },
    ]);
  });
});

describe("nextDeadline", () => {
  it("is the drain end, then the kill time, and none otherwise", () => {
    expect(nextDeadline(initialSeal, SEAL_DEFAULTS)).toBeUndefined();
    const sealed = sealStep(
      initialSeal,
      { type: "submit", port: "p", at: 100 },
      SEAL_DEFAULTS,
    ).state;
    expect(nextDeadline(sealed, SEAL_DEFAULTS)).toBe(6100);
    const termed = sealStep(sealed, { type: "tick", at: 6200 }, SEAL_DEFAULTS).state;
    expect(nextDeadline(termed, SEAL_DEFAULTS)).toBe(8200);
    const killed = sealStep(termed, { type: "tick", at: 8200 }, SEAL_DEFAULTS).state;
    expect(nextDeadline(killed, SEAL_DEFAULTS)).toBeUndefined();
    const done = sealStep(
      killed,
      { type: "exited", at: 8300, code: null, signal: "SIGKILL" },
      SEAL_DEFAULTS,
    ).state;
    expect(nextDeadline(done, SEAL_DEFAULTS)).toBeUndefined();
  });
});

const eventArb: fc.Arbitrary<SealEvent> = fc.oneof(
  fc.record({
    type: fc.constant("submit" as const),
    port: fc.constantFrom("pass", "fail"),
    at: fc.nat(20_000),
  }),
  fc.record({ type: fc.constant("mcp_call" as const), at: fc.nat(20_000) }),
  fc.record({ type: fc.constant("tick" as const), at: fc.nat(20_000) }),
  fc.record({
    type: fc.constant("exited" as const),
    at: fc.nat(20_000),
    code: fc.option(fc.integer({ min: 0, max: 255 })),
    signal: fc.option(fc.constantFrom("SIGTERM", "SIGKILL")),
  }),
);

/** Events in time order, as the adapter delivers them. */
const historyArb = fc
  .array(eventArb, { maxLength: 30 })
  .map((events) => [...events].sort((a, b) => a.at - b.at));

describe("Seal & Drain laws", () => {
  it("accepts at most one submit, and nothing MCP after it", () => {
    fc.assert(
      fc.property(historyArb, (events) => {
        const { actions } = run(events);
        const accepted = actions.filter(([, a]) => a.type === "accept_submit");
        expect(accepted.length).toBeLessThanOrEqual(1);
        const sealedAt = actions.findIndex(([, a]) => a.type === "accept_submit");
        if (sealedAt !== -1) {
          for (const [, action] of actions.slice(sealedAt + 1)) {
            expect(action.type === "accept_call" || action.type === "accept_submit").toBe(false);
          }
        }
      }),
    );
  });

  it("signals only after the periods, SIGKILL only after SIGTERM, and finishes once", () => {
    fc.assert(
      fc.property(historyArb, (events) => {
        const { actions } = run(events);
        const seal = actions.find(([, a]) => a.type === "accept_submit");
        const term = actions.find(([, a]) => a.type === "signal" && a.signal === "SIGTERM");
        const kill = actions.find(([, a]) => a.type === "signal" && a.signal === "SIGKILL");
        if (term) expect(term[0].at - seal![0].at).toBeGreaterThanOrEqual(SEAL_DEFAULTS.drainMs);
        if (kill)
          expect(kill[0].at - term![0].at).toBeGreaterThanOrEqual(SEAL_DEFAULTS.killGraceMs);
        expect(actions.filter(([, a]) => a.type === "signal").length).toBeLessThanOrEqual(2);
        const finishes = actions.filter(([, a]) => a.type === "finish");
        expect(finishes.length).toBeLessThanOrEqual(1);
        const [first] = finishes;
        if (first !== undefined && first[1].type === "finish") {
          const { outcome } = first[1];
          expect(outcome.forced).toBe(term !== undefined && term[0].at <= first[0].at);
          expect(outcome.sessionResumable).toBe(!outcome.forced);
          expect(outcome.port).toBe(
            seal !== undefined && seal[1].type === "accept_submit" ? seal[1].port : null,
          );
        }
      }),
    );
  });
});
