import { Clock, Deferred, Effect, Ref, Result } from "effect";

import { BridgeFailure } from "./bridge-failure.js";
import { OpusModel } from "./protocol.js";
import type { ResponsesRequest } from "./protocol.js";

type Id = ResponsesRequest["model"];

export const catalogueFailure = (reason: string, status: 400 | 503 = 503) =>
  new BridgeFailure({
    message: `${reason} Check MISCHIEF_OPUS_PI_BIN and MISCHIEF_OPUS_EXTENSION with --list-models claude-opus-5-. Restore the catalogue and retry after the next check.${status === 503 ? " Retry-After: 120" : ""}`,
    ...(status === 503 ? { retryAfter: 120, status } : { status }),
  });

const missing = (id: Id) =>
  catalogueFailure(
    `Pi did not list claude-bridge/${id} with 1M context, 128K output and thinking. Custom IDs can inherit the wrong settings.`,
    400
  );

type Models = Readonly<Record<Id, BridgeFailure | null>>;

export interface Health {
  readonly models: Models;
  readonly lastCheckAgeSeconds: number | null;
}

const listedModels = (stdout: string) => {
  const rows = stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter(
      ([provider, model]) =>
        provider === "claude-bridge" &&
        model?.startsWith("claude-opus-5-") === true
    );

  if (rows.length === 0) {
    return Effect.fail(
      catalogueFailure(
        "Pi returned no claude-bridge Opus rows. Its extension may not have loaded."
      )
    );
  }

  return Effect.succeed(
    OpusModel.literals.filter((id) =>
      rows.some(
        ([, model, context, output, thinking]) =>
          model === id &&
          context === "1M" &&
          output === "128K" &&
          thinking === "yes"
      )
    )
  );
};

export const monitorCatalogue = Effect.fn("PiProcess.monitorCatalogue")(
  function* monitorCatalogue(probe: Effect.Effect<string, BridgeFailure>) {
    const pending = catalogueFailure(
      "Waiting for the first Pi catalogue check."
    );

    const state = yield* Ref.make<Models>({
      "claude-opus-5-5": pending,
      "claude-opus-5-6": pending,
    });

    const failures = yield* Ref.make(0);
    const lastCheck = yield* Ref.make<number | null>(null);

    const stale = catalogueFailure(
      "The last Pi catalogue check finished over 10 minutes ago. Restart the bridge if checks have stopped."
    );

    const health = Effect.gen(function* readHealth() {
      const finished = yield* Ref.get(lastCheck);

      const age =
        finished === null
          ? null
          : Math.max(0, (yield* Clock.currentTimeMillis) - finished);

      return {
        lastCheckAgeSeconds: age === null ? null : Math.floor(age / 1000),
        models:
          age !== null && age > 600_000
            ? { "claude-opus-5-5": stale, "claude-opus-5-6": stale }
            : yield* Ref.get(state),
      };
    });

    const update = (id: Id, issue: BridgeFailure | null, transient = false) =>
      Ref.modify(state, (prior) => {
        const current = prior[id];
        const next = transient && current?.status === 400 ? current : issue;

        return [
          current === pending
            ? next !== null
            : current?.status !== next?.status,
          { ...prior, [id]: next },
        ] as const;
      }).pipe(
        Effect.flatMap((changed) => {
          if (!changed) {
            return Effect.void;
          }

          return issue === null
            ? Effect.logInfo({ event: "opus_restored", model: id })
            : Effect.logWarning({
                event: "opus_blocked",
                model: id,
                status: issue.status,
                reason: issue.message,
              });
        }),
        Effect.catchDefect(() => Effect.void)
      );

    const check = (initial: boolean) =>
      Effect.gen(function* probeOnce() {
        const result = yield* probe.pipe(
          Effect.flatMap(listedModels),
          Effect.catchDefect(() =>
            Effect.fail(
              catalogueFailure("Unexpected Pi catalogue check failure.")
            )
          ),
          Effect.result
        );

        if (Result.isFailure(result)) {
          const consecutive = yield* Ref.updateAndGet(failures, (n) => n + 1);

          if (initial || consecutive >= 2) {
            for (const id of OpusModel.literals) {
              yield* update(id, result.failure, true);
            }
          }
        } else {
          yield* Ref.set(failures, 0);

          for (const id of OpusModel.literals) {
            yield* update(id, result.success.includes(id) ? null : missing(id));
          }
        }

        yield* Ref.set(lastCheck, yield* Clock.currentTimeMillis);
      });

    const first = yield* Deferred.make<boolean>();
    yield* check(true).pipe(
      Effect.andThen(Deferred.succeed(first, true)),
      Effect.andThen(
        Effect.forever(
          Effect.sleep("2 minutes").pipe(Effect.andThen(check(false)))
        )
      ),
      Effect.forkScoped
    );
    yield* Deferred.await(first).pipe(Effect.timeoutOption("2 seconds"));

    return {
      health,
      admit: (id: Id) =>
        health.pipe(Effect.flatMap(({ models }) => models[id] ?? Effect.void)),
      refuseCustom: (id: Id, stderr: string) =>
        stderr.includes(
          `Model "${id}" not found for provider "claude-bridge". Using custom model id.`
        )
          ? update(id, missing(id)).pipe(
              Effect.andThen(Effect.fail(missing(id)))
            )
          : Effect.void,
    };
  }
);
