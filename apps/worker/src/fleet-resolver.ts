// @effect-diagnostics asyncFunction:off -- Durable Object RPC is a Promise API.
import { callerName, reservedAlias } from "@mischief/core";
import {
  documentResolver,
  ServiceAuthFailure,
} from "@rat-king/mailbox-client/auth";
import type { DocumentsValue } from "@rat-king/mailbox-client/auth";
import { Clock, Effect, Function, Option } from "effect";

import type { FleetRefusalCode } from "./auth-refused.js";
import { ephemeralClass } from "./ephemeral-name.js";
import { DEFAULT_ADMISSION_RESERVED_NAMES } from "./fleet-defaults.js";
import { FLEET_DIRECTORY } from "./fleet-directory-object.js";
import {
  fixtureLookupBeforeDeadline,
  peerWithFixtureBinding,
} from "./fleet-lookup-evidence.js";
import type { Env } from "./plan-run-object.js";

const fleetRefusal = (
  status: 401 | 503,
  reason: string,
  busy = false,
  code?: FleetRefusalCode,
  retryAfter?: number
) =>
  new ServiceAuthFailure({
    error: code ?? (busy ? "FleetAdmissionBusy" : refusalCode(status)),
    message: `${reason}. ${retryGuide(status)}.`,
    response: retryAfter === undefined ? {} : { retryAfter },
    status,
  });

const refusalCode = (status: 401 | 503) =>
  status === 503 ? "FleetAdmissionUnavailable" : "FleetAdmissionRefused";

const retryGuide = (status: 401 | 503) =>
  status === 503
    ? "Wait, then retry with a fresh signed request"
    : "Use a registered, non-ephemeral fleet identity and retry with a fresh signed request";

const refused = (
  name: string,
  status: 401 | 503,
  reason: string,
  source: string,
  code?: FleetRefusalCode,
  retryAfter?: number
) =>
  Effect.logInfo("Fleet caller refused").pipe(
    Effect.annotateLogs({ name, reason, source }),
    Effect.andThen(
      Effect.fail(
        fleetRefusal(status, reason, source === "busy", code, retryAfter)
      )
    )
  );

const needsExplicitEntry = (name: string, env: Env) => {
  const canonical = reservedAlias(name);

  return (
    canonical === "mischief/worker" ||
    [
      DEFAULT_ADMISSION_RESERVED_NAMES,
      env.MISCHIEF_ADMISSION_RESERVED_NAMES,
      env.MISCHIEF_HOLD_ALARM_TO,
    ].some(
      (names) =>
        names
          ?.split(",")
          .some((target) => reservedAlias(target.trim()) === canonical) === true
    )
  );
};

export interface ResolvedFleetPeer {
  readonly name: string;
  readonly cachedFor: number | undefined;
  readonly confirmKey: (() => Promise<void>) | undefined;
}

export const fleetResolver = (
  env: Env,
  callers: DocumentsValue,
  onResolved: (peer: ResolvedFleetPeer) => void,
  digest: () => Promise<string | null>,
  background: (task: Promise<void>) => void | Promise<void>,
  refresh?: number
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

      if (needsExplicitEntry(name.value, env)) {
        return yield* refused(
          name.value,
          401,
          "operator names need an explicit caller entry",
          "name"
        );
      }

      if (
        !did.endsWith(".pi.ratking-fleet.invalid") ||
        !name.value.includes("/")
      ) {
        return yield* refused(
          name.value,
          401,
          "fleet admission requires a project and row in the Rat King Pi DID template",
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

      const clock = yield* Clock.Clock;

      const result = yield* fixtureLookupBeforeDeadline(
        async (signal) =>
          await peerWithFixtureBinding(
            directory.getByName(FLEET_DIRECTORY),
            did,
            name.value,
            refresh,
            digest,
            () => clock.currentTimeMillisUnsafe(),
            signal
          ),
        () => fleetRefusal(503, "Mischief's fleet directory did not answer"),
        () => fleetRefusal(503, "Mischief's fleet directory timed out")
      ).pipe(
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

      if (result.confirmEvidence !== undefined) {
        const confirmation = result.confirmEvidence().catch(Function.constVoid);

        yield* Effect.tryPromise(async () => {
          await background(confirmation);
        }).pipe(
          Effect.catch(() =>
            Effect.logWarning(
              "Lookup evidence confirmation could not be scheduled"
            )
          )
        );
      }

      if ("status" in result.peer) {
        return yield* refused(
          name.value,
          result.peer.status,
          result.peer.reason,
          result.source,
          result.peer.code,
          result.peer.retryAfter
        );
      }

      yield* Effect.logInfo("Fleet caller document resolved").pipe(
        Effect.annotateLogs({ name: name.value, source: result.source })
      );

      const { confirm } = result;
      onResolved({
        name: name.value,
        cachedFor: result.cachedFor,
        confirmKey:
          confirm === undefined
            ? undefined
            : async () => {
                await directory
                  .getByName(FLEET_DIRECTORY)
                  .authenticated(did, confirm);
              },
      });

      return result.peer.document;
    })
  );
