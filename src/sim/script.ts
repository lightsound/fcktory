import { Context, Effect, Layer } from "effect";
import { isAdvancingPort } from "../ir/ports.ts";
import type { GraphIR, LoopIR } from "../ir/types.ts";
import { nodeKey } from "../reducer/reduce-run.ts";
import type { Seg } from "../schema/types.ts";
import type { Bells } from "../store/events.ts";
import type { ReadSql, WriteSql } from "../store/sql.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../engine/services.ts";
import { brokerFor, postGateAnswer, submitPortViaMcp } from "./observe.ts";
import { sampleValueForSchema } from "./sample.ts";

/*
 * The simulator's parts (docs/design/m2-w0c-engine.md §4-2, appendix A): the legacy
 * engine's fixed answers, each worked out from the folded log alone. Counts run per loop
 * id across loop instances, as the legacy engine counted them.
 */

interface Sim {
  readonly ir: GraphIR;
  readonly runId: string;
  readonly policyDigest: string;
  readonly ownerToken: string;
  readonly handler: (request: Request) => Promise<Response>;
}

type Store = WriteSql | ReadSql | Bells;

/** The humanRound of every loop around a scope, added up (the legacy tree name's round). */
const humanRounds = (scope: ReadonlyArray<Seg>): number =>
  scope.reduce((total, seg) => total + (seg.kind === "loop" ? seg.humanRound : 0), 0);

const innerLoop = (scope: ReadonlyArray<Seg>) =>
  scope.findLast((seg): seg is Extract<Seg, { kind: "loop" }> => seg.kind === "loop");

const preferredPort = (ports: ReadonlyArray<string>): string | undefined =>
  ["approve", "pass", "done", "shipped"].find((p) => ports.includes(p)) ??
  ports.find(isAdvancingPort) ??
  ports[0];

const backFrom = (ir: GraphIR, loop: LoopIR, nodeId: string, port: string): boolean =>
  loop.backEdgeIds.some((id) => {
    const e = ir.edges.find((x) => x.id === id)!;
    return e.fromNodeId === nodeId && e.fromPort === port;
  });

