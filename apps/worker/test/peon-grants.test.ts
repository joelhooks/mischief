import { expect, it } from "@effect/vitest";

import { peonGranted } from "../src/peon-grants.js";

const owner = "did:web:owner.example.invalid";

const other = "did:web:other.example.invalid";

it.each([owner, other])(
  "an unknown grant for %s leaves known grants intact",
  (desk) => {
    const grants = JSON.stringify({
      [owner]: ["inspectPeon", ...(desk === owner ? ["futurePeon"] : [])],
      [other]: ["armWatch", ...(desk === other ? ["futurePeon"] : [])],
    });

    expect(peonGranted(grants, owner, "inspectPeon")).toBe(true);
    expect(peonGranted(grants, owner, "tailPeon")).toBe(true);
    expect(peonGranted(grants, owner, "readPeonBundle")).toBe(false);
    expect(peonGranted(grants, other, "armWatch")).toBe(true);
    expect(peonGranted(grants, desk, "futurePeon")).toBe(false);
  }
);

it("unknown names alone authorize neither themselves nor known calls", () => {
  const grants = JSON.stringify({ [owner]: ["futurePeon"] });

  expect(peonGranted(grants, owner, "futurePeon")).toBe(false);
  expect(peonGranted(grants, owner, "promptPeon")).toBe(false);
});

it.each([
  `{"${owner}":["promptPeon"]`,
  JSON.stringify({ [owner]: ["promptPeon"], [other]: [false] }),
  JSON.stringify({ [owner]: ["promptPeon"], [other]: "armWatch" }),
  JSON.stringify({ [owner]: "promptPeon" }),
  "null",
])("invalid grant configuration %s denies every caller", (grants) => {
  expect(peonGranted(grants, owner, "promptPeon")).toBe(false);
  expect(peonGranted(grants, other, "armWatch")).toBe(false);
});
