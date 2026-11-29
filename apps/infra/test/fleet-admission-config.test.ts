import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Result } from "effect";

import { fleetAdmissionVars } from "../fleet-admission-config.ts";

const vars = (config: Record<string, string>) =>
  fleetAdmissionVars.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(config)))
  );

it.effect(
  "fleet admission is opt-in and rejects configuration that grants peon boxes",
  () =>
    Effect.gen(function* flags() {
      const defaults = yield* vars({ MISCHIEF_FLEET_DEFAULTS: "" });

      expect(defaults.MISCHIEF_FLEET_ADMISSION).toBe("off");
      expect(defaults.MISCHIEF_FLEET_DEFAULTS).toContain(
        '"desks":["armWatch"]'
      );

      const custom = '{"everyone":["openApi"],"desks":[]}';

      expect(
        yield* vars({
          MISCHIEF_FLEET_ADMISSION: "on",
          MISCHIEF_FLEET_DEFAULTS: custom,
          MISCHIEF_ADMISSION_RESERVED_NAMES: "fixture/operator",
        })
      ).toEqual({
        MISCHIEF_ADMISSION_RESERVED_NAMES: "fixture/operator",
        MISCHIEF_FLEET_ADMISSION: "on",
        MISCHIEF_FLEET_DEFAULTS: custom,
      });

      const unsafe = yield* vars({
        MISCHIEF_FLEET_ADMISSION: "on",
        MISCHIEF_FLEET_DEFAULTS: '{"everyone":["spawnPeon"],"desks":[]}',
      }).pipe(Effect.result);

      expect(Result.isFailure(unsafe)).toBe(true);
    })
);
