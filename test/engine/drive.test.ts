import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  PartDefect,
  ToolRunner,
} from "../../src/engine/services.ts";
import { compileGraph, seq, step } from "../../src/ir/dsl.ts";
import type { StepDef } from "../../src/ir/types.ts";
import { STRICT_OBJ } from "../support/sim-plans.ts";
import { withStore } from "../support/harness.ts";
import { tool } from "../support/hand-log.ts";
import { startFor } from "../support/created.ts";

const never = () => Effect.fail(new PartDefect({ reason: "not called" }));
const silentDesk = Layer.mergeAll(
  Layer.succeed(AiExecutor, { run: never, seal: never }),
  Layer.succeed(ToolRunner, {
    check: () => Effect.succeed({ _tag: "exited" as const, port: "pass" }),
    fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
  }),
  Layer.succeed(GateDesk, { present: () => Effect.void }),
  Layer.succeed(Shipper, { ship: never }),
  Layer.succeed(MapSource, { keys: never }),
  Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
  Layer.succeed(Secrets, { capability: (execId) => Effect.succeed(execId) }),
);

describe("drive", () => {
  // E11: a run the driver leaves is terminal, or waits on exactly one open Gate.
  it("returns with one open Gate and no terminal event when nobody answers", async () => {
    const gate = step({
      kind: "gate",
      id: "g",
      label: "g",
      station: "control_tower",
      portJsonSchemas: { approve: STRICT_OBJ },
    });
    // A check with D3's ports, so the entry's doctor accepts the run.
    const check = step({
      ...(tool("t") as Extract<StepDef, { readonly kind: "tool" }>),
      exitCodePortMap: { "0": "pass", "1": "fail" },
    });
    const ir = await Effect.runPromise(compileGraph(seq(check, gate)));
    const end = await withStore(
      Effect.gen(function* () {
        yield* startFor(ir);
        return yield* drive("r", "simulate").pipe(Effect.provide(silentDesk));
      }),
    );
    expect(end.run.status).toBe("running");
    expect(Object.values(end.run.gates).map((g) => g.status)).toEqual(["open"]);
  });
});
