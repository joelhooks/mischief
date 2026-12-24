import { Config, Effect, Schema } from "effect";

import {
  callerThinksFrom,
  FLEET_CALLER_THINKS_VAR,
} from "../worker/src/caller-thinks.ts";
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

  const listedScan = yield* Config.Literals(
    ["off", "log"],
    "MISCHIEF_LISTED_SCAN"
  ).pipe(Config.withDefault("off"));

  const defaults = yield* Config.String("MISCHIEF_FLEET_DEFAULTS").pipe(
    Config.withDefault(""),
    Config.map((value) => (value === "" ? DEFAULT_FLEET_GRANTS : value))
  );

  yield* Schema.decodeEffect(FleetDefaults)(defaults, {
    onExcessProperty: "error",
  });

  const reserved = yield* Config.String(
    "MISCHIEF_ADMISSION_RESERVED_NAMES"
  ).pipe(Config.withDefault(DEFAULT_ADMISSION_RESERVED_NAMES));

  const fleetShare = yield* Config.String(FLEET_CALLER_THINKS_VAR).pipe(
    Config.withDefault("")
  );

  const share = yield* Effect.fromResult(
    callerThinksFrom(fleetShare, FLEET_CALLER_THINKS_VAR)
  );

  return {
    MISCHIEF_FLEET_ADMISSION: mode,
    MISCHIEF_FLEET_CALLER_THINKS: String(share),
    MISCHIEF_FLEET_DEFAULTS: defaults,
    MISCHIEF_LISTED_SCAN: listedScan,
    MISCHIEF_ADMISSION_RESERVED_NAMES: reserved,
  };
});
