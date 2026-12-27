import { describe, expect, it } from "vitest";
import type { RunState } from "../../../src/reducer/types.ts";
import type { DurableEventType, Seg } from "../../../src/schema/types.ts";
import * as C from "../src/model/core.ts";
import { cursorOf, HARBOR } from "../src/model/station.ts";
import {
  ai,
  begun,
  checked,
  checksGraph,
  created,
  type Data,
  part,
  playThrough,
  recordOf,
  running,
  seen,
  type Step,
  workGraph,
} from "./support.ts";

const artifact = {
  artifactId: "a",
  kind: "log",
  title: "t",
  mimeType: "text/plain",
  byteSize: 1,
  sha256: "s",
  uri: "u",
} as const;

/** One of every type there is: a type added to the schema fails the type check until it is here. */
const EVERY: { readonly [T in DurableEventType]: Data<T> } = {
  "run.created": created(workGraph),
  "run.started": {},
  "run.completed": {},
  "run.failed": { failure: "secret_detected" },
  "run.cancelled": {},
  "map.expanded": { keys: ["k"] },
  "join.resolved": { port: "unopposed" },
  "node.queued": { station: "forge" },
  "node.started": { binding: { index: 0, vendor: "anthropic", model: "m" } },
  "exec.sealing": { port: "done", output: null },
  "exec.sealed": {},
  "seal.drift": { expected: "a", actual: "b" },
  "node.completed": { port: "done" },
  "node.failed": { failure: "crash" },
  "proof.issued": {
    attestation: {
      kind: "machine_proof",
      checkId: "c",
      checkSpecDigest: "d",
      toolchainDigest: "t",
      depsDigest: "e",
      treeSha: "s",
      treeKind: "source",
      status: "pass",
      covers: [],
    },
  },
  "edge.traversed": { edgeId: "e1", fromPort: "done", toNodeId: "review_1" },
  "loop.iteration.started": {},
  "actor.spawned": { role: "@impl", harness: "claude" },
  "actor.activity": { toolKind: "edit", gist80: "src/a.ts" },
  "actor.handoff": { toActorId: "b" },
  "actor.finished": {},
  "check.finished": { checkId: "c", status: "inconclusive", covers: ["lint"] },
  "findings.reconciled": { agreed: [], solo: [], contested: [] },
  "gate.opened": { gateId: "g", options: ["approve"] },
  "gate.resolved": { gateId: "g", port: "approve" },
  "ship.completed": { port: "blocked" },
  "artifact.created": { artifact },
  "usage.reported": { tokens: 1, costUsd: 0.1 },
  "score.recorded": { scorer: "s", label: "l", score: 1 },
  "quota.observed": { vendor: "openai", accountId: "a", status: "rejected", window: "5h" },
  "run.held": { mode: "waiting", parts: [part] },
};
const TYPES = Object.keys(EVERY) as ReadonlyArray<DurableEventType>;

describe("every event and every state of a run", () => {
  it.each(TYPES)("plays through a run with %s, of a node or of none", (type) => {
    for (const nodeId of ["impl", "review_1", "not_in_the_graph", undefined]) {
      playThrough(begun(workGraph, [type, nodeId, EVERY[type]]));
      playThrough(begun(workGraph, ...running("impl"), [type, nodeId, EVERY[type]]));
    }
  });

  it("goes on past an event of a type it does not know", () => {
    const rec = begun(
      workGraph,
      ...running("impl"),
      ["vm.moved", "impl", { to: "tokyo" }],
      ["vm.moved", undefined, { to: "tokyo" }, [{ kind: "vm", node: "v" } as unknown as Seg]],
      ["node.completed", "impl", { port: "done" }],
    );
    const now = playThrough(rec);
    expect(now.steps[0]).toMatchObject({ st: "done", port: "done" });
    // Even where nothing before it says what the run is.
    expect(playThrough(recordOf([["vm.moved"]])).m.s.status).toBe("none");
  });

  it("has words for every state of a run", () => {
    const states: { readonly [S in RunState["status"]]: readonly [C.RunRecord, string] } = {
      none: [recordOf([["vm.moved"]]), "次の工程へ進むところ"],
      created: [recordOf([["run.created", undefined, created(workGraph)]]), "次の工程へ進むところ"],
      running: [begun(workGraph, ...running("impl")), "impl が動いています"],
      completed: [begun(workGraph, ["run.completed"]), "完了しました"],
      failed: [begun(workGraph, ["run.failed", undefined, { failure: "crash" }]), "失敗しました"],
      cancelled: [begun(workGraph, ["run.cancelled"]), "中止されました"],
    };
    for (const [status, [rec, text]] of Object.entries(states)) {
      const now = playThrough(rec);
      expect([now.m.s.status, now.summary.text]).toEqual([status, text]);
    }
  });
});

