// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect FileSystem has no statfs for the mount's unprivileged available blocks.
import { statfs } from "node:fs/promises";

import { BridgeFailure } from "@mischief/model-bridge/bridge-failure";
import { Effect, Option, Ref } from "effect";

const MINIMUM_BYTES = 20_000_000_000;

export const availableBytes = (mount: string) =>
  Effect.tryPromise({
    // oxlint-disable-next-line typescript/promise-function-async -- Node statfs takes options, not Effect's AbortSignal.
    try: () => statfs(mount),
    catch: () => "statfs",
  }).pipe(Effect.map(({ bavail, bsize }) => bavail * bsize));

export const diskAdmission = Effect.fn("Boxes.diskAdmission")(
  function* diskAdmission(available: Effect.Effect<number, string>) {
    const refusing = yield* Ref.make(false);

    const checkDisk = Effect.gen(function* checkDisk() {
      const measured = yield* available.pipe(
        Effect.timeout("2 seconds"),
        Effect.tapError(() =>
          Effect.logError(
            "Box statfs failed. Allowing work without a disk check; check the box mount and available space."
          )
        ),
        Effect.option
      );

      if (Option.isNone(measured)) {
        return yield* Effect.void;
      }

      const free = measured.value;
      const low = free < MINIMUM_BYTES;
      const previous = yield* Ref.getAndSet(refusing, low);

      if (!low) {
        return yield* Effect.void;
      }

      const message = `Only ${free} bytes free on the shared box volume; new work needs at least 20 GB. Destroy unneeded suspended boxes to make room, then retry with the same requestId.`;

      if (!previous) {
        yield* Effect.logError(message);
      }

      return yield* new BridgeFailure({ message, retryAfter: 3, status: 503 });
    });

    return { checkDisk };
  }
);
