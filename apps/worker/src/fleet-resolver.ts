// @effect-diagnostics asyncFunction:off -- Durable Object RPC is a Promise API.
import { callerName } from "@mischief/core";
import {
  documentResolver,
  ServiceAuthFailure,
} from "@rat-king/mailbox-client/auth";
import type { DocumentsValue } from "@rat-king/mailbox-client/auth";
import { Effect, Option } from "effect";

import { ephemeralClass } from "./ephemeral-name.js";
import { FLEET_DIRECTORY } from "./fleet-directory-object.js";
import type { Env } from "./plan-run-object.js";

const fleetRefusal = (status: 401 | 503, reason: string) =>
  new ServiceAuthFailure({
    error:
      status === 503 ? "FleetAdmissionUnavailable" : "FleetAdmissionRefused",
    message: `${reason}. ${status === 503 ? "Check Rat King and retry with a fresh signed request" : "Use a registered, non-ephemeral fleet identity and retry with a fresh signed request"}.`,
    response: {},
    status,
  });

const refused = (
  name: string,
  status: 401 | 503,
  reason: string,
  source: string
) =>
  Effect.logInfo("Fleet caller refused").pipe(
    Effect.annotateLogs({ name, reason, source }),
    Effect.andThen(Effect.fail(fleetRefusal(status, reason)))
  );

export const fleetResolver = (
  env: Env,
  callers: DocumentsValue,
  onResolved: (name: string, remember: () => Promise<void>) => void
) =>
  documentResolver(
    Effect.fn("FleetAdmission.resolve")(function* resolve(did) {
      const listed = callers.find(({ id }) => id === did);
      const name = callerName(did);

      if (listed !== undefined || Option.isNone(name)) {
        return listed;
      }

      if (ephemeralClass(name.value) !== undefined) {
        return yield* refused(
          name.value,
          401,
          "ephemeral names are not admitted",
          "name"
        );
      }

      if (name.value === "switchboard") {
        return yield* refused(
          name.value,
          401,
          "switchboard needs an explicit caller entry",
          "name"
        );
      }

      const directory = env.FLEET_DIRECTORY;

      if (directory === undefined) {
        return yield* refused(
          name.value,
          503,
          "Mischief's fleet directory is not bound",
          "binding"
        );
      }

      const result = yield* Effect.tryPromise({
        catch: () =>
          fleetRefusal(503, "Mischief's fleet directory did not answer"),
        try: async () =>
          await directory.getByName(FLEET_DIRECTORY).peer(did, name.value),
      }).pipe(
        Effect.timeoutOrElse({
          duration: 5000,
          orElse: () =>
            fleetRefusal(503, "Mischief's fleet directory timed out"),
        }),
        Effect.tapError(() =>
          Effect.logInfo("Fleet caller refused").pipe(
            Effect.annotateLogs({
              name: name.value,
              reason: "directory unavailable",
              source: "binding",
            })
          )
        )
      );

      if ("status" in result.peer) {
        return yield* refused(
          name.value,
          result.peer.status,
          result.peer.reason,
          result.source
        );
      }

      yield* Effect.logInfo("Fleet caller document resolved").pipe(
        Effect.annotateLogs({ name: name.value, source: result.source })
      );

      const { document } = result.peer;

      onResolved(name.value, async () => {
        if ("expiresAt" in result && result.expiresAt !== undefined) {
          await directory
            .getByName(FLEET_DIRECTORY)
            .verified(document, result.expiresAt);
        }
      });

      return document;
    })
  );
