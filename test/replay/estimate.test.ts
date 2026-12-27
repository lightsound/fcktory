import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import { verify } from "../../src/ir/verify.ts";
import { fullEstimate, reviewEstimate } from "../../src/replay/estimate.ts";
import { referencePipeline } from "../../src/sim/reference.ts";
import { customAi, customTool, STRICT_OBJ } from "../support/sim-plans.ts";

const graphOf = (flow: Flow) => Effect.runPromise(compileGraph(flow));
const ai = (id: string, more: object = {}) =>
  step({ ...customAi(id, "@implementer"), ...more } as StepDef);
const reviewer = (id: string, more: object = {}) => ai(id, { station: "council_room", ...more });
const again = (max: number) => ({ retry: { max, on: ["no_submit"] } });
const gate = (id: string, ports: ReadonlyArray<string> = ["approve", "amend"]) =>
  step({
    kind: "gate",
    id,
    label: id,
    station: "control_tower",
    portJsonSchemas: Object.fromEntries(ports.map((port) => [port, STRICT_OBJ])),
  });
const rounds = (id: string, maxAuto: number, maxTotal = maxAuto) => ({
  id,
  maxAuto,
  maxHuman: 1,
  maxTotal,
  stallFingerprints: 2,
});
const fixing = (id: string, maxAuto: number, body: Flow, maxTotal?: number) =>
  loop(rounds(id, maxAuto, maxTotal), seq(body, step(customTool(`${id}_t`, `${id}-check`))), {
    repeatOn: ["fail"],
  });
const most = async (flow: Flow) => fullEstimate(await graphOf(flow), undefined).most;

describe("the most starts of a full replay", () => {
  it("multiplies retries, nested loops and maps, and adds the nodes", async () => {
    expect(await most(seq(ai("a"), ai("b", again(2))))).toBe(4);
    expect(await most(fixing("l", 3, ai("a", again(1))))).toBe(6);
    expect(await most(fixing("out", 2, fixing("in", 3, ai("a"))))).toBe(6);
    expect(
      await most(
        seq(
          ai("w"),
          map({ sourceId: "changed_files" }, reviewer("r", again(1)), {
            id: "m",
            keySelectorId: "path",
            maxItems: 5,
          }),
        ),
      ),
    ).toBe(11);
  });

  it("counts shadows, whose AIs run too", async () => {
    expect(await most(par({ a: ai("a"), s: shadow(ai("s")) }, { id: "p", join: "all" }))).toBe(2);
  });

  it("stops at the first gate, whose answer alone goes round the loop again", async () => {
    const flow = seq(
      loop(rounds("human", 4), seq(fixing("dev", 3, ai("a")), gate("g")), { repeatOn: ["amend"] }),
      ai("after"),
    );
    const { nodes, most: starts } = fullEstimate(await graphOf(flow), undefined);
    expect(nodes.map(({ id }) => id)).toEqual(["a"]);
    expect(starts).toBe(3);
    // The reference: three designers, the implementer twice, two reviewers.
    expect(await most(referencePipeline)).toBe(7);
  });

  it("counts what runs once a loop is used up", async () => {
    const flow = loop(
      { ...rounds("l", 2), onExhausted: seq(ai("rescue"), gate("g", ["approve"])) },
      seq(ai("a"), step(customTool("t", "check"))),
      { repeatOn: ["fail"] },
    );
    expect(await most(flow)).toBe(3);
  });

  it("says unknown, not 0, when nobody recorded the usage", async () => {
    expect(fullEstimate(await graphOf(ai("a")), undefined).likeSource).toBeUndefined();
  });
});

describe("a review replay", () => {
  it("runs each reviewer of the main line once, whatever is around it", async () => {
    const flow = seq(
      fixing("l", 3, seq(ai("a"), reviewer("r1", again(1)))),
      par({ r: reviewer("r2"), s: shadow(reviewer("s")) }, { id: "p", join: "all" }),
      on(gate("g"), { approve: ai("after") }),
    );
    const { nodes, likeSource, most: starts } = reviewEstimate(await graphOf(flow));
    expect(nodes.map(({ id }) => id).toSorted()).toEqual(["r1", "r2"]);
    expect(likeSource).toBe(2);
    expect(starts).toBe(3);
  });
});

describe("the verifiers, who start only when a finding is in doubt", () => {
  const checking = verify({
    id: "v",
    roles: [{ role: "@verifier", escalateTo: "@judge" }],
    timeoutMs: 1000,
  });

  it("are counted by themselves in a full replay, and are no reviewer of a review one", async () => {
    const graph = await graphOf(
      seq(fixing("l", 3, seq(ai("a"), reviewer("r"), checking)), gate("g")),
    );
    const tally = (starts: number) => ({
      starts,
      tokens: 0,
      unknownTokens: starts,
      costUsd: 0,
      unknownCost: starts,
      switched: 0,
    });
    const usage = {
      gateReached: true,
      nodes: Object.entries({ a: 2, r: 2, v_1: 1, v_1_strong: 0 }).map(([nodeId, starts]) => ({
        nodeId,
        role: "@x",
        untilGate: tally(starts),
        whole: tally(starts),
      })),
    };
    const full = fullEstimate(graph, usage);
    expect(full.nodes.map(({ id }) => id).toSorted()).toEqual(["a", "r", "v_1", "v_1_strong"]);
    expect([full.likeSource, full.most]).toEqual([4, 6]);
    expect(full.verifiers).toEqual({ likeSource: 1, most: 6 });
    expect(fullEstimate(graph, undefined).verifiers).toEqual({ likeSource: undefined, most: 6 });
    const review = reviewEstimate(graph);
    expect(review.nodes.map(({ id }) => id)).toEqual(["r"]);
    expect([review.likeSource, review.most, review.verifiers]).toEqual([1, 1, undefined]);
  });

  it("are not spoken of where a flow has none", async () => {
    expect(fullEstimate(await graphOf(ai("a")), undefined).verifiers).toBeUndefined();
  });
});
