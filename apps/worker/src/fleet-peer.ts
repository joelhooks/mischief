import { Identity, importSigning } from "@rat-king/mailbox-client";
import {
  base64url,
  Document,
  serviceToken,
} from "@rat-king/mailbox-client/auth";
import { Clock, Effect, Layer, Option, Predicate, Schema } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import type { FleetDirectoryObservation } from "./fleet-directory-mode.js";
import type {
  LookupCapture,
  LookupCaptureAtSend,
} from "./fleet-lookup-evidence.js";
import { tagLookupRequest } from "./fleet-lookup-wire.js";
import type { Env } from "./plan-run-object.js";

export const GET_PEER = "sh.mschf.ratking.mailbox.getPeerDocument";

export const RESOLVE_NAME = "sh.mschf.ratking.identity.resolveRecipient";

const IdentityJson = Schema.fromJsonString(Identity);

const RouteName = Schema.String.check(Schema.isMaxLength(128));

const NameRoute = Schema.fromJsonString(
  Schema.Struct({
    chain: Schema.Array(RouteName).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4)
    ),
    did: Schema.optionalKey(Schema.String),
    name: RouteName,
  })
);

const PeerDocument = Schema.fromJsonString(
  Schema.Struct({ document: Schema.Json })
);

const RatKingError = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.String,
    message: Schema.optionalKey(Schema.String),
  })
);

