import { Schema } from "effect";

export class BoxTailCursorStale extends Schema.TaggedError<BoxTailCursorStale>()(
  "BoxTailCursorStale",
  {
    code: Schema.Literal("BoxTailCursorStale"),
    httpStatus: Schema.Literal(409),
    reason: Schema.String,
  }
) {}
