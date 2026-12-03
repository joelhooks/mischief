import { expect, it } from "@effect/vitest";
import { base64url, unbase64url } from "@rat-king/mailbox-client/auth";
import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";

import {
  SignedLookupArm,
  verifySignedLookupArm,
} from "../src/fleet-lookup-arm.js";
import {
  lookupArmBytes,
  lookupWireV1,
  tagLookupRequest,
} from "../src/fleet-lookup-wire.js";
import vector from "./fixtures/peer-lookup-arm-v1.json" with { type: "json" };

it.effect(
  "verifies Side B's independent v1 wire vector and refuses its high-S twin",
  () =>
    Effect.gen(function* sideBVector() {
      const signed = yield* Schema.decodeEffect(SignedLookupArm)(vector.signed);
      const { grant, keyId, operatorDid } = signed;

      expect(base64url(lookupArmBytes({ ...grant, keyId, operatorDid }))).toBe(
        vector.signingBytes
      );

      const key = yield* Effect.promise(
        // @effect-diagnostics-next-line asyncFunction:off -- WebCrypto key import is a Promise boundary.
        async () =>
          await crypto.subtle.importKey(
            "jwk",
            vector.publicKey,
            { name: "ECDSA", namedCurve: "P-256" },
            false,
            ["verify"]
          )
      );

      yield* TestClock.setTime(1_799_999_999_000);
      const pin = { ...grant, key, keyId, operatorDid };
      expect(yield* verifySignedLookupArm(signed, pin)).toEqual(grant);

      const highS = unbase64url(vector.highSSignature);

      const mathematicallyValid = yield* Effect.promise(
        // @effect-diagnostics-next-line asyncFunction:off -- Raw WebCrypto verifies ECDSA without an application-level low-S check.
        async () =>
          await crypto.subtle.verify(
            { name: "ECDSA", hash: "SHA-256" },
            key,
            highS,
            new Uint8Array(lookupArmBytes({ ...grant, keyId, operatorDid }))
          )
      );

      expect(mathematicallyValid).toBe(true);

      const refused = yield* Effect.flip(
        verifySignedLookupArm(
          { ...signed, signature: vector.highSSignature },
          pin
        )
      );

      expect(refused._tag).toBe("LookupArmRefused");
    })
);

it("uses the Side B vector's exact header names and kinds", () => {
  expect(lookupWireV1.correlationHeader).toBe(vector.headers.correlation);
  expect(lookupWireV1.kindHeader).toBe(vector.headers.kind);

  const { correlationId } = vector.signed.grant;

  const requests = (["freshProbe", "fixedFixture"] as const).map((kind) =>
    tagLookupRequest(
      HttpClientRequest.get("https://example.invalid"),
      correlationId,
      kind
    )
  );

  expect(
    requests.map(({ headers }) => headers[vector.headers.correlation])
  ).toEqual([correlationId, correlationId]);
  expect(requests.map(({ headers }) => headers[vector.headers.kind])).toEqual(
    vector.kinds
  );
});
