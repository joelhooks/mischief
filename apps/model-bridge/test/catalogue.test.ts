import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Ref, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { TestClock } from "effect/testing";

import { catalogueFailure, monitorCatalogue } from "../src/catalogue.js";
import { OpusModel } from "../src/protocol.js";

const both = OpusModel.literals;

const legacy = "claude-opus-5-5";

const current = "claude-opus-5-6";

it.effect(
  "a slow first catalogue exposes an unknown state before it finishes, then admits both versions",
  () =>
    Effect.gen(function* slow() {
      const first = yield* Deferred.make<typeof both>();

      const fiber = yield* Effect.forkChild(
        monitorCatalogue(Deferred.await(first))
      );

      yield* TestClock.adjust("2 seconds");
      const { admit } = yield* Fiber.join(fiber);
      expect(yield* Effect.flip(admit(current))).toMatchObject({
        status: 503,
        retryAfter: 120,
      });
      yield* Deferred.succeed(first, both);
      yield* TestClock.adjust(1);
      yield* admit(current);
      yield* admit(legacy);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a successful catalogue independently replaces each version's admission decision",
  {
    rows: Arbitrary.schema(
      Schema.Array(OpusModel).check(Schema.isMaxLength(4))
    ),
  },
  ({ rows }) =>
    Effect.gen(function* changes() {
      const probe = yield* Ref.make<readonly (typeof OpusModel.Type)[]>(rows);
      const { admit } = yield* monitorCatalogue(Ref.get(probe));

      for (const listed of [rows, [], [legacy], [current], both] as const) {
        yield* Ref.set(probe, listed);
        yield* TestClock.adjust("2 minutes");

        for (const id of both) {
          if (new Set<string>(listed).has(id)) {
            yield* admit(id);
          } else {
            const issue = yield* Effect.flip(admit(id));
            expect(issue.status).toBe(400);
            expect(issue.message).toContain(id);
          }
        }
      }
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 8 } }
);

it.effect(
  "a failed start parks both versions, recovers, tolerates one missed poll then parks until the next successful check",
  () =>
    Effect.gen(function* missed() {
      const down = yield* Ref.make(true);

      const { admit } = yield* monitorCatalogue(
        Ref.get(down).pipe(
          Effect.flatMap((failed) =>
            failed
              ? Effect.fail(catalogueFailure("Pi exited"))
              : Effect.succeed(both)
          )
        )
      );

      for (const id of both) {
        expect(yield* Effect.flip(admit(id))).toMatchObject({
          status: 503,
          retryAfter: 120,
        });
      }

      yield* Ref.set(down, false);
      yield* TestClock.adjust("2 minutes");
      yield* admit(current);
      yield* Ref.set(down, true);
      yield* TestClock.adjust("2 minutes");
      yield* admit(current);
      yield* TestClock.adjust("2 minutes");
      expect((yield* Effect.flip(admit(current))).status).toBe(503);
      yield* Ref.set(down, false);
      yield* TestClock.adjust("2 minutes");
      yield* admit(current);
      yield* admit(legacy);
    }).pipe(Effect.scoped)
);

it.effect(
  "removing a version blocks new work but leaves the answer already in flight alone",
  () =>
    Effect.gen(function* active() {
      const listed = yield* Ref.make<readonly (typeof OpusModel.Type)[]>(both);
      const { admit } = yield* monitorCatalogue(Ref.get(listed));
      const started = yield* Deferred.make<boolean>();
      const finish = yield* Deferred.make<string>();

      const call = admit(current).pipe(
        Effect.andThen(Deferred.succeed(started, true)),
        Effect.andThen(Deferred.await(finish))
      );

      const running = yield* Effect.forkChild(call);
      yield* Deferred.await(started);
      yield* Ref.set(listed, [legacy]);
      yield* TestClock.adjust("2 minutes");
      expect((yield* Effect.flip(admit(current))).status).toBe(400);
      yield* Deferred.succeed(finish, "verdict");
      expect(yield* Fiber.join(running)).toBe("verdict");
    }).pipe(Effect.scoped)
);
