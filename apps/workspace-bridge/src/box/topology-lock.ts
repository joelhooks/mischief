import { Effect, Semaphore } from "effect";

export const topologyLock = Effect.fnUntraced(function* topologyLock(
  changesAtOnce: number
) {
  const queue = yield* Semaphore.make(1);
  const changes = yield* Semaphore.make(changesAtOnce);

  const holding =
    (permits: number) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.scoped(
        queue
          .withPermit(changes.takeScoped(permits))
          .pipe(Effect.andThen(effect))
      );

  return { whileChanging: holding(1), whileStill: holding(changesAtOnce) };
});
