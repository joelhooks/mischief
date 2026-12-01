import { Schema } from "effect";

export class AuthRefused extends Schema.TaggedError<AuthRefused>()(
  "AuthRefused",
  {
    reason: Schema.String,
    code: Schema.optionalKey(Schema.Literal("NotRegistered")),
    unavailable: Schema.optionalKey(Schema.Boolean),
    busy: Schema.optionalKey(Schema.Boolean),
  }
) {}
