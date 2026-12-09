// @effect-diagnostics asyncFunction:off -- The probe boundary shares a Promise across RPCs.
import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import { fleetDirectoryMode } from "../src/fleet-directory-mode.js";
import type { FleetDirectoryObservation } from "../src/fleet-directory-mode.js";

it.effect.prop(
  "one shared probe memoizes both admission and refusal and checks again after a minute",
  {
    concurrent: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 25 }))
    ),
  },
  ({ concurrent }) =>
    Effect.gen(function* directoryTransition() {
      const first = Promise.withResolvers<FleetDirectoryObservation>();
      let now = 0;
      let probes = 0;

      const projected = fleetDirectoryMode(
        async () => {
          probes += 1;

          if (probes === 1) {
            return await first.promise;
          }

          return probes === 3 ? "projected" : "unconfirmed";
        },
        () => now
      );

      const read = () => Effect.promise(projected.read);
      const wave = Array.from({ length: concurrent }, projected.read);
      expect(probes).toBe(1);
      now = 100;
      first.resolve("projected");
      expect(
        (yield* Effect.promise(async () => await Promise.all(wave))).every(
          (result) => result.projected
        )
      ).toBe(true);
      now = 60_099;
      expect(yield* read()).toEqual({ projected: true, retryAfter: 1 });
      expect(probes).toBe(1);
      now = 60_100;
      expect(yield* read()).toEqual({ projected: false, retryAfter: 60 });
      now = 120_099;
      expect(yield* read()).toEqual({ projected: false, retryAfter: 1 });
      expect(probes).toBe(2);
      now = 120_100;
      expect((yield* read()).projected).toBe(true);
      expect(probes).toBe(3);
    })
);

it.effect(
  "transport failure suppresses unlisted admission for ten seconds, not a minute",
  () =>
    Effect.gen(function* retryProbe() {
      let now = 0;
      let calls = 0;

      const mode = fleetDirectoryMode(
        async (): Promise<FleetDirectoryObservation> => {
          calls += 1;

          return await Promise.resolve(calls === 1 ? "retryable" : "projected");
        },
        () => now
      );

      const read = () => Effect.promise(mode.read);
      expect(yield* read()).toEqual({ projected: false, retryAfter: 10 });
      now = 9999;
      expect(yield* read()).toEqual({ projected: false, retryAfter: 1 });
      expect(calls).toBe(1);
      now = 10_000;
      expect((yield* read()).projected).toBe(true);
      expect(calls).toBe(2);
    })
);
