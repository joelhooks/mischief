import { NodeServices } from "@effect/platform-node";
import { it, expect } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import { fixtureBundle } from "./fixture-bundle.js";
import { getJson, prepare, start, kill } from "./workerd.js";

it.effect(
  "workerd refuses both role swaps and preserves the permit alarm during digest collection",
  () =>
    Effect.gen(function* roles() {
      const bundle = yield* fixtureBundle("digest-roles.ts");
      const world = yield* prepare(30_000, [], undefined, { bundle });
      yield* Effect.acquireRelease(start(world), (child) => kill(child));
      expect((yield* getJson(world, "/bad-collect")).body).toContain(
        "Wrong caller object role"
      );
      expect((yield* getJson(world, "/bad-acquire")).body).toContain(
        "Wrong caller object role"
      );

      const alarms = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          before: Schema.Number,
          after: Schema.Number,
          wake: Schema.Number,
        })
      )((yield* getJson(world, "/both")).body);

      expect(alarms.before).toBe(alarms.after);
      expect(alarms.wake).not.toBe(alarms.after);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))
    ),
  20_000
);
