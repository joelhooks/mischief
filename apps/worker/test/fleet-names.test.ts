import { expect, it } from "@effect/vitest";
import { AgentName } from "@rat-king/mailbox-client";
import { Option, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import {
  RESERVED,
  canonicalSender,
  reservedAlias,
  didFor,
  nameFor,
} from "../src/fleet-names.js";

const reservedNames = Object.entries(RESERVED).flatMap(([key, entry]) => [
  key,
  ...("aliases" in entry ? entry.aliases : []),
]);

it("names the fleet as every Pi does: pi-durable/desk, servo and switchboard", () => {
  expect(didFor("pi-durable/desk")).toStrictEqual(
    Option.some("did:web:pi-durable.desk.pi.ratking-fleet.invalid")
  );
  expect(didFor("mischief/worker")).toStrictEqual(
    Option.some("did:web:mischief.worker.pi.ratking-fleet.invalid")
  );
  expect(didFor("servo")).toStrictEqual(
    Option.some("did:web:pennywise-owner.ratking-fleet.invalid")
  );
  expect(
    nameFor("did:web:pennywise-owner.ratking-fleet.invalid")
  ).toStrictEqual(Option.some("pennywise-owner"));
  expect(
    nameFor("did:web:agent-graph.desk.pi.ratking-fleet.invalid")
  ).toStrictEqual(Option.some("agent-graph/desk"));
  expect(didFor("Not A Name")).toStrictEqual(Option.none());
  expect(nameFor("did:web:Not_A.Name.pi.ratking-fleet.invalid")).toStrictEqual(
    Option.none()
  );
  expect(nameFor("did:web:mailbox.ratking-fleet.invalid")).toStrictEqual(
    Option.none()
  );
});

it.prop(
  "a reply's sender DID names exactly the canonical name it was sent to",
  {
    candidate: Arbitrary.schema(
      Schema.Union([AgentName, Schema.Literals(reservedNames)])
    ),
  },
  ({ candidate }) => {
    const did = didFor(candidate);

    expect(Option.isSome(did)).toBe(true);
    expect(did.pipe(Option.flatMap(nameFor))).toStrictEqual(
      Option.some(reservedAlias(candidate))
    );
  },
  { arbitrary: { runs: 2000 } }
);

it("the mailroom's alias mapping stays alias-only: a DID, a different case or a trailing slash is not a name it resolves", () => {
  expect(reservedAlias("ship")).toBe("operator");
  expect(reservedAlias("DESK/ALPHA")).toBe("DESK/ALPHA");
  expect(reservedAlias("desk/alpha/")).toBe("desk/alpha/");
  expect(reservedAlias("did:web:operator.ratking-fleet.invalid")).toBe(
    "did:web:operator.ratking-fleet.invalid"
  );
  expect(didFor("did:web:desk.alpha.pi.ratking-fleet.invalid")).toStrictEqual(
    Option.none()
  );
  expect(didFor("DESK/ALPHA")).toStrictEqual(Option.none());
  expect(didFor("desk/alpha/")).toStrictEqual(Option.none());
  expect(didFor("ship")).toStrictEqual(Option.some(RESERVED.operator.did));
});

const spellings = (name: string) => {
  const did = didFor(name);

  return [
    name,
    name.toUpperCase(),
    `${name}/`,
    ...Option.toArray(did),
    ...Option.toArray(did).map((value) => value.toUpperCase()),
  ];
};

const identityPool = Schema.Union([
  AgentName,
  Schema.Literals(reservedNames),
  Schema.Literals(["desk/alpha", "desk/beta", "ship/desk", "operator/desk"]),
]);

it.prop(
  "two distinct fleet identities never canonicalise to the same sender, and every spelling of one identity does",
  {
    first: Arbitrary.schema(identityPool),
    second: Arbitrary.schema(identityPool),
  },
  ({ first, second }) => {
    const sameIdentity = reservedAlias(first) === reservedAlias(second);

    for (const left of spellings(first)) {
      expect(canonicalSender(left)).toBe(canonicalSender(first));

      for (const right of spellings(second)) {
        expect(canonicalSender(left) === canonicalSender(right)).toBe(
          sameIdentity
        );
      }
    }
  },
  { arbitrary: { runs: 1500 } }
);

it("identities that look alike stay apart", () => {
  const distinct = [
    "operator",
    "desk/alpha",
    "desk/beta",
    "did:web:desk.alpha.pi.ratking-fleet.invalid#x",
    "did:web:ship.pi.ratking-fleet.invalid",
    "did:web:ship.ratking-fleet.invalid",
    "did:web:desk.alpha.ratking-fleet.invalid",
    "did:web:operator.pi.ratking-fleet.invalid",
    "desk//",
    "desk/alpha//",
    "did:web:cliproxy-owner.ratking-fleet.invalid",
  ];

  const names = distinct.map(canonicalSender);

  expect(names.slice(0, 3)).toStrictEqual([
    "operator",
    "desk/alpha",
    "desk/beta",
  ]);
  expect(canonicalSender("did:web:ship.pi.ratking-fleet.invalid")).not.toBe(
    "operator"
  );
  expect(canonicalSender("did:web:operator.pi.ratking-fleet.invalid")).not.toBe(
    "operator"
  );
  expect(canonicalSender("did:web:ship.ratking-fleet.invalid")).not.toBe(
    "operator"
  );
  expect(canonicalSender("desk//")).not.toBe("desk");
  expect(canonicalSender("desk/alpha//")).not.toBe("desk/alpha");
  expect(canonicalSender("did:web:desk.alpha.ratking-fleet.invalid")).not.toBe(
    "desk/alpha"
  );
});

it.prop(
  "core's DID to name mapping and the Postbox's agree on every identity the Postbox can issue",
  { candidate: Arbitrary.schema(identityPool) },
  ({ candidate }) => {
    const did = Option.getOrThrow(didFor(candidate));

    expect(nameFor(did)).toStrictEqual(Option.some(reservedAlias(candidate)));
    expect(canonicalSender(did)).toBe(reservedAlias(candidate));
  },
  { arbitrary: { runs: 1000 } }
);