/** The simulator's AI, check, Gate, ship and map key parts. */
export const scriptLayer = (sim: Sim) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const store = yield* Effect.context<Store>();
      const { ir } = sim;
      const writes = (id: string) => {
        const n = ir.nodes[id];
        return (
          n?.kind === "ai" &&
          (n.workspace === "write_exclusive" || n.workspace === "isolated_write")
        );
      };
      // A write's tree is named by the round and the count of writes started in it.
      const seal = (req: Parameters<Context.Service.Shape<typeof AiExecutor>["seal"]>[0]) => {
        const round = humanRounds(req.scope);
        const count = Object.values(req.state.run.nodes).filter(
          (v) => writes(v.nodeId) && humanRounds(v.scope) === round,
        ).length;
        const treeSha = writes(req.node.id) ? `tree-r${round + 1}-${count}` : req.inputTreeSha;
        return { treeSha, tokens: 10, costUsd: 0.01 };
      };
      return Context.make(AiExecutor, {
        seal: (req) => Effect.succeed(seal(req)),
        run: (req) =>
          Effect.gen(function* () {
            const { node } = req;
            const out = seal(req);
            const port = preferredPort(Object.keys(node.portJsonSchemas));
            // An AI that has no port to submit to never submits.
            if (port === undefined)
              return { _tag: "failed" as const, failure: "no_submit" as const, ...out };
            const schema = node.portJsonSchemas[port]!;
            yield* submitPortViaMcp(
              req.execId,
              req.capability,
              port,
              sampleValueForSchema(schema, schema, out.treeSha),
              req.capability,
              // The simulator serves its broker in this process (no box, no socket).
              "handler" in req.broker
                ? req.broker.handler
                : () => Promise.reject(new Error("the simulator has no box broker")),
            ).pipe(Effect.provide(store));
            return { _tag: "submitted" as const, ...out };
          }),
      }).pipe(
        Context.add(ToolRunner, {
          fingerprint: Effect.succeed({ toolchainDigest: "vp-1.10.0", depsDigest: "deps-v1" }),
          check: ({ node, scope, state }) => {
            const ports = [...new Set(Object.values(node.exitCodePortMap))];
            const seg = innerLoop(scope);
            const loop = seg === undefined ? undefined : ir.loops[seg.node]!;
            const round = humanRounds(scope);
            // In a loop's first human round, a check fails its first run once (legacy script).
            const repeat = loop?.repeatOn.find(
              (p) => !isAdvancingPort(p) && backFrom(ir, loop, node.id, p),
            );
            // A node sits in one loop, and in round 0 every earlier run of it is in round 0 too.
            const here = nodeKey(scope, node.id);
            const ranBefore = Object.entries(state.run.nodes).some(
              ([key, v]) => key !== here && v.nodeId === node.id,
            );
            const first = repeat !== undefined && round === 0 && loop!.maxAuto >= 2 && !ranBefore;
            const port = first ? repeat : preferredPort(ports);
            return Effect.succeed(
              port === undefined
                ? { _tag: "failed" as const, failure: "refusal" as const }
                : { _tag: "exited" as const, port },
            );
          },
        }),
        Context.add(GateDesk, {
          look: () =>
            Effect.succeed({
              risk: {
                tier: "tier0",
                reasons: ["simulated: no real diff"],
                changedPaths: [],
                deletedPaths: [],
                protectedHits: [],
              },
              diff: { text: "", isCut: false },
            }),
          present: ({ node, scope, state, gateId, sourceTreeSha }) =>
            Effect.gen(function* () {
              const ports = Object.keys(node.portJsonSchemas);
              let port = preferredPort(ports);
              const seg = innerLoop(scope);
              if (seg !== undefined) {
                const loop = ir.loops[seg.node]!;
                // Visits of this Gate (it sits in one loop), the one just opened included.
                const visit = Object.values(state.run.gates).filter(
                  (g) => g.nodeId === node.id,
                ).length;
                const back = (p: string) =>
                  loop.repeatOn.includes(p) && backFrom(ir, loop, node.id, p);
                if (seg.humanRound < loop.maxHuman && seg.iteration < loop.maxTotal) {
                  if (back("pushback") && back("amend")) {
                    port = visit === 1 ? "pushback" : visit === 2 ? "amend" : port;
                  } else if (back("pushback") && visit === 1) port = "pushback";
                  else if (back("amend") && visit === 1) port = "amend";
                }
              }
              // doctor refuses a Gate without ports (MALFORMED_GRAPH_IR), so there is one.
              const chosen = port!;
              const approve = chosen === "approve";
              yield* postGateAnswer(
                sim.handler,
                sim.ownerToken,
                gateId,
                `${sim.runId}-gate-${gateId}`,
                {
                  runId: sim.runId,
                  port: chosen,
                  selectedKey: approve ? "ship-it" : "revise",
                  ...(approve ? { sourceTreeSha, policyDigest: sim.policyDigest } : {}),
                },
              );
            }),
        }),
        Context.add(Shipper, { ship: () => Effect.succeed({ port: "shipped" as const }) }),
        Context.add(MapSource, { keys: () => Effect.succeed(["src/a.ts"]) }),
        Context.add(BrokerHost, {
          open: (execId, capability) =>
            brokerFor(execId, capability).pipe(
              Effect.map((handler) => ({ handler })),
              Effect.provide(store),
            ),
        }),
        // Audit B7: a header takes ASCII only, so the id goes in as hex, never as it is.
        Context.add(Secrets, {
          capability: (execId) =>
            Effect.succeed(`cap-${Buffer.from(execId, "utf8").toString("hex")}`),
        }),
      );
    }),
  );
