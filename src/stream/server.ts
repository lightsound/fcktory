import { createHash, timingSafeEqual } from "node:crypto";
import { Data, Effect, Layer, Option, PubSub, Result, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";
import type { DurableEvent, EventDraft } from "../schema/types.ts";
import {
  append,
  Bells,
  readFeed,
  readRunEvents,
  readSnapshot,
  ReplayRefused,
  type Bell,
} from "../store/events.ts";
import { idempotent } from "../store/idempotency.ts";
import type { ReadSql, WriteSql } from "../store/sql.ts";
import { FactoryApi, ReplayRefusal } from "./api.ts";

/**
 * Subscribe → Read → Wait (or safety fallback timer). The bell subscription is
 * taken before the first read, so an event committed between a read and the
 * wait still rings the bell, and the 5s safety timer catches any missed bell.
 */
const durable = (
  bell: PubSub.Subscription<Bell>,
  cursor: number,
  read: (after: number) => Effect.Effect<ReadonlyArray<DurableEvent>, never, ReadSql>,
  position: (event: DurableEvent) => number,
) =>
  Stream.paginate(cursor, (after) =>
    Effect.gen(function* () {
      let page = yield* read(after);
      while (page.length === 0) {
        yield* Effect.raceFirst(Effect.asVoid(PubSub.take(bell)), Effect.sleep("5 seconds"));
        page = yield* read(after);
      }
      return [page, Option.some(position(page.at(-1)!))] as const;
    }),
  ).pipe(
    Stream.map((event) => ({
      id: String(position(event)),
      event: "message",
      data: JSON.stringify(event),
    })),
  );

/** Durable frames from `cursor`, merged with the Run's ephemeral frames (no `id`) when asked. */
const runFrames = (runId: string, cursor: number, withEphemeral: boolean) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const bells = yield* Bells;
      const frames = durable(
        yield* PubSub.subscribe(bells.durable),
        cursor,
        (after) => orDie(readRunEvents(runId, after)),
        (event) => event.seq,
      );
      if (!withEphemeral) return frames;
      const ephemeral = Stream.fromSubscription(yield* PubSub.subscribe(bells.ephemeral)).pipe(
        Stream.filter((event) => event.runId === runId),
        Stream.map((event) => ({ event: "ephemeral", data: JSON.stringify(event) })),
      );
      return Stream.merge(frames, ephemeral);
    }),
  );

/** Durable frames of every Run from `cursor`, with `id: <gseq>`. */
const feedFrames = (cursor: number) =>
  Stream.unwrap(
    Effect.map(
      Bells.use(({ durable: bells }) => PubSub.subscribe(bells)),
      (bell) =>
        durable(
          bell,
          cursor,
          (after) => orDie(readFeed(after)),
          (event) => event.gseq,
        ),
    ),
  );

const orDie = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.orDie(effect);

class StaleCard extends Data.TaggedError("StaleCard")<{}> {}
class UnknownGate extends Data.TaggedError("UnknownGate")<{}> {}

type Refusal = HttpApiError.NotFound | HttpApiError.Conflict | ReplayRefusal;

const refuse = (error: Refusal) => () =>
  Effect.succeed(Result.fail(error) as Result.Result<never, Refusal>);

/**
 * Runs a state-mutating effect behind an `Idempotency-Key`. Refusals become
 * HTTP errors; anything else (a broken database) is a defect, answered with 500.
 */
const runCommand = (
  key: string,
  request: unknown,
  effect: Effect.Effect<
    { readonly runId: string; readonly seq: number },
    Effect.Error<ReturnType<typeof append>> | UnknownGate | StaleCard,
    WriteSql | ReadSql | Bells
  >,
) =>
  idempotent(key, request, effect).pipe(
    Effect.map((accepted) => Result.succeed(accepted) as Result.Result<typeof accepted, Refusal>),
    Effect.catchTags({
      UnknownRun: refuse(new HttpApiError.NotFound()),
      StaleCard: refuse(new HttpApiError.Conflict()),
      UnknownGate: refuse(new HttpApiError.NotFound()),
      ReplayRefused: ({ message }) => refuse(new ReplayRefusal({ reason: message }))(),
      StaleScope: refuse(new HttpApiError.Conflict()),
      InvalidRunTransition: refuse(new HttpApiError.Conflict()),
      IdempotencyConflict: refuse(new HttpApiError.Conflict()),
    }),
    Effect.orDie,
    Effect.flatMap((result) => Effect.fromResult(result)),
  );

const appendCommand = (
  key: string,
  request: unknown,
  runId: string,
  drafts: ReadonlyArray<EventDraft>,
) =>
  runCommand(
    key,
    request,
    Effect.map(append(runId, drafts), (events) => ({ runId, seq: events.at(-1)!.seq })),
    // Only an answer is refused a replay: a cancel never is.
  ).pipe(Effect.catchTag("ReplayRefused", Effect.die));

