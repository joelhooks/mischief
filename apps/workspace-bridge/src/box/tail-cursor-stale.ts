import { Schema } from "effect";

export class BoxTailCursorStale extends Schema.TaggedError<BoxTailCursorStale>()(
  "BoxTailCursorStale",
  { message: Schema.String, status: Schema.Literal(409) }
) {}
