import { callerName } from "@mischief/core";
import { Clock, Effect, Option } from "effect";
import type { Cause } from "effect";

import { withDeadline } from "./call-deadline.js";
import { MAX_FLEET_BODY_BYTES } from "./fleet-body.js";
import type { CredentialMatch, credentialMatches } from "./fleet-credential.js";
import { LISTED_MATCHES, matchDigest } from "./match-hash.js";
import type { MatchHashes } from "./match-hash.js";

const CLOCK_TURN = "1 millis";

export interface ListedSubmission {
  readonly body: string;
  readonly capability: string;
  readonly issuer: string;
}

export type AskForHashes = (
  digests: readonly string[]
) => Effect.Effect<MatchHashes, Cause.UnknownError>;

const nothingFound = { matches: [], total: 0 };

const hashesFor = Effect.fnUntraced(
  function* hashesFor(matches: readonly CredentialMatch[], ask: AskForHashes) {
    const texts = matches.flatMap((match) =>
      match.text === undefined ? [] : [{ match, text: match.text }]
    );

    if (texts.length === 0) {
      return Option.none();
    }

    const answer = yield* Effect.all(
      texts.map(({ match, text }) => matchDigest(match.kind, text))
    ).pipe(
      Effect.flatMap((digests) => ask(digests)),
      withDeadline("Postbox.matchHashes")
    );

    return answer.ok
      ? Option.some({
          hashKey: answer.hashKey,
          hashOf: new Map(
            texts.map(({ match }, index) => [match, answer.hashes[index]])
          ),
        })
      : Option.none();
  },
  Effect.catchCause(() => Effect.succeedNone)
);

export const listedScan =
  (scan: typeof credentialMatches) =>
  (
    mode: string | undefined,
    submission: ListedSubmission,
    ask: AskForHashes
  ) => {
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
      const scanMsAtMost = (yield* Clock.currentTimeMillis) - started;
      const hashed = Option.getOrUndefined(yield* hashesFor(matches, ask));

      return {
        ...caller,
        outcome,
        scanMsAtMost,
        total,
        hashKey: hashed?.hashKey,
        matches: matches.map((match) => ({
          kind: match.kind,
          field: match.field,
          offset: match.offset,
          hash: hashed?.hashOf.get(match),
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
