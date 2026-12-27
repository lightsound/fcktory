import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { compileGraph, seq, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, RepoPolicy, RoleBinding, StepDef } from "../../src/ir/types.ts";
import { dependentOn } from "../../src/engine/independent.ts";
import { planOf } from "../../src/engine/plan.ts";
import { foldEvents } from "../../src/engine/trail.ts";
import { type Draft, ENV, log } from "../support/hand-log.ts";
import { startFor } from "../support/created.ts";
import { withStore } from "../support/harness.ts";
import { customAi } from "../support/sim-plans.ts";
import { ended, logOf, makeStage, settle } from "../support/stage.ts";

/*
 * The second look at who reviews whose work, just before a review starts
 * (docs/design/m4-quota-switch.md §4). doctor refuses these casts first, so it is out here.
 */
vi.mock("../../src/ir/doctor.ts", () => ({ doctor: () => [] }));

const CLAUDE: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "a",
  model: "c",
  authProfile: "subscription",
};
const CODEX: RoleBinding = {
  ...CLAUDE,
  vendor: "openai",
  cli: "codex",
  accountId: "o",
  model: "g",
};
const impl = (station = "forge") => step({ ...customAi("impl", "@dev"), station } as StepDef);
const rev = (station = "council_room") =>
  step({ ...customAi("rev", "@rev"), station, workspace: "readonly" } as StepDef);

const run = (flow: Flow, cast: Cast, policy: RepoPolicy = { visibility: "private" }) =>
  withStore(
    Effect.gen(function* () {
      yield* startFor(yield* Effect.orDie(compileGraph(flow)), { cast, policy });
      const stage = yield* makeStage();
      const fiber = yield* stage.drive();
      for (const id of ["impl", "rev"]) {
        if (stage.names().includes(id)) stage.end(id);
        yield* settle;
      }
      yield* ended(fiber);
      const log = yield* logOf();
      const started = log.some((e) => e.type === "node.started" && e.nodeId === "rev");
      return { called: stage.called, started, end: log.at(-1) };
    }),
  );
const SAME: Cast = { "@dev": CLAUDE, "@rev": { ...CLAUDE, accountId: "b", model: "d" } };

describe("a review of one's own company's work", () => {
  it("is stopped before it starts, even if the cast was let through", async () => {
    for (const [made, reviewed] of [
      ["forge"],
      ["design_room"],
      ["lab_deep"],
      ["forge", "lab_deep"],
    ]) {
      const out = await run(seq(impl(made), rev(reviewed)), SAME);
      expect(out).toMatchObject({
        called: ["impl"],
        started: false,
        end: { type: "run.failed", data: { failure: "crash", cause: { nodeId: "rev" } } },
      });
    }
  });

  it("goes ahead where the policy says another context is enough, in that very word", async () => {
    const loose: RepoPolicy = { visibility: "private", reviewIndependence: "context" };
    expect(await run(seq(impl(), rev()), SAME, loose)).toMatchObject({
      called: ["impl", "rev"],
      end: { type: "run.completed" },
    });
    const other = { visibility: "private", reviewIndependence: "none" } as unknown as RepoPolicy;
    expect((await run(seq(impl(), rev()), SAME, other)).called).toEqual(["impl"]);
  });

  it("goes ahead for another company, and where nothing is reviewed", async () => {
    const done = { called: ["impl", "rev"], end: { type: "run.completed" } };
    expect(await run(seq(impl(), rev()), { "@dev": CLAUDE, "@rev": CODEX })).toMatchObject(done);
    expect(await run(seq(impl(), rev("lab_fast")), SAME)).toMatchObject(done);
    // The review first: there is no work yet.
    expect(await run(seq(rev(), impl()), SAME)).toMatchObject({ called: ["rev", "impl"] });
  });
});

describe("dependentOn: by what really ran", () => {
  const cast: Cast = { "@dev": { ...CLAUDE, fallback: CODEX }, "@rev": CLAUDE };
  const asked = async (
    binding: RoleBinding,
    drafts: ReadonlyArray<Draft>,
    more: object = {},
    execId = "e2",
    nodeId = "rev",
  ) => {
    const flow = seq(
      impl(),
      step({ ...customAi("aside", "@dev"), station: "lab_fast", workspace: "readonly" } as StepDef),
      rev(),
    );
    const ir = await Effect.runPromise(compileGraph(flow));
    const state = foldEvents("r", log(drafts));
    const at = { nodeId, execId };
    return dependentOn({ ...planOf(ir, "p", ENV)!, ...more }, cast, state, at, binding);
  };
  const made = (nodeId: string, binding?: object, sealed = true): ReadonlyArray<Draft> => {
    const ids = { scope: [], nodeId, execId: nodeId === "impl" ? "e1" : "e0" };
    const data = binding === undefined ? {} : { binding };
    return [
      { type: "node.queued", ...ids },
      { type: "node.started", ...ids, data },
      ...(sealed ? [{ type: "exec.sealed" as const, ...ids, data: { treeSha: "t" } }] : []),
    ];
  };
  const second = { index: 1, vendor: "openai", model: "g" };

  it("goes by the candidate that did the work, not by the role's own", async () => {
    expect(await asked(CODEX, made("impl", second))).toBe(
      "review 'rev' would run on 'openai', as the work of 'impl' did",
    );
    expect(await asked(CLAUDE, made("impl", second))).toBe(undefined);
    expect(await asked(CLAUDE, made("impl"))).toContain("'anthropic'");
    expect(await asked(CODEX, made("impl"))).toBe(undefined);
  });

  it("refuses where the log does not say who did the work", async () => {
    const unknown = made("impl", { ...second, index: 5 });
    const why = "the log does not say who did the work of 'impl', which review 'rev' is of";
    expect(await asked(CODEX, unknown)).toBe(why);
    // Nor is it enough that the review has a context of its own.
    expect(await asked(CODEX, unknown, { reviewIndependence: "context" })).toBe(why);
  });

  it("asks only of sealed work that it reviews", async () => {
    expect(await asked(CLAUDE, made("impl", undefined, false))).toBe(undefined);
    expect(await asked(CLAUDE, made("aside"))).toBe(undefined);
    // Who reviews nothing may be of the same company.
    expect(await asked(CLAUDE, made("impl"), {}, "e2", "aside")).toBe(undefined);
    expect(await asked(CLAUDE, [...made("aside"), ...made("impl")])).toContain("'impl'");
  });

  it("never lets one execution review itself, whatever the policy says", async () => {
    const loose = { reviewIndependence: "context" };
    expect(await asked(CLAUDE, made("impl"), loose)).toBe(undefined);
    expect(await asked(CLAUDE, made("impl"), loose, "e1")).toBe(
      "review 'rev' is the execution that did the work",
    );
  });
});
