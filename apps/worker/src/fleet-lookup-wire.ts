import { Schema } from "effect";
import { HttpClientRequest } from "effect/http";

export const lookupWireV1 = {
  armLifetimeMillis: 30 * 60 * 1000,
  correlationHeader: "x-ratking-lookup-correlation",
  expiryUnit: "unix-epoch-milliseconds",
  kindHeader: "x-ratking-lookup-kind",
  preamble: "ratking.peer-lookup-arm.v1\n",
  signature: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{86}$/u)),
  signatureEncoding: "unpadded-base64url-raw-low-S-ES256-r||s",
  signingFields: [
    "operatorDid",
    "keyId",
    "correlationId",
    "serviceDid",
    "expiresAt",
    "issuerCommit",
  ],
} as const;

export const lookupArmBytes = (
  fields: Readonly<
    Record<(typeof lookupWireV1.signingFields)[number], string | number>
  >
) =>
  new TextEncoder().encode(
    `${lookupWireV1.preamble}${JSON.stringify(lookupWireV1.signingFields.map((name) => fields[name]))}`
  );

export const tagLookupRequest = (
  request: HttpClientRequest.HttpClientRequest,
  correlationId: string,
  kind: "freshProbe" | "fixedFixture"
) =>
  HttpClientRequest.setHeaders(request, {
    [lookupWireV1.correlationHeader]: correlationId,
    [lookupWireV1.kindHeader]: kind,
  });
