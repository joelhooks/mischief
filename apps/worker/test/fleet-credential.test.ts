import { expect, it } from "@effect/vitest";

import { fleetCredentialRefusal } from "../src/fleet-credential.js";

it("refuses private JWKs with nested metadata in JSON and pretty-printed briefs", () => {
  const jwk = {
    d: "a".repeat(32),
    kty: "RSA",
    oth: [{ r: "example" }],
    x5c: ["example"],
    extension: { purpose: "example" },
  };

  const refusal =
    "this brief carries a credential; pass its secret-store name instead";

  expect(
    fleetCredentialRefusal(JSON.stringify({ event: { data: [jwk] } }))
  ).toBe(refusal);
  expect(
    fleetCredentialRefusal(
      JSON.stringify({ docs: { brief: JSON.stringify(jwk, null, 2) } })
    )
  ).toBe(refusal);
  expect(
    fleetCredentialRefusal(
      JSON.stringify({
        docs: { brief: { kty: "RSA", metadata: { d: "a".repeat(32) } } },
      })
    )
  ).toBeUndefined();
});
