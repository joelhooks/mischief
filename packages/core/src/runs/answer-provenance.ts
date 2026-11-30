import { Schema } from "effect";

const ProvenanceId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:/#@-]*$/u),
  Schema.isMaxLength(200)
);

const IsoInstant = Schema.String.check(
  Schema.isPattern(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u
  ),
  Schema.makeFilter(
    (value) =>
      !Number.isNaN(Date.parse(value)) || "is not a real ISO-8601 instant"
  )
);

export const AnswerProvenanceSchema = Schema.Union([
  Schema.Struct({
    at: IsoInstant,
    kind: Schema.Literal("chat"),
    session: ProvenanceId,
  }),
  Schema.Struct({ id: ProvenanceId, kind: Schema.Literal("desk-ruling") }),
  Schema.Struct({ id: ProvenanceId, kind: Schema.Literal("message") }),
]);

export type AnswerProvenance = typeof AnswerProvenanceSchema.Type;

export const AnswerAuditSchema = Schema.Struct({
  provenance: Schema.Union([AnswerProvenanceSchema, Schema.Literal("missing")]),
});
