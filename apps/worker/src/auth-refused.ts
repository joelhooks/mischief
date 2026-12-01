import { Schema } from "effect";

export const FleetRefusalCodeSchema = Schema.Literals([
  "NotRegistered",
  "FleetDirectoryUnconfirmed",
  "FleetKeyRefreshCoolingDown",
]);

export type FleetRefusalCode = typeof FleetRefusalCodeSchema.Type;

export class AuthRefused extends Schema.TaggedError<AuthRefused>()(
  "AuthRefused",
  {
    reason: Schema.String,
    code: Schema.optionalKey(FleetRefusalCodeSchema),
    unavailable: Schema.optionalKey(Schema.Boolean),
    busy: Schema.optionalKey(Schema.Boolean),
  }
) {}
