import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect, Result } from "effect";
import type { RunEvent, RunSnapshot } from "../../src/engine/run-machine.ts";

const ACTIONS = [
  "start",
  "openA",
  "openB",
  "resolveA",
  "resolveB",
  "complete",
  "fail",
  "cancel",
] as const;
type Action = (typeof ACTIONS)[number];

const TAG_OF: Readonly<Record<Action, string>> = {
  start: "Start",
  openA: "GateOpened",
  openB: "GateOpened",
  resolveA: "GateResolved",
  resolveB: "GateResolved",
  complete: "Complete",
  fail: "Fail",
  cancel: "Cancel",
};

/** Every sequence of up to three actions, in a fixed order. */
const histories: ReadonlyArray<ReadonlyArray<Action>> = [
  [],
  ...ACTIONS.map((a) => [a]),
  ...ACTIONS.flatMap((a) => ACTIONS.map((b) => [a, b])),
  ...ACTIONS.flatMap((a) => ACTIONS.flatMap((b) => ACTIONS.map((c) => [a, b, c]))),
];

interface ModelState {
  readonly status: string;
  readonly gateId?: string;
  readonly reason?: string;
}

interface Rejection {
  readonly tag: string;
  readonly status: string;
  readonly event: string;
}

interface Step {
  readonly status: string;
  readonly detail: string | null;
  readonly terminal: boolean;
  readonly rejection: Rejection | null;
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/** The reference lifecycle, written as a plain transition table. */
const referenceStep = (state: ModelState, action: Action): ModelState | undefined => {
  const gate = action === "openA" || action === "resolveA" ? "gate-a" : "gate-b";
  switch (state.status) {
    case "created":
      if (action === "start") return { status: "running" };
      return action === "cancel" ? { status: "cancelled" } : undefined;
    case "running":
      if (action === "openA" || action === "openB") return { status: "waiting_gate", gateId: gate };
      if (action === "complete") return { status: "completed" };
      if (action === "fail") return { status: "failed", reason: "boom" };
      return action === "cancel" ? { status: "cancelled" } : undefined;
    case "waiting_gate":
      if ((action === "resolveA" || action === "resolveB") && gate === state.gateId) {
        return { status: "running" };
      }
      return action === "cancel" ? { status: "cancelled" } : undefined;
    default:
      return undefined;
  }
};

const view = (state: ModelState, rejection: Rejection | null): Step => ({
  status: state.status,
  detail: state.gateId ?? state.reason ?? null,
  terminal: TERMINAL.has(state.status),
  rejection,
});

const expectedSteps = (plan: ReadonlyArray<Action>): ReadonlyArray<Step> => {
  let state: ModelState = { status: "created" };
  return plan.map((action) => {
    const next = referenceStep(state, action);
    const rejection =
      next === undefined
        ? { tag: "InvalidRunTransition", status: state.status, event: TAG_OF[action] }
        : null;
    state = next ?? state;
    return view(state, rejection);
  });
};

const expectedFinal = (plan: ReadonlyArray<Action>): Step => {
  const last = expectedSteps(plan).at(-1);
  return last === undefined
    ? view({ status: "created" }, null)
    : { status: last.status, detail: last.detail, terminal: last.terminal, rejection: null };
};

const modelOf = (plan: ReadonlyArray<Action>) => ({
  machine: "Run",
  runId: "run-oracle",
  badInput: "input",
  steps: expectedSteps(plan),
  restored: expectedFinal(plan),
  restoredRunId: "run-oracle",
});

const drive = async (plan: ReadonlyArray<Action>) => {
  const run = await import("../../src/engine/run-machine.ts");
  const toEvent = (action: Action): RunEvent => {
    switch (action) {
      case "start":
        return run.RunEvents.Start();
      case "openA":
        return run.RunEvents.GateOpened({ gateId: "gate-a" });
      case "openB":
        return run.RunEvents.GateOpened({ gateId: "gate-b" });
      case "resolveA":
        return run.RunEvents.GateResolved({ gateId: "gate-a" });
      case "resolveB":
        return run.RunEvents.GateResolved({ gateId: "gate-b" });
      case "complete":
        return run.RunEvents.Complete();
      case "fail":
        return run.RunEvents.Fail({ reason: "boom" });
      case "cancel":
        return run.RunEvents.Cancel();
    }
  };
  const stepOf = (snapshot: RunSnapshot, rejection: Rejection | null): Step => {
    const value = (snapshot.state as { readonly value?: { gateId?: string; reason?: string } })
      .value;
    return {
      status: run.runStatus(snapshot),
      detail: value?.gateId ?? value?.reason ?? null,
      terminal: run.isTerminal(snapshot),
      rejection,
    };
  };
  return Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* run.initialRun("run-oracle");
      const badInput = yield* Effect.result(run.initialRun(42 as unknown as string));
      let snapshot = first;
      const steps: Array<Step> = [];
      for (const action of plan) {
        const next = yield* Effect.result(run.transitionRun(snapshot, toEvent(action)));
        if (Result.isSuccess(next)) snapshot = next.success;
        const failure = Result.isFailure(next) ? next.failure : undefined;
        steps.push(
          stepOf(
            snapshot,
            failure instanceof run.InvalidRunTransition
              ? { tag: failure._tag, status: failure.status, event: failure.event }
              : failure === undefined
                ? null
                : { tag: failure._tag, status: "", event: "" },
          ),
        );
      }
      const encoded = yield* run.encodeRunSnapshot(snapshot);
      const decoded = yield* run.decodeRunSnapshot(JSON.parse(JSON.stringify(encoded)));
      return {
        machine: run.RunMachine.id,
        runId: first.value.runId,
        badInput: Result.isFailure(badInput)
          ? (badInput.failure as { readonly boundary?: string }).boundary
          : "accepted",
        steps,
        restored: stepOf(decoded, null),
        restoredRunId: decoded.value.runId,
      };
    }),
  );
};

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

oracleProperty({
  id: "run-lifecycle",
  law: {
    statement:
      "For every sequence of Run events, each event is accepted exactly when the v5 Run lifecycle allows it from the current state (created -> running -> waiting_gate <-> running -> completed | failed, cancel from any non-terminal state, a gate resolves only with its own id); a rejected event fails with InvalidRunTransition naming the current status and the event tag and leaves the state unchanged; completed/failed/cancelled are terminal and absorb every event; a non-string run id is rejected at the machine input boundary; and the JSON snapshot round trip restores the same status, data and run id.",
    authority:
      "docs/technical-decisions.md §v3→v4 引き算 4 (effect-machine Decider kernel, encodeSnapshot/decodeSnapshot) and the M1 Phase 1 brief §1-3",
    limits:
      "Sequences of at most three events over two gate ids; invoke, timers and child machines are not part of this lifecycle.",
  },
  histories: { enumerated: histories, states: ["terminal", "gate-mismatch"] },
  label: (plan) => (plan.length === 0 ? "(none)" : plan.join(",")),
  model: (plan) => modelOf(plan),
  reached: (plan) => {
    const states: Array<string> = [];
    if (expectedSteps(plan).some((step) => step.terminal)) states.push("terminal");
    if (plan.join(",").includes("openA,resolveB")) states.push("gate-mismatch");
    return states;
  },
  driver: async (plan, observe) => {
    try {
      observe("run", await drive(plan));
    } catch (error) {
      observe("run", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("run", "lifecycle", valueAt(trace, "run"), expected) ?? pass,
  owns: ["src/engine/run-machine.ts"],
});
