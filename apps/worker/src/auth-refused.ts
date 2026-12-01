import { Schema } from "effect";

export const FleetRefusalCodeSchema = Schema.Literals([
  "NotRegistered",
  "FleetDirectoryUnconfirmed",
  "FleetKeyRefreshCoolingDown",
]);

export type FleetRefusalCode = typeof FleetRefusalCodeSchema.Type;

export const RetryAfterSeconds = Schema.Int.check(Schema.isGreaterThan(0));

export class AuthRefused extends Schema.TaggedError<AuthRefused>()(
  "AuthRefused",
  {
    reason: Schema.String,
    code: Schema.optionalKey(FleetRefusalCodeSchema),
    unavailable: Schema.optionalKey(Schema.Boolean),
    retryAfter: Schema.optional(RetryAfterSeconds),
  }
) {}
