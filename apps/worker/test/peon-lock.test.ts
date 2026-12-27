import { expect, it } from "@effect/vitest";
import { Clock, Effect, Exit, Fiber, Option, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { TestClock } from "effect/testing";

import { ALARM_PAUSE_MS, peonLock } from "../src/peon-lock.js";

const SUSPEND_AFTER = 60_000;

const MAX_PROMPT = 18 * 60_000;

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const world = Effect.fnUntraced(function* world(late = 0) {
  let state: "awake" | "asleep" | "destroyed" = "awake";
  let idleAt = 0;
  let alarm: number | null = null;
  let failures = 0;
  const rings: number[] = [];
  const settled: number[] = [];

  const scope = yield* Effect.scope;

  const setAlarm = (at: number | null): Effect.Effect<void> =>
    Effect.gen(function* replaceAlarm() {
      alarm = at;

      if (at !== null) {
        yield* deliver(at).pipe(Effect.forkIn(scope));
      }
    });

  const lock = peonLock(setAlarm);

  const idle = Effect.gen(function* idle() {
    const now = yield* Clock.currentTimeMillis;

    if (state === "awake" && now >= idleAt + SUSPEND_AFTER) {
      state = "asleep";
      settled.push(now);
    }

    yield* setAlarm(state === "awake" ? idleAt + SUSPEND_AFTER : null);
  });

  const ring = Effect.gen(function* ring() {
    rings.push(yield* Clock.currentTimeMillis);

    if (state !== "destroyed") {
      yield* lock.alarm(idle);
    }
  });

  const deliver = Effect.fnUntraced(function* deliver(at: number) {
    yield* Effect.sleep(at + late - (yield* Clock.currentTimeMillis));

    if (alarm === at) {
      alarm = null;
      failures += Exit.isFailure(yield* Effect.exit(ring)) ? 1 : 0;
    }
  });

  yield* setAlarm(SUSPEND_AFTER);

  const prompt = (hold: number) =>
    lock.whenFree(
      Effect.gen(function* turn() {
        state = "awake";
        yield* setAlarm((yield* Clock.currentTimeMillis) + 30_000);
        yield* Effect.sleep(hold);
        idleAt = yield* Clock.currentTimeMillis;
        yield* setAlarm(idleAt + SUSPEND_AFTER);
      })
    );

  return {
    alarm: () => alarm,
    call: () => lock.whenFree(Effect.void),
    destroy: (hold: number, afterwards: number) =>
      lock.whenFree(
        Effect.gen(function* destroy() {
          yield* Effect.sleep(hold);
          state = "destroyed";
          yield* setAlarm(null);
          yield* Effect.sleep(afterwards);
        })
      ),
    failures: () => failures,
    inspect: (hold: number) => lock.measureWhenFree(Effect.sleep(hold)),
    prompt,
    rings,
    settled,
    state: () => state,
  };
});

it.effect.prop(
  "a box that is inspected without a pause, with short calls in between and late alarms, still goes to sleep one alarm pause after its bedtime",
  {
    calls: Arbitrary.schema(between(100, 5000)),
    late: Arbitrary.schema(between(0, 1000)),
    askers: Arbitrary.schema(between(1, 4)),
    gap: Arbitrary.schema(between(20, 200)),
    hold: Arbitrary.schema(between(200, 4000)),
  },
  ({ askers, calls, gap, hold, late }) =>
    Effect.gen(function* inspectedWithoutPause() {
      const box = yield* world(late);

      yield* Effect.replicateEffect(
        box
          .inspect(hold)
          .pipe(Effect.andThen(Effect.sleep(gap)), Effect.forever),
        askers,
        { concurrency: "unbounded", discard: true }
      ).pipe(Effect.forkScoped);

      yield* box
        .call()
        .pipe(
          Effect.andThen(Effect.sleep(calls)),
          Effect.forever,
          Effect.forkScoped
        );

      yield* TestClock.adjust(
        SUSPEND_AFTER + late + ALARM_PAUSE_MS + late + 100
      );
      expect(box.state()).toBe("asleep");
      expect(box.failures()).toBe(0);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 40 }, timeout: 20_000 }
);

it.effect.prop(
  "whatever holds the lock and whenever it ends, no alarm fails, few come while they wait, and the box sleeps",
  {
    holders: Arbitrary.schema(
      Schema.Array(
        Schema.Struct({
          gap: between(0, 70_000),
          hold: between(0, MAX_PROMPT),
          kind: Schema.Literals(["inspect", "prompt"]),
        })
      ).check(Schema.isMaxLength(6))
    ),
  },
  ({ holders }) =>
    Effect.gen(function* anyHolder() {
      const box = yield* world();
      let last = 0;

      const work = yield* Effect.gen(function* holdInTurn() {
        for (const { gap, hold, kind } of holders) {
          yield* Effect.sleep(gap);
          yield* box[kind](kind === "inspect" ? Math.min(hold, 20_000) : hold);
          last = yield* Clock.currentTimeMillis;
        }
      }).pipe(Effect.forkScoped);

      yield* TestClock.adjust(holders.length * (MAX_PROMPT + 70_000));
      yield* Fiber.join(work);
      yield* TestClock.adjust(SUSPEND_AFTER + 2 * ALARM_PAUSE_MS);

      expect(box.failures()).toBe(0);
      expect(box.state()).toBe("asleep");
      expect(box.alarm()).toBeNull();
      expect(box.settled.at(-1)).toBeLessThanOrEqual(
        last + SUSPEND_AFTER + 2 * ALARM_PAUSE_MS
      );

      const minutes = (last + SUSPEND_AFTER) / 60_000;
      expect(box.rings.length).toBeLessThanOrEqual(
        15 * minutes + 2 * holders.length + 2
      );
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a destroyed box keeps no alarm, even if one came while its record was being removed",
  {
    afterwards: Arbitrary.schema(between(0, 20_000)),
    hold: Arbitrary.schema(between(0, 90_000)),
  },
  ({ afterwards, hold }) =>
    Effect.gen(function* destroyed() {
      const box = yield* world();
      yield* box.destroy(hold, afterwards).pipe(Effect.forkScoped);
      yield* TestClock.adjust(hold + afterwards + 2 * ALARM_PAUSE_MS);
      const rings = box.rings.length;
      yield* TestClock.adjust("1 hour");
      expect(box.alarm()).toBeNull();
      expect(box.rings).toHaveLength(rings);
      expect(box.failures()).toBe(0);
    }).pipe(Effect.scoped)
);

it.effect(
  "an inspection measures again once the waiting alarm had its turn or never came",
  () =>
    Effect.gen(function* measuresAgain() {
      const armed: number[] = [];

      const lock = peonLock((at) =>
        Effect.sync(() => {
          armed.push(at);
        })
      );

      const measure = lock.measureWhenFree(Effect.succeed("measured"));

      const missAlarm = Effect.scoped(
        Effect.gen(function* missAlarm() {
          const holder = yield* lock
            .measureWhenFree(Effect.sleep("1 second"))
            .pipe(Effect.forkScoped);

          yield* Effect.yieldNow;
          yield* lock.alarm(Effect.die("the lock was taken"));
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(holder);
          expect(yield* measure).toEqual(Option.none());
        })
      );

      yield* missAlarm;
      expect(armed).toEqual([ALARM_PAUSE_MS]);
      yield* lock.alarm(Effect.void);
      expect(yield* measure).toEqual(Option.some("measured"));

      yield* missAlarm;
      yield* TestClock.adjust(2 * ALARM_PAUSE_MS);
      expect(yield* measure).toEqual(Option.some("measured"));
    })
);

it.effect("a real failure of the alarm's work still reaches the host", () =>
  Effect.gen(function* realFailure() {
    const armed: number[] = [];

    const lock = peonLock((at) =>
      Effect.sync(() => {
        armed.push(at);
      })
    );

    expect(yield* Effect.flip(lock.alarm(Effect.fail("box is away")))).toBe(
      "box is away"
    );
    expect(armed).toEqual([]);
  })
);
