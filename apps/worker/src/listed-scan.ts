import { callerName } from "@mischief/core";
import { Clock, Effect, Option } from "effect";
import type { Cause } from "effect";

import { withDeadline } from "./call-deadline.js";
import type { CredentialMatch, credentialMatches } from "./fleet-credential.js";
import { scanEnd } from "./listed-scan-window.js";
import { LISTED_MATCHES, matchDigest } from "./match-hash.js";
import type { MatchHashes } from "./match-hash.js";

const CLOCK_TURN = "1 millis";

export interface ListedSubmission {
  readonly body: string;
  readonly capability: string;
  readonly issuer: string;
}

export interface ListedScanSetting {
  readonly MISCHIEF_LISTED_SCAN?: string | undefined;
  readonly MISCHIEF_LISTED_SCAN_UNTIL?: string | undefined;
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

export const listedScan = (scan: typeof credentialMatches) => {
  let endAnnounced = false;

  return (
    {
      MISCHIEF_LISTED_SCAN: mode,
      MISCHIEF_LISTED_SCAN_UNTIL: until,
    }: ListedScanSetting,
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

      const started = yield* Clock.currentTimeMillis;

      const { matches, outcome, total } = yield* Effect.sync(() =>
        scan(body, LISTED_MATCHES)
      ).pipe(
        Effect.catchCause(() =>
          Effect.succeed({ ...nothingFound, outcome: "failed" as const })
        )
      );

      yield* Effect.sleep(CLOCK_TURN);
      const scanMsAtMost = (yield* Clock.currentTimeMillis) - started;

      if (outcome === "complete" && total === 0) {
        return { ...caller, outcome, scanMsAtMost, total };
      }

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
        Effect.logInfo(`Listed submission scan ${JSON.stringify(line)}`)
      ),
      Effect.ignoreCause
    );

    if (mode !== "log") {
      return Effect.void;
    }

    return Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => {
        const end = Option.getOrUndefined(scanEnd(until, now));

        if (end !== undefined && now < end) {
          return logged;
        }

        if (end === undefined || endAnnounced) {
          return Effect.void;
        }

        endAnnounced = true;

        return Effect.logInfo(`The listed scan window ended at ${until}`);
      })
    );
  };
};
