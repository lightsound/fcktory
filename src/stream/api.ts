import { Schema } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiError,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";

/** A durable event carries `id: <seq>` (or `<gseq>`); an ephemeral one carries no `id`. */
const SseEvent = Schema.Struct({
  id: Schema.optional(Schema.String),
  event: Schema.String,
  data: Schema.String,
});

/** Standard W3C SSE with a `: keepalive` comment every 15 seconds. */
export const EventStream = HttpApiSchema.StreamSse({ events: SseEvent, keepAlive: "15 seconds" });

/** A `seq` / `gseq` cursor: a non-negative integer, so `?after=abc` is a 400, not an endless wait. */
const Cursor = Schema.optional(
  Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
);

const Accepted = Schema.Struct({ runId: Schema.String, seq: Schema.Number });

const IdempotencyKey = { "idempotency-key": Schema.String };

/** An answer to a replay's Gate, which takes none: 409 with the reason (m4-council-replay.md §4). */
export class ReplayRefusal extends Schema.Error<ReplayRefusal>("fcktory/ReplayRefusal")(
  { _tag: Schema.tag("ReplayRefused"), reason: Schema.String },
  { httpApiStatus: 409 },
) {}

class RunsGroup extends HttpApiGroup.make("runs").add(
  HttpApiEndpoint.get("snapshot", "/runs/:id/snapshot", {
    params: { id: Schema.String },
    success: Schema.Struct({ asOfSeq: Schema.Number, state: Schema.Unknown }),
    error: HttpApiError.NotFound,
  }),
  HttpApiEndpoint.get("events", "/runs/:id/events", {
    params: { id: Schema.String },
    query: { after: Cursor, ephemeral: Schema.optional(Schema.Literals(["0", "1"])) },
    headers: { "last-event-id": Cursor },
    success: EventStream,
  }),
  HttpApiEndpoint.get("feed", "/events", {
    query: { afterGseq: Cursor },
    headers: { "last-event-id": Cursor },
    success: EventStream,
  }),
  HttpApiEndpoint.post("cancel", "/runs/:id/cancel", {
    params: { id: Schema.String },
    headers: IdempotencyKey,
    success: Accepted,
    error: [HttpApiError.NotFound, HttpApiError.Conflict],
  }),
  HttpApiEndpoint.post("answer", "/gates/:gateId/answer", {
    params: { gateId: Schema.String },
    headers: IdempotencyKey,
    payload: Schema.Struct({
      runId: Schema.String,
      port: Schema.String,
      comment: Schema.optional(
        Schema.String.check(
          Schema.makeFilter(
            (comment) => new TextEncoder().encode(comment).byteLength <= 64 * 1024,
            { expected: "Gate feedback of at most 64 KiB in UTF-8" },
          ),
        ),
      ),
      selectedKey: Schema.optional(Schema.String),
      sourceTreeSha: Schema.optional(Schema.String),
      artifactDigest: Schema.optional(Schema.String),
      policyDigest: Schema.optional(Schema.String),
    }),
    success: Accepted,
    error: [HttpApiError.BadRequest, HttpApiError.NotFound, HttpApiError.Conflict, ReplayRefusal],
  }),
) {}

/** The one HTTP contract: server, OpenAPI document and typed client all derive from it. */
export class FactoryApi extends HttpApi.make("fcktory").add(RunsGroup) {}
