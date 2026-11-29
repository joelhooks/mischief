import { Config, Effect, Schema } from "effect";

import {
  DEFAULT_ADMISSION_RESERVED_NAMES,
  DEFAULT_FLEET_GRANTS,
  FleetDefaults,
} from "../worker/src/fleet-defaults.ts";

export const fleetAdmissionVars = Effect.gen(function* fleetAdmissionVars() {
  const mode = yield* Config.Literals(
    ["off", "on"],
    "MISCHIEF_FLEET_ADMISSION"
  ).pipe(Config.withDefault("off"));

  const defaults = yield* Config.String("MISCHIEF_FLEET_DEFAULTS").pipe(
    Config.withDefault(""),
    Config.map((value) => (value === "" ? DEFAULT_FLEET_GRANTS : value))
  );

  if (mode === "on") {
    yield* Schema.decodeEffect(FleetDefaults)(defaults, {
      onExcessProperty: "error",
    });
  }

  const reserved = yield* Config.String(
    "MISCHIEF_ADMISSION_RESERVED_NAMES"
  ).pipe(Config.withDefault(DEFAULT_ADMISSION_RESERVED_NAMES));

  return {
    MISCHIEF_FLEET_ADMISSION: mode,
    MISCHIEF_FLEET_DEFAULTS: defaults,
    MISCHIEF_ADMISSION_RESERVED_NAMES: reserved,
  };
});
