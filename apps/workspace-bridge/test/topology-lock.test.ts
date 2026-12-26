import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import { topologyLock } from "../src/box/topology-lock.js";

const AT_ONCE = 3;

const Command = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["change", "read"]) }),
  Schema.Struct({
    pick: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 })),
    type: Schema.Literals(["finish", "fail", "interrupt"]),
  }),
]);

interface Holder {
  readonly done: Deferred.Deferred<undefined, "failed">;
  readonly fiber: Fiber.Fiber<undefined, "failed">;
  readonly id: number;
  readonly kind: "change" | "read";
}

const admitted = (holders: readonly Holder[]) => {
  const running: Holder[] = [];

  for (const holder of holders) {
    const free =
      holder.kind === "read"
        ? running.length === 0
        : running.length < AT_ONCE &&
          running.every(({ kind }) => kind === "change");

    if (!free) {
      break;
    }

    running.push(holder);
  }

  return running.map(({ id }) => id);
};

it.effect.prop(
  "changes run side by side up to the limit, a read runs alone, and nobody is overtaken",
  {
    commands: Arbitrary.array(Arbitrary.schema(Command), { maxLength: 40 }),
  },
  ({ commands }) =>
    Effect.gen(function* fairLock() {
      const lock = yield* topologyLock(AT_ONCE);
      const running = new Set<number>();
      const holders: Holder[] = [];

      const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

      for (const [id, command] of commands.entries()) {
        if ("pick" in command) {
          const open =
            command.type === "interrupt"
              ? holders
              : holders.filter((holder) => running.has(holder.id));

          const holder = open[command.pick % Math.max(1, open.length)];

          if (holder !== undefined) {
            yield* command.type === "interrupt"
              ? Fiber.interrupt(holder.fiber)
              : Deferred.done(
                  holder.done,
                  command.type === "finish"
                    ? Exit.succeed(undefined)
                    : Exit.fail("failed" as const)
                );
            yield* Fiber.await(holder.fiber);
            holders.splice(holders.indexOf(holder), 1);
          }
        } else {
          const done = yield* Deferred.make<undefined, "failed">();

          const hold = Effect.sync(() => running.add(id)).pipe(
            Effect.andThen(Deferred.await(done)),
            Effect.ensuring(Effect.sync(() => running.delete(id)))
          );

          const fiber = yield* (
            command.type === "change"
              ? lock.whileChanging(hold)
              : lock.whileStill(hold)
          ).pipe(Effect.forkScoped({ startImmediately: true }));

          holders.push({ done, fiber, id, kind: command.type });
        }

        yield* settle;
        expect([...running].toSorted((a, b) => a - b)).toEqual(
          admitted(holders)
        );
      }
    }),
  { arbitrary: { runs: 200 } }
);
