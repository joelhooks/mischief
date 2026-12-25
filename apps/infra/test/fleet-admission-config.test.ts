import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Result } from "effect";
import { TestClock } from "effect/testing";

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

    expect(
      (yield* vars({
        MISCHIEF_LISTED_SCAN: "log",
        MISCHIEF_LISTED_SCAN_UNTIL: "1970-01-02T00:00:00Z",
      })).MISCHIEF_LISTED_SCAN
    ).toBe("log");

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

it.effect("the listed-caller scan needs an end time within 21 days", () =>
  Effect.gen(function* scanEndTime() {
    yield* TestClock.setTime(Date.parse("2026-12-24T12:00:00Z"));

    const withUntil = (until: string, mode = "log") =>
      vars({ MISCHIEF_LISTED_SCAN: mode, MISCHIEF_LISTED_SCAN_UNTIL: until });

    for (const until of [
      "2027-01-14T12:00:00Z",
      "2027-01-09T04:00:00.500Z",
      "2026-12-24T12:00:00Z",
      "2020-01-01T00:00:00Z",
    ]) {
      expect(yield* withUntil(until)).toMatchObject({
        MISCHIEF_LISTED_SCAN: "log",
        MISCHIEF_LISTED_SCAN_UNTIL: until,
      });
    }

    for (const until of [
      "",
      "soon",
      "2027-01-09",
      "2027-01-09T04:00:00",
      "2027-01-09T04:00:00+02:00",
      "2027-02-30T04:00:00Z",
      "2027-01-14T12:00:00.001Z",
    ]) {
      const { message } = yield* Effect.flip(withUntil(until));

      expect(message).toContain(`MISCHIEF_LISTED_SCAN_UNTIL="${until}"`);
      expect(message).toContain("no later than 2027-01-14T12:00:00.000Z");
      expect(yield* withUntil(until, "off")).not.toHaveProperty(
        "MISCHIEF_LISTED_SCAN_UNTIL"
      );
    }

    const missing = yield* Effect.flip(vars({ MISCHIEF_LISTED_SCAN: "log" }));

    expect(missing.message).toContain('MISCHIEF_LISTED_SCAN_UNTIL=""');
  })
);