const hasPrivateMember = (value: Schema.Json): boolean => {
  if (
    value === null ||
    Predicate.isString(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBoolean(value)
  ) {
    return false;
  }

  return (
    Object.hasOwn(value, "d") ||
    Object.values<Schema.Json>(value).some(hasPrivateMember)
  );
};

const PublicDocument = Schema.Json.check(
  Schema.makeFilter((value) => !hasPrivateMember(value))
).pipe(Schema.decodeTo(Document));

export class FleetPeerRefused extends Schema.TaggedError<FleetPeerRefused>()(
  "FleetPeerRefused",
  {
    code: Schema.optionalKey(Schema.Literal("NotRegistered")),
    reason: Schema.String,
    status: Schema.Literals([401, 503]),
    upstreamStatus: Schema.optionalKey(Schema.Int),
  }
) {}

export const fleetUnavailable = (reason: string) =>
  new FleetPeerRefused({ reason, status: 503 });

const fleetUnauthorized = (reason: string) =>
  new FleetPeerRefused({ reason, status: 401 });

const lookupFailed = () => fleetUnavailable("Rat King lookup failed");

const classifyLookupFailure = (
  nsid: string,
  status: number,
  tag: string | null
) => {
  if (nsid === RESOLVE_NAME && status === 410 && tag === "Retired") {
    return fleetUnauthorized("the Rat King name is retired");
  }

  if (nsid === RESOLVE_NAME && status === 409 && tag === "RoleUnresolved") {
    return fleetUnauthorized("Rat King could not resolve the name directly");
  }

  if (nsid === GET_PEER && status === 404 && tag === "NotRegistered") {
    return new FleetPeerRefused({
      code: "NotRegistered",
      reason: "Rat King did not find a registered mailbox for the caller",
      status: 401,
    });
  }

  return new FleetPeerRefused({
    reason: "Rat King lookup failed",
    status: 503,
    upstreamStatus: status,
  });
};

const signedQuery = Effect.fn("FleetAdmission.query")(function* signedQuery(
  env: Env,
  nsid: string,
  param: readonly [string, string],
  captureAtSend?: LookupCaptureAtSend
) {
  const identity = Schema.decodeUnknownOption(IdentityJson)(
    env.MISCHIEF_IDENTITY
  );

  const endpoint = env.MISCHIEF_MAILBOX_URL;
  const service = env.MISCHIEF_MAILBOX_DID;

  if (
    Option.isNone(identity) ||
    endpoint === undefined ||
    endpoint === "" ||
    service === undefined ||
    service === ""
  ) {
    return yield* fleetUnavailable(
      "Mischief's Rat King lookup identity or endpoint is not configured"
    );
  }

  const url = yield* Effect.try({
    catch: lookupFailed,
    try: () => new URL(`/xrpc/${nsid}`, endpoint),
  });

  url.searchParams.set(...param);

  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

  const token = yield* importSigning(identity.value).pipe(
    Effect.flatMap((key) =>
      serviceToken(
        {
          aud: `${service.replace(/#mailbox$/u, "")}#mailbox`,
          exp: now + 60,
          iat: now,
          iss: identity.value.did,
          jti: base64url(crypto.getRandomValues(new Uint8Array(16))),
          lxm: nsid,
        },
        key
      )
    ),
    Effect.mapError(() =>
      fleetUnavailable("Mischief could not sign the Rat King lookup")
    )
  );

  const request = HttpClientRequest.get(url.href).pipe(
    HttpClientRequest.bearerToken(token)
  );

  const capture = captureAtSend?.();
  const evidence = capture?.active() === true ? capture : undefined;

  const outbound =
    evidence === undefined
      ? request
      : tagLookupRequest(request, evidence.correlationId, evidence.kind);

  const t0 = evidence === undefined ? null : yield* Clock.currentTimeMillis;

  const response = yield* HttpClient.execute(outbound).pipe(
    Effect.mapError(() =>
      fleetUnavailable("Mischief could not reach Rat King for the lookup")
    )
  );

  const body = yield* response.text.pipe(Effect.mapError(lookupFailed));
  const { status } = response;

  const tag =
    status === 200
      ? null
      : (Option.getOrUndefined(Schema.decodeOption(RatKingError)(body))
          ?.error ?? null);

  if (evidence !== undefined) {
    evidence.complete(param[1], {
      t0,
      t1: yield* Clock.currentTimeMillis,
      upstreamStatus: status,
      upstreamTag: tag,
    });
  }

  return status === 200
    ? body
    : yield* classifyLookupFailure(nsid, status, tag);
});

export const classifiedLookup = <A, E, R>(
  lookup: (capture: LookupCaptureAtSend | undefined) => Effect.Effect<A, E, R>,
  captureAtSend: LookupCaptureAtSend | undefined,
  fallback: Effect.Effect<A, E>
) => {
  if (captureAtSend === undefined) {
    return lookup(undefined).pipe(
      Effect.timeoutOrElse({ duration: 3000, orElse: () => fallback })
    );
  }

  return Effect.suspend(() => {
    const capture = captureAtSend();
    let publish: (() => void) | undefined;

    const observe =
      capture === undefined
        ? undefined
        : () => ({
            ...capture,
            complete: (...entry: Parameters<LookupCapture["complete"]>) => {
              publish = () => {
                capture.complete(...entry);
              };
            },
          });

    const settle = (publishEvidence?: () => void) =>
      Effect.sync(() => {
        if (publishEvidence === undefined) {
          capture?.sendFailed();
        } else {
          publishEvidence();
        }
      });

    return lookup(observe).pipe(
      Effect.result,
      Effect.timeoutOption(3000),
      Effect.flatMap(
        Option.match({
          onNone: () => settle().pipe(Effect.andThen(fallback)),
          onSome: (result) =>
            settle(publish).pipe(Effect.andThen(Effect.fromResult(result))),
        })
      )
    );
  });
};

const probeDirectory = Effect.fn("FleetAdmission.probe")(
  function* probe(env: Env, observe?: LookupCaptureAtSend) {
    const random = yield* SecureRandom.SecureRandom.use((service) =>
      service.uuidV4()
    );

    const did = `did:web:probe-${random}.pi.ratking-fleet.invalid`;

    return yield* signedQuery(env, GET_PEER, ["did", did], observe).pipe(
      Effect.match({
        onFailure: ({ code, upstreamStatus }): FleetDirectoryObservation => {
          if (code === "NotRegistered") {
            return "projected";
          }

          return upstreamStatus === undefined || upstreamStatus >= 500
            ? "retryable"
            : "unconfirmed";
        },
        onSuccess: (): FleetDirectoryObservation => "unconfirmed",
      })
    );
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Effect.provide(
    Layer.merge(FetchHttpClient.layer, SecureRandom.layerWebCrypto)
  )
);

export const probeProjectedDirectory = (env: Env, capture?: LookupCapture) =>
  classifiedLookup(
    (observe) => probeDirectory(env, observe),
    capture === undefined ? undefined : () => capture,
    Effect.succeed<FleetDirectoryObservation>("retryable")
  );

const lookupPeer = Effect.fn("FleetAdmission.lookup")(
  function* lookupPeer(
    env: Env,
    did: string,
    name: string,
    capture?: LookupCaptureAtSend
  ) {
    const route = yield* signedQuery(env, RESOLVE_NAME, ["name", name]).pipe(
      Effect.flatMap(Schema.decodeEffect(NameRoute)),
      Effect.catchTag("SchemaError", () =>
        fleetUnavailable("Rat King returned invalid name standing")
      )
    );

    if (
      route.did !== did ||
      route.name !== name ||
      route.chain.length !== 1 ||
      route.chain[0] !== name
    ) {
      return yield* fleetUnauthorized(
        "the Rat King name does not resolve directly to this DID (unknown, retired or redirected)"
      );
    }

    const document = yield* signedQuery(
      env,
      GET_PEER,
      ["did", did],
      capture
    ).pipe(
      Effect.flatMap(Schema.decodeEffect(PeerDocument)),
      Effect.flatMap(({ document: raw }) =>
        Schema.decodeEffect(PublicDocument)(raw)
      ),
      Effect.catchTag("SchemaError", () =>
        fleetUnavailable(
          "Rat King did not return a valid public DID document; private members are forbidden"
        )
      )
    );

    return document.id === did
      ? document
      : yield* fleetUnavailable(
          "Rat King's DID document id does not match the issuer"
        );
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Effect.provide(FetchHttpClient.layer)
);

export const lookupFleetPeer = (
  env: Env,
  did: string,
  name: string,
  capture?: LookupCaptureAtSend
) =>
  classifiedLookup(
    (observe) => lookupPeer(env, did, name, observe),
    capture,
    fleetUnavailable("Rat King lookup timed out")
  );
