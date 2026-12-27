import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { policyDigestOf } from "../../src/engine/plan.ts";
import { AiExecutor } from "../../src/engine/services.ts";
import type { GraphIR, RepoPolicy } from "../../src/ir/types.ts";
import { scriptLayer } from "../../src/sim/script.ts";
import { FACTORY_ROUTER_CONFIG, factoryApiLayer } from "../../src/stream/server.ts";
import type { Store } from "./harness.ts";

/**
 * The simulator's script parts for a drive of the test's own, as production drives (every
 * move decide lists), not one part at a time. The nodes in `lingers` never end by
 * themselves; `launched` hears of each AI that really started.
 */
export const scriptedParts = (
  runId: string,
  ir: GraphIR,
  policy: RepoPolicy,
  options: {
    readonly lingers?: ReadonlyArray<string>;
    readonly launched?: (nodeId: string, execId: string) => void;
  } = {},
) =>
  Effect.gen(function* () {
    const policyDigest = yield* policyDigestOf(policy);
    const context = yield* Effect.context<Store>();
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          factoryApiLayer("owner").pipe(
            Layer.provideMerge(Layer.succeedContext(context)),
            Layer.provide(HttpServer.layerServices),
          ) as never,
          { disableLogger: true, routerConfig: FACTORY_ROUTER_CONFIG },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const script = scriptLayer({ ir, runId, policyDigest, ownerToken: "owner", handler });
    const ai = Layer.effect(
      AiExecutor,
      Effect.map(AiExecutor, ({ run, seal }) => ({
        seal,
        run: (req: Parameters<typeof run>[0]) =>
          Effect.suspend(() => {
            options.launched?.(req.node.id, req.execId);
            return options.lingers?.includes(req.node.id) === true ? Effect.never : run(req);
          }),
      })),
    );
    return Layer.merge(script, ai.pipe(Layer.provide(script)));
  });
