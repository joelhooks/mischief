import { Schema } from "effect";

export const AnswerProvenanceSchema = Schema.Union([
  Schema.Struct({
    at: Schema.NonEmptyString.annotate({ description: "Chat turn timestamp" }),
    kind: Schema.Literal("chat"),
    session: Schema.NonEmptyString,
  }),
  Schema.Struct({
    id: Schema.NonEmptyString,
    kind: Schema.Literal("desk-ruling"),
  }),
  Schema.Struct({ id: Schema.NonEmptyString, kind: Schema.Literal("message") }),
]);

export type AnswerProvenance = typeof AnswerProvenanceSchema.Type;