const RunsHandlers = HttpApiBuilder.group(
  FactoryApi,
  "runs",
  Effect.fnUntraced(function* (handlers) {
    const context = yield* Effect.context<ReadSql | Bells>();
    const live = <A, E>(stream: Stream.Stream<A, E, ReadSql | Bells>) =>
      Effect.succeed(Stream.provideContext(stream, context));
    return handlers.handleAll({
      snapshot: ({ params }) =>
        Effect.flatMap(orDie(readSnapshot(params.id)), (snapshot) =>
          Option.match(snapshot, {
            onNone: () => Effect.fail(new HttpApiError.NotFound()),
            onSome: Effect.succeed,
          }),
        ),
      events: ({ params, query, headers }) =>
        live(
          runFrames(
            params.id,
            headers["last-event-id"] ?? query.after ?? 0,
            query.ephemeral === "1",
          ),
        ),
      feed: ({ query, headers }) =>
        live(feedFrames(headers["last-event-id"] ?? query.afterGseq ?? 0)),
      cancel: ({ params, headers }) =>
        appendCommand(headers["idempotency-key"], { cancel: params }, params.id, [
          { type: "run.cancelled", scope: [], data: {} },
        ]),
      // §3-7, audit B2: an approve says under which policy it approves which tree or which
      // artifact (blueprint invariant 7, W0c audit R2-B2); without that it would leave an
      // approve with no approval. A ship still needs its own tree approved (shipReady).
      answer: ({ params, headers, payload }) =>
        payload.port === "approve" &&
        (payload.policyDigest === undefined ||
          (payload.sourceTreeSha === undefined && payload.artifactDigest === undefined))
          ? Effect.fail(new HttpApiError.BadRequest())
          : runCommand(
              headers["idempotency-key"],
              { answer: params, payload },
              Effect.gen(function* () {
                const snapshot = yield* readSnapshot(payload.runId);
                const run = Option.getOrUndefined(snapshot)?.state;
                if (run?.replay !== undefined)
                  return yield* new ReplayRefused({ runId: payload.runId });
                const gate = run?.gates[params.gateId];
                if (
                  gate?.sourceTreeSha !== undefined &&
                  payload.sourceTreeSha !== undefined &&
                  payload.sourceTreeSha !== gate.sourceTreeSha
                )
                  return yield* new StaleCard();
                const attestation =
                  payload.policyDigest === undefined
                    ? undefined
                    : {
                        kind: "human_approval" as const,
                        gateId: params.gateId,
                        port: payload.port,
                        selectedKey: payload.selectedKey,
                        sourceTreeSha: payload.sourceTreeSha,
                        artifactDigest: payload.artifactDigest,
                        policyDigest: payload.policyDigest,
                      };
                return yield* gate === undefined
                  ? Effect.fail(new UnknownGate())
                  : Effect.map(
                      append(payload.runId, [
                        {
                          type: "gate.resolved",
                          scope: gate.scope,
                          ...(gate.nodeId === null ? {} : { nodeId: gate.nodeId }),
                          data: {
                            gateId: params.gateId,
                            port: payload.port,
                            selectedKey: payload.selectedKey,
                            comment: payload.comment,
                            attestation,
                          },
                        },
                      ]),
                      (events) => ({ runId: payload.runId, seq: events.at(-1)!.seq }),
                    );
              }),
            ),
    });
  }),
);

/**
 * Compares in constant time (audit H2, M2 final): both sides hashed first, so neither the
 * content nor the length of the expected value shows in how long a refusal takes.
 */
const sameSecret = (given: string | undefined, expected: string) =>
  given !== undefined &&
  timingSafeEqual(
    createHash("sha256").update(given).digest(),
    createHash("sha256").update(expected).digest(),
  );

/** Single-owner authentication required by every HTTP API entry point. */
const authorize = (ownerToken: string) =>
  HttpRouter.middleware((effect) =>
    HttpServerRequest.HttpServerRequest.use((request) =>
      sameSecret(request.headers.authorization, `Bearer ${ownerToken}`)
        ? effect
        : Effect.succeed(HttpServerResponse.empty({ status: 401 })),
    ),
  ).layer;

/** The authenticated `FactoryApi` routes; provide the store (`sql.layer`) and `bellsLayer`. */
/**
 * The router settings every FactoryApi server uses: a run id is up to 128 characters (D15),
 * and the router's default allows only 100 in a path parameter (W0c audit R2-N1).
 */
export const FACTORY_ROUTER_CONFIG = { maxParamLength: 128 };

export const factoryApiLayer = (ownerToken: string) =>
  HttpApiBuilder.layer(FactoryApi).pipe(
    Layer.provide(RunsHandlers),
    Layer.provide(authorize(ownerToken)),
  );
