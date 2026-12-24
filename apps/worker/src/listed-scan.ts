import { callerName } from "@mischief/core";
import { Clock, Effect, Option } from "effect";

import { MAX_FLEET_BODY_BYTES } from "./fleet-body.js";
import type { credentialMatches } from "./fleet-credential.js";

export const LISTED_MATCHES = 20;

const CLOCK_TURN = "1 millis";

export interface ListedSubmission {
  readonly body: string;
  readonly capability: string;
  readonly issuer: string;
}

const nothingFound = { matches: [], total: 0 };

export const listedScan =
  (scan: typeof credentialMatches) =>
  (mode: string | undefined, submission: ListedSubmission) => {
    const { body, capability, issuer } = submission;

    const logged = Effect.gen(function* scanAndLog() {
      yield* Effect.sleep(CLOCK_TURN);

      const caller = {
        name: Option.getOrElse(callerName(issuer), () => issuer),
        capability,
        bytes: new TextEncoder().encode(body).byteLength,
      };

      if (caller.bytes > MAX_FLEET_BODY_BYTES) {
        return { ...caller, outcome: "too-large" };
      }

      const started = yield* Clock.currentTimeMillis;

      const { matches, outcome, total } = yield* Effect.sync(() =>
        scan(body, LISTED_MATCHES)
      ).pipe(
        Effect.catchCause(() =>
          Effect.succeed({ ...nothingFound, outcome: "failed" as const })
        )
      );

      if (outcome === "complete" && total === 0) {
        return null;
      }

      yield* Effect.sleep(CLOCK_TURN);

      return {
        ...caller,
        outcome,
        scanMsAtMost: (yield* Clock.currentTimeMillis) - started,
        total,
        matches: matches.map(({ field, kind, offset }) => ({
          kind,
          field,
          offset,
        })),
      };
    }).pipe(
      Effect.flatMap((line) =>
        line === null
          ? Effect.void
          : Effect.logInfo(`Listed submission scan ${JSON.stringify(line)}`)
      ),
      Effect.ignoreCause
    );

    return mode === "log" ? logged : Effect.void;
  };
