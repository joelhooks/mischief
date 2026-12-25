import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Logger, Ref, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { TestClock } from "effect/testing";

import { catalogueFailure, monitorCatalogue } from "../src/catalogue.js";
import { OpusModel } from "../src/protocol.js";

const both = OpusModel.literals;

const listing = (rows: readonly string[]) =>
  rows.map((id) => `claude-bridge ${id} 1M 128K yes`).join("\n");

const legacy = "claude-opus-5-5";

const current = "claude-opus-5-6";

it.effect(
  "a smaller 5.6 context blocks only that version and logs each transition once across repeated checks",
  () => {
    const logs: string[] = [];

    const logger = Logger.make(({ message }) => {
      logs.push(JSON.stringify(message));
    });

    return Effect.gen(function* shrink() {
      const healthy = listing(both);
      const rows = yield* Ref.make(healthy);
      const { admit } = yield* monitorCatalogue(Ref.get(rows));
      yield* admit(legacy);
      yield* admit(current);
      yield* Ref.set(rows, healthy.replace(`${current} 1M`, `${current} 200K`));

      for (const tick of [1, 2]) {
        yield* TestClock.adjust("2 minutes");
        yield* admit(legacy);
        const denied = yield* Effect.flip(admit(current));
        expect(denied.status).toBe(400);
        expect(denied.message).toContain("1M context");
        expect(logs, `check ${tick}`).toHaveLength(1);
        expect(logs[0]).toContain("opus_blocked");
        expect(logs[0]).toContain(current);
      }

      yield* Ref.set(rows, healthy);
      yield* TestClock.adjust("2 minutes");
      yield* admit(current);
      yield* admit(legacy);
      yield* TestClock.adjust("2 minutes");
      expect(logs).toHaveLength(2);
      expect(logs[1]).toContain("opus_restored");
      expect(logs[1]).toContain(current);
      expect(logs.join("")).not.toContain(legacy);
    }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger])));
  }
);

it.effect(
  "throwing while logging a block leaves admission intact and permits the next recovery",
  () => {
    const logger = Logger.make(({ message }) => {
      if (JSON.stringify(message).includes("opus_blocked")) {
        throw new Error("log sink unavailable");
      }
    });

    return Effect.gen(function* failedLog() {
      const rows = yield* Ref.make(listing(both));
      const { admit } = yield* monitorCatalogue(Ref.get(rows));
      yield* Ref.set(rows, listing([legacy]));
      yield* TestClock.adjust("2 minutes");
      expect((yield* Effect.flip(admit(current))).status).toBe(400);
      yield* Ref.set(rows, listing(both));
      yield* TestClock.adjust("2 minutes");
      yield* admit(current);
    }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger])));
  }
);

it.effect(
  "a slow first catalogue exposes an unknown state before it finishes, then admits both versions",
  () =>
    Effect.gen(function* slow() {
      const first = yield* Deferred.make<typeof both>();

      const fiber = yield* Effect.forkChild(
        monitorCatalogue(Deferred.await(first).pipe(Effect.map(listing)))
      );

      yield* TestClock.adjust("2 seconds");
      const { admit, health } = yield* Fiber.join(fiber);
      expect((yield* health).lastCheckAgeSeconds).toBeNull();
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

it.effect(
  "empty provider listings and defects count as missed probes and cannot kill the next check",
  () =>
    Effect.gen(function* outage() {
      const count = yield* Ref.make(0);

      const { admit } = yield* monitorCatalogue(
        Ref.updateAndGet(count, (n) => n + 1).pipe(
          Effect.flatMap((n) => {
            if (n === 2) {
              return Effect.succeed("anthropic claude-opus-5-6 1M 128K yes");
            }

            if (n === 3) {
              return Effect.die("unexpected private diagnostic");
            }

            if (n === 5) {
              return Effect.succeed(
                "claude-bridge claude-opus-5-5 200K 32K no"
              );
            }

            return Effect.succeed(listing(both));
          })
        )
      );

      yield* TestClock.adjust("2 minutes");
      yield* admit(current);
      yield* TestClock.adjust("2 minutes");
      expect((yield* Effect.flip(admit(current))).status).toBe(503);
      yield* TestClock.adjust("2 minutes");
      yield* admit(current);
      yield* TestClock.adjust("2 minutes");

      for (const id of both) {
        expect((yield* Effect.flip(admit(id))).status).toBe(400);
      }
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

      const { admit } = yield* monitorCatalogue(
        Ref.get(probe).pipe(Effect.map(listing))
      );

      for (const listed of [rows, [legacy], [current], both] as const) {
        yield* Ref.set(probe, listed);
        yield* TestClock.adjust("2 minutes");

        for (const id of both) {
          if (new Set<string>(listed).has(id)) {
            yield* admit(id);
          } else {
            const issue = yield* Effect.flip(admit(id));
            expect(issue.status).toBe(listed.length === 0 ? 503 : 400);

            if (listed.length > 0) {
              expect(issue.message).toContain(id);
            }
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
              : Effect.succeed(listing(both))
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

      const { admit } = yield* monitorCatalogue(
        Ref.get(listed).pipe(Effect.map(listing))
      );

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
