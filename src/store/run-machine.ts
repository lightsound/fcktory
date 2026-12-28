import { Machine } from "@typeonce/effect-machine";
import { Data, Effect, Schema } from "effect";

/**
 * The lifecycle of one Run. `Completed`, `Failed`, and `Cancelled` are final:
 * a terminal Run accepts no event at all.
 */
const RunStates = Machine.state({
  fields: { runId: Schema.String },
  states: {
    Created: {},
    Running: {},
    WaitingGate: { fields: { gateId: Schema.String } },
    Completed: { type: "final" },
    Failed: { type: "final", fields: { reason: Schema.String } },
    Cancelled: { type: "final" },
  },
});

export const RunEvents = Machine.events({
  Start: {},
  GateOpened: { gateId: Schema.String },
  GateResolved: { gateId: Schema.String },
  Complete: {},
  Fail: { reason: Schema.String },
  Cancel: {},
});

export const RunMachine = Machine.make({
  id: "Run",
  root: RunStates,
  input: Schema.String,
  events: RunEvents,
}).handle({
  root: ({ input }) => ({ runId: input }),
  initial: { target: "Created" },
  states: {
    Created: {
      on: {
        Start: { target: "Running" },
        Cancel: { target: "Cancelled" },
      },
    },
    Running: {
      on: {
        GateOpened: { target: "WaitingGate", data: ({ event }) => ({ gateId: event.gateId }) },
        Complete: { target: "Completed" },
        Fail: { target: "Failed", data: ({ event }) => ({ reason: event.reason }) },
        Cancel: { target: "Cancelled" },
      },
    },
    WaitingGate: {
      on: {
        GateResolved: {
          target: "Running",
          guard: ({ event, state }) => event.gateId === state.gateId,
        },
        Cancel: { target: "Cancelled" },
      },
    },
  },
});

export type RunSnapshot = Machine.Snapshot<typeof RunStates>;
export type RunEvent = Machine.Machine.EventInput<Machine.Machine.InputEvent<typeof RunMachine>>;

export type RunStatus =
  | "created"
  | "running"
  | "waiting_gate"
  | "completed"
  | "failed"
  | "cancelled";

const STATUS_BY_PATH: Readonly<Record<string, RunStatus>> = {
  Created: "created",
  Running: "running",
  WaitingGate: "waiting_gate",
  Completed: "completed",
  Failed: "failed",
  Cancelled: "cancelled",
};

/** An event that no transition accepts in the Run's current state. */
export class InvalidRunTransition extends Data.TaggedError("InvalidRunTransition")<{
  readonly status: RunStatus;
  readonly event: string;
}> {}

export const runStatus = (snapshot: RunSnapshot): RunStatus => STATUS_BY_PATH[snapshot.state.path]!;

export const isTerminal = (snapshot: RunSnapshot): boolean => Machine.isFinal(RunMachine, snapshot);

export const initialRun = (runId: string) =>
  Effect.map(Machine.planInitial(RunMachine, runId), (planned) => planned.state);

/**
 * Pure, synchronous decision step: the next snapshot for an accepted event,
 * or `InvalidRunTransition` when the current state rejects the event.
 */
export const transitionRun = (snapshot: RunSnapshot, event: RunEvent) =>
  Machine.can(RunMachine, snapshot, event).pipe(
    Effect.flatMap((accepted) =>
      accepted
        ? Effect.void
        : Effect.fail(new InvalidRunTransition({ status: runStatus(snapshot), event: event._tag })),
    ),
    Effect.andThen(Machine.plan(RunMachine, snapshot, event)),
    Effect.map((planned) => planned.next),
  );

export const encodeRunSnapshot = (snapshot: RunSnapshot) =>
  Machine.encodeSnapshot(RunMachine, snapshot);

export const decodeRunSnapshot = (encoded: unknown) => Machine.decodeSnapshot(RunMachine, encoded);
