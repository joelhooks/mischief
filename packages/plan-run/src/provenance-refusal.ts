import { AnswerProvenanceSchema } from "@mischief/core";
import { Effect, Predicate, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import type { HttpApiError } from "effect/http-api";

type Issue = Schema.SchemaError["issue"];

const PROVENANCE_KEY = "provenance";

export const ACCEPTED_PROVENANCE = AnswerProvenanceSchema.members.map(
  (member) => ({
    fields: Object.keys(member.fields),
    kind: member.fields.kind.literal,
  })
);

const ProvenanceRefused = Schema.TaggedStruct("ProvenanceRefused", {
  accepted: Schema.Array(
    Schema.Struct({
      fields: Schema.Array(Schema.String),
      kind: Schema.String,
    })
  ),
  next: Schema.String,
  reason: Schema.String,
});

const children = (issue: Issue): readonly Issue[] => {
  if ("issues" in issue) {
    return issue.issues;
  }

  return "issue" in issue ? [issue.issue] : [];
};

const underProvenance = (issue: Issue): boolean =>
  (Predicate.isTagged(issue, "Pointer") && issue.path[0] === PROVENANCE_KEY) ||
  children(issue).some(underProvenance);

const isProvenanceRefusal = (refusal: HttpApiError.HttpApiSchemaError) =>
  refusal.kind === "Payload" && underProvenance(refusal.cause.issue);

export const renderRequestRefusal = (
  refusal: HttpApiError.HttpApiSchemaError
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
  Effect.succeed(
    isProvenanceRefusal(refusal)
      ? HttpServerResponse.jsonUnsafe(
          ProvenanceRefused.make({
            accepted: ACCEPTED_PROVENANCE,
            next: "Call answerRun again with provenance set to one of the accepted shapes: ids of at most 200 characters from letters, digits and . _ : / # @ -, and a real ISO-8601 UTC instant for chat. Leave provenance out if the answer has no source; it is then logged as missing. Nothing changed.",
            reason:
              "answerRun's provenance did not match any accepted shape. The value you sent is not repeated here.",
          }),
          { status: 400 }
        )
      : HttpServerResponse.empty({ status: 400 })
  );
