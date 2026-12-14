import { expect, it } from "@effect/vitest";
import type { Schema } from "effect";

import {
  FLEET_SCAN_LIMIT,
  fleetCredentialRefusal,
} from "../src/fleet-credential.js";

it("refuses private JWKs with nested metadata in JSON and pretty-printed briefs", () => {
  const jwk = {
    d: "a".repeat(32),
    kty: "RSA",
    oth: [{ r: "example" }],
    x5c: ["example"],
    e: "AQAB",
    n: "example",
    extension: { purpose: 'a literal } and an escaped " quote' },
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
  const pretty = JSON.stringify(jwk, null, 2);

  for (const brief of [
    `The metadata follows: ${pretty}\nPlease review it.`,
    `Review this block:\n\`\`\`json\n${pretty}\n\`\`\``,
    `Malformed prefix {"unfinished before the actual key: ${pretty}`,
  ]) {
    expect(fleetCredentialRefusal(JSON.stringify({ docs: { brief } }))).toBe(
      refusal
    );
  }

  expect(
    fleetCredentialRefusal(
      JSON.stringify({
        docs: { brief: { kty: "RSA", metadata: { d: "a".repeat(32) } } },
      })
    )
  ).toBeNull();
});

it("shares the brace-walk budget across the submission", () => {
  const inner = { text: "x".repeat(24_000) };
  let nested: Schema.Json = inner;

  for (let depth = 0; depth < 8; depth += 1) {
    nested = { child: nested };
  }

  const brief = `Inspect this: ${JSON.stringify(nested)}`;

  const request = (count: number) =>
    JSON.stringify({
      docs: { brief: Array.from({ length: count }, () => brief) },
    });

  expect(fleetCredentialRefusal(request(1))).toBeNull();
  expect(fleetCredentialRefusal(request(6))).toBe(FLEET_SCAN_LIMIT);
});

it("scans malformed key armor with 100 KB of whitespace promptly", () => {
  const boundary = "-".repeat(5);

  const armor = [
    `${boundary}BEGIN PRIVATE KEY${boundary}`,
    " ".repeat(100_000),
    "!",
  ].join("\n");

  const start = performance.now();

  expect(
    fleetCredentialRefusal(JSON.stringify({ docs: { brief: armor } }))
  ).toBeNull();
  expect(performance.now() - start).toBeLessThan(1000);
});
