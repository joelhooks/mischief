import { DateTime, Option, Schema } from "effect";

const ProvenanceId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:/#@-]*$/u),
  Schema.isMaxLength(200)
);

export const IsoInstant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u),
  Schema.makeFilter(
    (value) =>
      Option.exists(
        DateTime.make(value),
        (instant) =>
          DateTime.formatIso(instant).slice(0, 19) === value.slice(0, 19)
      ) ||
      "is not a real calendar instant in ISO-8601 UTC, such as 2026-02-28T09:30:00Z"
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
