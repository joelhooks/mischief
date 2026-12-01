import {
  authenticateClaims,
  DidResolver,
  ReplayAuthority,
} from "@rat-king/mailbox-client/auth";
import { Clock, Data, Effect, Option, Schema } from "effect";

import {
  AuthRefused,
  FleetRefusalCodeSchema,
  RetryAfterSeconds,
} from "./auth-refused.js";

export class CachedKeyRejected extends Data.TaggedError("CachedKeyRejected")<{
  readonly refusal: AuthRefused;
}> {}

export { AuthRefused } from "./auth-refused.js";

export const NSID_PREFIX = "sh.mschf.mischief.";

const SKEW_SECONDS = 5;

const MINT = `Mint a fresh Rat King service token with serviceToken from @rat-king/mailbox-client/auth (ES256, signed with your DID's #atproto key): iss your DID, aud the host's audience, lxm ${NSID_PREFIX}<capability>, a unique jti of at least 16 characters, iat now and exp at most 60 seconds later. Send it as Authorization: Bearer <token>. If your DID is not on the host's allowlist, ask the Mischief operator to add your DID document.`;

export interface AuthRequest {
  readonly audience: string;
  readonly authorization: string | null;
  readonly lxm: string;
}

type ClaimFailure = Effect.Error<ReturnType<typeof authenticateClaims>>;

const RetryHint = Schema.Struct({ retryAfter: RetryAfterSeconds });

export const serviceAuthRefusal = (
  request: AuthRequest,
  verifying: boolean,
  failure: {
    readonly error: string;
    readonly message?: string | undefined;
    readonly response?: ClaimFailure["response"];
    readonly status: number;
  }
): AuthRefused | CachedKeyRejected => {
  const fleetCode = Schema.decodeUnknownOption(FleetRefusalCodeSchema)(
    failure.error
  );

  const retryAfter =
    failure.status === 503
      ? Option.getOrUndefined(
          Schema.decodeUnknownOption(RetryHint)(failure.response)
        )?.retryAfter
      : undefined;

  if (Option.isSome(fleetCode)) {
    return new AuthRefused({
      code: fleetCode.value,
      reason: failure.message ?? failure.error,
      retryAfter,
      unavailable: failure.status === 503,
    });
  }

  if (
    failure.error === "FleetAdmissionUnavailable" ||
    failure.error === "FleetAdmissionBusy" ||
    failure.error === "FleetAdmissionRefused"
  ) {
    return new AuthRefused({
      reason: failure.message ?? failure.error,
      unavailable: failure.status === 503,
      retryAfter,
    });
  }

  const refusal = new AuthRefused({
    reason: `${failure.message ?? failure.error} (this request calls ${request.lxm} on ${request.audience}). ${MINT}`,
  });

  return verifying && failure.error === "AuthRequired"
    ? new CachedKeyRejected({ refusal })
    : refusal;
};

export const authenticate = Effect.fn("Mischief.authenticate")(
  function* authenticate(request: AuthRequest) {
    const now = yield* Clock.currentTimeMillis;
    let verifying = false;

    return yield* authenticateClaims({
      audience: request.audience,
      authorization: request.authorization,
      now,
      nsid: request.lxm,
      skewSeconds: SKEW_SECONDS,
    }).pipe(
      Effect.updateService(DidResolver, (resolver) => ({
        resolve: (...args) =>
          resolver.resolve(...args).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                verifying = true;
              })
            )
          ),
      })),
      Effect.updateService(ReplayAuthority, (replay) => ({
        consume: (...args) =>
          Effect.sync(() => {
            verifying = false;
          }).pipe(Effect.andThen(replay.consume(...args))),
      })),
      Effect.catchTag("XrpcFailure", (failure) =>
        Effect.fail(serviceAuthRefusal(request, verifying, failure))
      )
    );
  }
);
