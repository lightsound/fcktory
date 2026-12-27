import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import fc from "fast-check";
import {
  decodeRunSnapshot,
  encodeRunSnapshot,
  initialRun,
  InvalidRunTransition,
  isTerminal,
  RunEvents,
  RunMachine,
  runStatus,
  transitionRun,
  type RunEvent,
  type RunSnapshot,
  type RunStatus,
} from "../../src/engine/run-machine.ts";

const eventByName: Readonly<Record<string, RunEvent>> = {
  start: RunEvents.Start(),
  openA: RunEvents.GateOpened({ gateId: "gate-a" }),
  openB: RunEvents.GateOpened({ gateId: "gate-b" }),
  resolveA: RunEvents.GateResolved({ gateId: "gate-a" }),
  resolveB: RunEvents.GateResolved({ gateId: "gate-b" }),
  complete: RunEvents.Complete(),
  fail: RunEvents.Fail({ reason: "boom" }),
  cancel: RunEvents.Cancel(),
};

const walk = (events: ReadonlyArray<RunEvent>) =>
  Effect.gen(function* () {
    let snapshot: RunSnapshot = yield* initialRun("run-1");
    for (const event of events) snapshot = yield* transitionRun(snapshot, event);
    return snapshot;
  });

const rejected = (snapshot: RunSnapshot, event: RunEvent) =>
  Effect.map(Effect.result(transitionRun(snapshot, event)), (result) =>
    Result.isFailure(result) ? result.failure : undefined,
  );

describe("run machine", () => {
  it.effect("starts in created with the run id as root data", () =>
    Effect.gen(function* () {
      const snapshot = yield* initialRun("run-42");
      expect(RunMachine.id).toBe("Run");
      expect(runStatus(snapshot)).toBe("created");
      expect(snapshot.value.runId).toBe("run-42");
      expect(isTerminal(snapshot)).toBe(false);
    }),
  );

  it.effect.each<[string, ReadonlyArray<string>, RunStatus, boolean]>([
    ["start", ["start"], "running", false],
    ["open gate", ["start", "openA"], "waiting_gate", false],
    ["resolve gate", ["start", "openA", "resolveA"], "running", false],
    ["complete", ["start", "complete"], "completed", true],
    ["fail", ["start", "fail"], "failed", true],
    ["cancel created", ["cancel"], "cancelled", true],
    ["cancel running", ["start", "cancel"], "cancelled", true],
    ["cancel waiting", ["start", "openA", "cancel"], "cancelled", true],
  ])("%s", ([, names, status, terminal]) =>
    Effect.gen(function* () {
      const snapshot = yield* walk(names.map((name) => eventByName[name]!));
      expect(runStatus(snapshot)).toBe(status);
      expect(isTerminal(snapshot)).toBe(terminal);
    }),
  );

  it.effect("records the open gate and the failure reason", () =>
    Effect.gen(function* () {
      const waiting = yield* walk([eventByName.start!, eventByName.openB!]);
      expect(waiting.state).toEqual({
        path: "WaitingGate",
        value: { _tag: "WaitingGate", gateId: "gate-b" },
      });
      const failed = yield* walk([eventByName.start!, eventByName.fail!]);
      expect(failed.state).toEqual({ path: "Failed", value: { _tag: "Failed", reason: "boom" } });
    }),
  );

  it.effect.each<[string, ReadonlyArray<string>, string, RunStatus]>([
    ["complete before start", [], "complete", "created"],
    ["gate before start", [], "openA", "created"],
    ["fail before start", [], "fail", "created"],
    ["start twice", ["start"], "start", "running"],
    ["resolve without gate", ["start"], "resolveA", "running"],
    ["resolve another gate", ["start", "openA"], "resolveB", "waiting_gate"],
    ["complete while waiting", ["start", "openA"], "complete", "waiting_gate"],
    ["restart completed", ["start", "complete"], "start", "completed"],
    ["cancel failed", ["start", "fail"], "cancel", "failed"],
  ])("rejects %s", ([, names, eventName, status]) =>
    Effect.gen(function* () {
      const snapshot = yield* walk(names.map((name) => eventByName[name]!));
      const error = yield* rejected(snapshot, eventByName[eventName]!);
      expect(error).toBeInstanceOf(InvalidRunTransition);
      expect(error).toMatchObject({
        _tag: "InvalidRunTransition",
        status,
        event: eventByName[eventName]!._tag,
      });
    }),
  );

  it.effect("terminal states absorb every event", () =>
    Effect.gen(function* () {
      const events = Object.values(eventByName);
      for (const ending of ["complete", "fail", "cancel"]) {
        const snapshot = yield* walk([eventByName.start!, eventByName[ending]!]);
        for (const event of events) {
          expect(yield* rejected(snapshot, event)).toBeInstanceOf(InvalidRunTransition);
        }
      }
    }),
  );

  it.effect("snapshots round-trip through JSON", () =>
    Effect.gen(function* () {
      const arbitrary = fc.array(fc.constantFrom(...Object.keys(eventByName)), { maxLength: 8 });
      const samples = fc.sample(arbitrary, { seed: 20261218, numRuns: 100 });
      for (const names of samples) {
        let snapshot = yield* initialRun("run-rt");
        for (const name of names) {
          const next = yield* Effect.result(transitionRun(snapshot, eventByName[name]!));
          if (Result.isSuccess(next)) snapshot = next.success;
        }
        const encoded = yield* encodeRunSnapshot(snapshot);
        const decoded = yield* decodeRunSnapshot(JSON.parse(JSON.stringify(encoded)));
        expect(decoded.value).toEqual(snapshot.value);
        expect(decoded.state).toEqual(snapshot.state);
        expect(runStatus(decoded)).toBe(runStatus(snapshot));
        expect(isTerminal(decoded)).toBe(isTerminal(snapshot));
        expect(yield* encodeRunSnapshot(decoded)).toEqual(encoded);
      }
    }),
  );

  it.effect("rejects malformed encoded snapshots", () =>
    Effect.gen(function* () {
      const result = yield* Effect.result(decodeRunSnapshot({ _tag: "MachineSnapshot" }));
      expect(Result.isFailure(result)).toBe(true);
    }),
  );
});
