import { Cause, Clock, Effect, Exit, Ref } from "effect";

export type PreparationStep =
  | "mirror_clone"
  | "fetch"
  | "missing_commit"
  | "export"
  | "start";

export const preparationMonitor = Effect.gen(function* preparationMonitor() {
  const failures = yield* Ref.make<ReadonlyMap<string, PreparationStep>>(
    new Map()
  );

  const begin = Effect.fn("WorkspaceBridge.beginPreparation")(function* begin(
    repo: string,
    deadline?: number
  ) {
    const step = yield* Ref.make<PreparationStep | undefined>(undefined);
    const enter = (next: PreparationStep) => Ref.set(step, next);

    const passed = (completed: PreparationStep) =>
      Ref.update(failures, (previous) => {
        if (previous.get(repo) !== completed) {
          return previous;
        }

        const remaining = new Map(previous);
        remaining.delete(repo);

        return remaining;
      });

    const started = Ref.getAndSet(step, undefined).pipe(
      Effect.flatMap((current) =>
        current === "start" ? passed("start") : Effect.void
      )
    );

    yield* Effect.addFinalizer((exit) =>
      Effect.gen(function* failed() {
        const current = yield* Ref.get(step);

        if (current === undefined) {
          return;
        }

        if (
          Exit.isFailure(exit) &&
          Cause.hasInterruptsOnly(exit.cause) &&
          (deadline === undefined ||
            (yield* Clock.currentTimeMillis) < deadline)
        ) {
          return;
        }

        if (current !== "missing_commit") {
          yield* Ref.update(failures, (previous) =>
            new Map(previous).set(repo, current)
          );
        }

        yield* Effect.logError(
          JSON.stringify({ event: "box_prepare_failed", repo, step: current })
        );
      })
    );

    return { enter, passed, started };
  });

  return {
    begin,
    count: Ref.get(failures).pipe(Effect.map((current) => current.size)),
  };
});

export interface Preparation {
  readonly enter: (step: PreparationStep) => Effect.Effect<void>;
  readonly passed: (step: PreparationStep) => Effect.Effect<void>;
}

export const unmonitored: Preparation = {
  enter: () => Effect.void,
  passed: () => Effect.void,
};
