import { Identity } from "@rat-king/mailbox-client";
import {
  base64url,
  DidResolver,
  Document,
  lowS,
  staticResolver,
  unbase64url,
  verify,
} from "@rat-king/mailbox-client/auth";
import { Clock, Effect, Option, Schema } from "effect";

import {
  LookupArmSchema,
  LookupIssuerCommit,
} from "./fleet-lookup-evidence.js";
import { lookupArmBytes, lookupWireV1 } from "./fleet-lookup-wire.js";
import type { Env } from "./plan-run-object.js";

export const LOOKUP_OPERATOR_DID = "did:web:operator.ratking-fleet.invalid";

const LOOKUP_OPERATOR_KEY = `${LOOKUP_OPERATOR_DID}#atproto`;

export const SignedLookupArm = Schema.Struct({
  grant: LookupArmSchema,
  keyId: Schema.String,
  operatorDid: Schema.String,
  signature: lookupWireV1.signature,
});

export interface LookupArmPin {
  readonly correlationId: string;
  readonly issuerCommit: string;
  readonly key: CryptoKey;
  readonly keyId: string;
  readonly operatorDid: string;
  readonly serviceDid: string;
}

export class LookupArmRefused extends Schema.TaggedError<LookupArmRefused>()(
  "LookupArmRefused",
  { reason: Schema.String }
) {}

const lookupArmRefused = () =>
  new LookupArmRefused({
    reason:
      "The arm must match the prepared ID, Mischief signing DID, pinned Issuer and operator key, and expire within 30 minutes. Install a matching Rat King arm and retry activation.",
  });

export const verifySignedLookupArm = Effect.fn("FleetEvidence.verifyArm")(
  function* verifyArm(input: typeof SignedLookupArm.Type, pin: LookupArmPin) {
    const { grant, keyId, operatorDid, signature } = input;
    const now = yield* Clock.currentTimeMillis;

    if (
      grant.correlationId !== pin.correlationId ||
      grant.serviceDid !== pin.serviceDid ||
      grant.issuerCommit !== pin.issuerCommit ||
      operatorDid !== pin.operatorDid ||
      keyId !== pin.keyId ||
      grant.expiresAt <= now ||
      grant.expiresAt - now > lookupWireV1.armLifetimeMillis
    ) {
      return yield* lookupArmRefused();
    }

    const raw = unbase64url(signature);

    const authentic =
      base64url(raw) === signature &&
      lowS(raw) &&
      (yield* verify(
        pin.key,
        lookupArmBytes({ ...grant, keyId, operatorDid }),
        raw
      ).pipe(Effect.mapError(lookupArmRefused)));

    return authentic && grant.expiresAt > (yield* Clock.currentTimeMillis)
      ? grant
      : yield* lookupArmRefused();
  }
);

export interface LookupEvidenceEnv extends Env {
  readonly MISCHIEF_ARM_OPERATOR?: string;
  readonly MISCHIEF_LOOKUP_ISSUER_COMMIT?: string;
  readonly MISCHIEF_LOOKUP_OPERATOR_DOCUMENT?: string;
}

const IdentityJson = Schema.fromJsonString(Identity);

const OperatorDocumentJson = Schema.fromJsonString(Document);

export const lookupOperatorDocuments = (env: LookupEvidenceEnv) => {
  const parsed = Schema.decodeUnknownOption(OperatorDocumentJson)(
    env.MISCHIEF_LOOKUP_OPERATOR_DOCUMENT
  );

  if (Option.isNone(parsed)) {
    return [];
  }

  const document = parsed.value;

  if (
    document.id !== LOOKUP_OPERATOR_DID ||
    !document.authentication.includes(LOOKUP_OPERATOR_KEY) ||
    document.verificationMethod.filter(({ id }) => id === LOOKUP_OPERATOR_KEY)
      .length !== 1 ||
    !document.verificationMethod.some(
      ({ id, controller }) =>
        id === LOOKUP_OPERATOR_KEY && controller === LOOKUP_OPERATOR_DID
    )
  ) {
    return [];
  }

  return [{ ...document, authentication: [LOOKUP_OPERATOR_KEY] }];
};

export const lookupOperatorConfig = (env: LookupEvidenceEnv) => {
  const operator = env.MISCHIEF_ARM_OPERATOR?.trim();

  if (
    operator !== undefined &&
    operator !== "" &&
    operator !== LOOKUP_OPERATOR_DID
  ) {
    return { error: "LookupEvidenceWrongOperator" } as const;
  }

  const issuer = Schema.decodeUnknownOption(LookupIssuerCommit)(
    env.MISCHIEF_LOOKUP_ISSUER_COMMIT
  );

  const identity = Schema.decodeUnknownOption(IdentityJson)(
    env.MISCHIEF_IDENTITY
  );

  if (
    operator !== LOOKUP_OPERATOR_DID ||
    Option.isNone(issuer) ||
    Option.isNone(identity)
  ) {
    return { error: "LookupEvidenceNotConfigured" } as const;
  }

  return {
    issuerCommit: issuer.value,
    keyId: LOOKUP_OPERATOR_KEY,
    operatorDid: operator,
    serviceDid: identity.value.did,
  };
};

export const lookupEvidenceConfigured = (env: LookupEvidenceEnv) =>
  !("error" in lookupOperatorConfig(env)) &&
  lookupOperatorDocuments(env).length === 1;

export const verifyLookupArm = Effect.fn("FleetEvidence.activate")(
  function* verifyLookupArm(
    env: LookupEvidenceEnv,
    correlationId: string,
    input: typeof SignedLookupArm.Type
  ) {
    const pin = lookupOperatorConfig(env);

    if ("error" in pin) {
      return yield* lookupArmRefused();
    }

    const key = yield* DidResolver.use((resolver) =>
      resolver.resolve(pin.operatorDid, pin.keyId, "authentication")
    ).pipe(
      Effect.provide(staticResolver(lookupOperatorDocuments(env))),
      Effect.mapError(lookupArmRefused)
    );

    return yield* verifySignedLookupArm(input, { ...pin, correlationId, key });
  }
);