describe("a plan of checks only", () => {
  it("is not celebrated when a check did not pass, though the run is complete", () => {
    const now = playThrough(
      begun(checksGraph, ...checked("test_a", "fail"), ...checked("cmd_b", "pass"), [
        "run.completed",
      ]),
    );
    expect(now.summary).toEqual({ st: "failed", text: "通らなかった検査：検査 test_a" });
    expect(C.isCleared(now.m)).toBe(false);
    expect(now.world.stops.find((s) => s.id === HARBOR)!.st).toBe("idle");
    expect(now.world.roads.every((r) => r.count === 0)).toBe(true);
    expect(now.log.at(-1)).toMatchObject({
      tone: "lose",
      text: "検査はすべて終わった。通らなかった検査：検査 test_a",
    });
    expect(now.marks.at(-1)).toMatchObject({ st: "failed" });
    // There is no implementing step to send it back to.
    expect(now.steps[0]!.why).toBe("機械の検査に通りませんでした。");
  });

  it("counts a check that could not run as one that did not pass", () => {
    const now = playThrough(
      begun(
        checksGraph,
        ...running("test_a"),
        ["node.failed", "test_a", { failure: "check_inconclusive" }],
        ...checked("cmd_b", "pass"),
        ["run.completed"],
      ),
    );
    expect(now.summary.text).toBe("通らなかった検査：検査 test_a");
  });

  it("is complete when all passed, and shows no mark of the plan's own", () => {
    const covers: Step = [
      "check.finished",
      "test_a",
      { checkId: "a", status: "pass", covers: ["lint", "do-plan:p-1"] },
    ];
    const now = playThrough(
      begun(
        checksGraph,
        ...running("test_a"),
        covers,
        ["node.completed", "test_a", { port: "pass" }],
        ...checked("cmd_b", "pass"),
        ["run.completed"],
      ),
    );
    expect(now.summary).toEqual({ st: "done", text: "完了しました" });
    expect(now.party).toEqual([HARBOR]);
    expect(now.steps[0]!.rows.find((r) => r.t === "調べたこと")?.s).toBe("書き方");
  });
});

describe("a run that is over", () => {
  it.each(["run.cancelled", "run.failed"])("leaves nobody at work after %s", (type) => {
    const now = playThrough(
      begun(workGraph, ...running("impl"), [type, undefined, { failure: "crash" }]),
    );
    expect(now.steps[0]).toMatchObject({ st: "stopped" });
    expect(now.steps[0]!.why).toBe("実行が終わったので、途中で取りやめました。");
    expect(now.world.vendors.some((v) => v.active)).toBe(false);
    expect(now.world.stops[0]!.talk).toBeNull();
    expect(now.marks).toHaveLength(1);
  });

  it("asks nobody for an approval any more once it is cancelled", () => {
    const gate = { ...ai("gate", "control_tower", ["approve"]), kind: "gate", role: undefined };
    const graph = { ...workGraph, nodes: { ...workGraph.nodes, gate } };
    const now = playThrough(
      begun(
        graph,
        ...running("gate"),
        ["gate.opened", "gate", { gateId: "g", options: ["approve"] }],
        ["run.cancelled"],
      ),
    );
    expect(now.steps[2]!.st).toBe("stopped");
  });

  it("tells a step that was called off from one that failed", () => {
    const rec = begun(workGraph, ...running("impl"), [
      "node.failed",
      "impl",
      { failure: "cancelled" },
    ]);
    const now = seen(rec, rec.events.length, cursorOf(C.modelAt(rec, rec.events.length - 1)));
    expect(now.steps[0]!.st).toBe("stopped");
    expect(now.log.at(-1)).toMatchObject({
      tone: "plain",
      text: "Claude の仕事は取りやめになった",
    });
    expect(now.beats[0]!.scenes[0]!.text).toBe("取りやめ");
  });
});

describe("a part that waits for its quota before it ever started", () => {
  const held = (mode: string, why: string, more?: number): C.RunRecord =>
    begun(workGraph, ...checked("impl", "done"), [
      "run.held",
      undefined,
      { mode, parts: [{ ...part, why }], ...(more === undefined ? {} : { more }) },
    ]);

  it("is named, and shown as waiting", () => {
    const now = playThrough(held("waiting", "quota_exhausted"));
    expect(now.summary).toEqual({ st: "wait", text: "審査 1 が枠の戻りを待っています" });
    expect(now.steps[1]!.st).toBe("wait");
    expect(now.steps[1]!.why).toContain("Codex の枠を使い切りました。");
    expect(now.world.vendors.find((v) => v.name === "Codex")).toMatchObject({ held: true });
  });

  it("is named when the run stopped for it, with how many more there are", () => {
    const now = playThrough(held("suspended", "reserve", 2));
    expect(now.summary).toEqual({ st: "suspended", text: "枠切れで中断：審査 1 ほか2件" });
    expect(now.steps[1]!.st).toBe("suspended");
    expect(now.steps[1]!.why).toContain("Codex の枠が、残しておく分まで減りました。");
  });
});
