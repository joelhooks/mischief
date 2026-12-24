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
      expect(defaults.MISCHIEF_FLEET_CALLER_THINKS).toBe("8");
      expect(JSON.parse(defaults.MISCHIEF_FLEET_DEFAULTS)).toEqual({
        everyone: ["submitPlan", "inspectRun", "abortRun", "readRun"],
        desks: [],
      });

      const custom = '{"everyone":["readRun"],"desks":[]}';

      expect(
        yield* vars({
          MISCHIEF_FLEET_ADMISSION: "on",
          MISCHIEF_FLEET_DEFAULTS: custom,
          MISCHIEF_FLEET_CALLER_THINKS: "11",
          MISCHIEF_ADMISSION_RESERVED_NAMES: "fixture/operator",
        })
      ).toEqual({
        MISCHIEF_ADMISSION_RESERVED_NAMES: "fixture/operator",
        MISCHIEF_FLEET_ADMISSION: "on",
        MISCHIEF_FLEET_CALLER_THINKS: "11",
        MISCHIEF_FLEET_DEFAULTS: custom,
        MISCHIEF_LISTED_SCAN: "off",
      });

      const invalidShare = yield* vars({
        MISCHIEF_FLEET_CALLER_THINKS: "0",
      }).pipe(Effect.result);

      expect(Result.isFailure(invalidShare)).toBe(true);

      for (const capability of [
        "spawnPeon",
        "notRegistered",
        "armWatch",
        "inspectDeskWake",
        "createSchedule",
      ]) {
        const unsafe = yield* vars({
          MISCHIEF_FLEET_ADMISSION: "on",
          MISCHIEF_FLEET_DEFAULTS: JSON.stringify({
            everyone: [],
            desks: [capability],
          }),
        }).pipe(Effect.result);

        expect(Result.isFailure(unsafe)).toBe(true);
      }
    })
);

it.effect("the listed-caller scan takes only off, the default, or log", () =>
  Effect.gen(function* listedScan() {
    expect((yield* vars({})).MISCHIEF_LISTED_SCAN).toBe("off");
    expect(
      (yield* vars({ MISCHIEF_LISTED_SCAN: "" })).MISCHIEF_LISTED_SCAN
    ).toBe("off");

    for (const mode of ["off", "log"]) {
      expect(
        (yield* vars({ MISCHIEF_LISTED_SCAN: mode })).MISCHIEF_LISTED_SCAN
      ).toBe(mode);
    }

    for (const mode of ["refuse", "on", "LOG"]) {
      expect(
        Result.isFailure(
          yield* vars({ MISCHIEF_LISTED_SCAN: mode }).pipe(Effect.result)
        ),
        mode
      ).toBe(true);
    }
  })
);
