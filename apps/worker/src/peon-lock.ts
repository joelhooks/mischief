import { Clock, Effect, Option, Semaphore } from "effect";

export const ALARM_PAUSE_MS = 5000;

export const peonLock = (setAlarm: (at: number) => Effect.Effect<void>) => {
  const lock = Semaphore.makeUnsafe(1);
  let alarmFirstUntil = 0;

  const whenFree = lock.withPermitsIfAvailable(1);

  return {
    whenFree,
    measureWhenFree: <A, E, R>(measurement: Effect.Effect<A, E, R>) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          now < alarmFirstUntil ? Effect.succeedNone : whenFree(measurement)
        )
      ),
    alarm: <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      whenFree(
        Effect.suspend(() => {
          alarmFirstUntil = 0;

          return operation;
        })
      ).pipe(
        Effect.flatMap((outcome) =>
          Option.isSome(outcome)
            ? Effect.void
            : Effect.gen(function* comeBackLater() {
                const at = (yield* Clock.currentTimeMillis) + ALARM_PAUSE_MS;
                alarmFirstUntil = at + ALARM_PAUSE_MS;
                yield* setAlarm(at);
              })
        )
      ),
  };
};
