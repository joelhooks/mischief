import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import type { HttpApiError } from "effect/http-api";

export const ACCEPTED_PROVENANCE = [
  { at: "<ISO-8601 instant>", kind: "chat", session: "<session id>" },
  { id: "<ruling id>", kind: "desk-ruling" },
  { id: "<message id>", kind: "message" },
] as const;

const ProvenanceRefused = Schema.TaggedStruct("ProvenanceRefused", {
  accepted: Schema.Array(Schema.Json),
  next: Schema.String,
  reason: Schema.String,
});

const mentionsProvenance = (refusal: HttpApiError.HttpApiSchemaError) =>
  refusal.kind === "Payload" && refusal.cause.message.includes("provenance");

export const renderRequestRefusal = (
  refusal: HttpApiError.HttpApiSchemaError
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
  Effect.succeed(
    mentionsProvenance(refusal)
      ? HttpServerResponse.jsonUnsafe(
          ProvenanceRefused.make({
            accepted: ACCEPTED_PROVENANCE,
            next: "Call answerRun again with provenance set to one of the accepted shapes: ids of at most 200 characters from letters, digits and . _ : / # @ -, and a real ISO-8601 UTC instant for chat. Leave provenance out if the answer has no source; it is then logged as missing. Nothing changed.",
            reason: `answerRun's provenance was refused: ${refusal.cause.message}`,
          }),
          { status: 400 }
        )
      : HttpServerResponse.empty({ status: 400 })
  );
