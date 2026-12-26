import { Clock, Config, Effect, Option, Schema } from "effect";

import {
  callerThinksFrom,
  FLEET_CALLER_THINKS_VAR,
} from "../worker/src/caller-thinks.ts";
import {
  DEFAULT_ADMISSION_RESERVED_NAMES,
  DEFAULT_FLEET_GRANTS,
  FleetDefaults,
} from "../worker/src/fleet-defaults.ts";
import {
  ListedScanEndRefused,
  scanEnd,
} from "../worker/src/listed-scan-window.ts";

const listedScanVars = Effect.gen(function* listedScanVars() {
  const mode = yield* Config.Literals(
    ["off", "log"],
    "MISCHIEF_LISTED_SCAN"
  ).pipe(Config.withDefault("off"));

  if (mode === "off") {
    return { MISCHIEF_LISTED_SCAN: mode };
  }

  const until = yield* Config.String("MISCHIEF_LISTED_SCAN_UNTIL").pipe(
    Config.withDefault("")
  );

  const now = yield* Clock.currentTimeMillis;

  return Option.isSome(scanEnd(until, now))
    ? { MISCHIEF_LISTED_SCAN: mode, MISCHIEF_LISTED_SCAN_UNTIL: until }
    : yield* new ListedScanEndRefused({ given: until, now });
});

export const fleetAdmissionVars = Effect.gen(function* fleetAdmissionVars() {
  const mode = yield* Config.Literals(
    ["off", "on"],
    "MISCHIEF_FLEET_ADMISSION"
  ).pipe(Config.withDefault("off"));

  const listedScan = yield* listedScanVars;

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
    ...listedScan,
    MISCHIEF_ADMISSION_RESERVED_NAMES: reserved,
  };
});
