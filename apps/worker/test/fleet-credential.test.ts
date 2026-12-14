import { expect, it } from "@effect/vitest";
import type { Schema } from "effect";

import { MAX_FLEET_BODY_BYTES } from "../src/fleet-body.js";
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
      docs: {
        brief: Array.from(
          { length: count },
          (_, index) => `${brief} (${index})`
        ),
      },
    });

  expect(fleetCredentialRefusal(request(1))).toBeNull();
  expect(fleetCredentialRefusal(request(6))).toBe(FLEET_SCAN_LIMIT);
  expect(
    fleetCredentialRefusal(
      JSON.stringify({
        docs: { brief: Array.from({ length: 6 }, () => brief) },
      })
    )
  ).toBeNull();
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

it("detects ordinary key armor and refuses paired armor beyond its parser bounds", () => {
  const boundary = "-".repeat(5);
  const label = "RSA PRIVATE KEY";

  const body = (headers: readonly string[], encoded: string) =>
    JSON.stringify({
      docs: {
        brief: [
          `${boundary}BEGIN ${label}${boundary}`,
          ...headers,
          encoded,
          `${boundary}END ${label}${boundary}`,
        ].join("\n"),
      },
    });

  expect(fleetCredentialRefusal(body(["Meta: note"], "A".repeat(64)))).toBe(
    "this brief carries a credential; pass its secret-store name instead"
  );
  expect(
    fleetCredentialRefusal(body([`Meta: ${"x".repeat(513)}`], "A".repeat(64)))
  ).toBe(FLEET_SCAN_LIMIT);
  expect(
    fleetCredentialRefusal(
      body(
        Array.from({ length: 17 }, () => "Meta: note"),
        "A".repeat(64)
      )
    )
  ).toBe(FLEET_SCAN_LIMIT);
  expect(
    fleetCredentialRefusal(body([], `${" ".repeat(32)}${"A".repeat(64)}`))
  ).toBe(FLEET_SCAN_LIMIT);
  expect(fleetCredentialRefusal(body([], "A".repeat(16_385)))).toBe(
    FLEET_SCAN_LIMIT
  );
});

const encode = (text: string) => JSON.stringify({ docs: { brief: text } });

it("bounds over-width armor below the candidate cap in an exact 1 MiB submission", () => {
  const boundary = "-".repeat(5);
  const label = `${"RSA ".repeat(32)}PRIVATE KEY`;

  const candidate = [
    `${boundary}BEGIN ${label}${boundary}`,
    " ".repeat(3072),
    `${boundary}END ${label}${boundary}`,
    "",
  ].join("\n");

  const brief = candidate.repeat(255);

  const body = encode(
    brief.padEnd(
      brief.length + MAX_FLEET_BODY_BYTES - encode(brief).length,
      " "
    )
  );

  expect(new TextEncoder().encode(body).byteLength).toBe(MAX_FLEET_BODY_BYTES);

  const start = performance.now();

  expect(fleetCredentialRefusal(body)).toBe(FLEET_SCAN_LIMIT);
  expect(performance.now() - start).toBeLessThan(500);
});

it("refuses a submission with almost 1 MiB of BEGIN markers promptly", () => {
  const boundary = "-".repeat(5);
  const marker = `${boundary}BEGIN RSA PRIVATE KEY${boundary}\n`;
  const brief = marker.repeat(Math.floor(1_000_000 / marker.length));
  const body = JSON.stringify({ docs: { brief } });
  const start = performance.now();

  expect(fleetCredentialRefusal(body)).toBe(FLEET_SCAN_LIMIT);
  expect(performance.now() - start).toBeLessThan(500);
});
