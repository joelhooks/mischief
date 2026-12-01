// @effect-diagnostics asyncFunction:off -- The probe boundary shares a Promise across RPCs.
import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import { fleetDirectoryMode } from "../src/fleet-directory-mode.js";

it.effect.prop(
  "one shared probe memoizes both admission and refusal and checks again after a minute",
  {
    concurrent: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 25 }))
    ),
  },
  ({ concurrent }) =>
    Effect.gen(function* directoryTransition() {
      const first = Promise.withResolvers<boolean>();
      let now = 0;
      let probes = 0;

      const projected = fleetDirectoryMode(
        async () => {
          probes += 1;

          if (probes === 1) {
            return await first.promise;
          }

          return probes === 3;
        },
        () => now
      );

      const read = () => Effect.promise(projected);
      const wave = Array.from({ length: concurrent }, projected);
      expect(probes).toBe(1);
      now = 100;
      first.resolve(true);
      expect(
        (yield* Effect.promise(async () => await Promise.all(wave))).every(
          Boolean
        )
      ).toBe(true);
      now = 60_099;
      expect(yield* read()).toBe(true);
      expect(probes).toBe(1);
      now = 60_100;
      expect(yield* read()).toBe(false);
      now = 120_099;
      expect(yield* read()).toBe(false);
      expect(probes).toBe(2);
      now = 120_100;
      expect(yield* read()).toBe(true);
      expect(probes).toBe(3);
    })
);
