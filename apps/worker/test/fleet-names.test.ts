import { expect, it } from "@effect/vitest";
import {
  callerName,
  callerReach,
  fleetNameOf,
  RatKingName,
  reachName,
} from "@mischief/core";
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

const FLEET_TEMPLATE_DID = (agent: string) =>
  `did:web:${agent}.pi.ratking-fleet.invalid`;

const previousNameFor = (did: string): Option.Option<string> => {
  const reserved = Object.entries(RESERVED).find(
    ([, entry]) => entry.did === did
  );

  if (reserved !== undefined) {
    return Option.some(reserved[0]);
  }

  const prefix = "did:web:";
  const suffix = ".pi.ratking-fleet.invalid";

  if (
    !did.startsWith(prefix) ||
    !did.endsWith(suffix) ||
    did.length <= prefix.length + suffix.length
  ) {
    return Option.none();
  }

  const name = did
    .slice(prefix.length, did.length - suffix.length)
    .replace(".", "/");

  return Option.filter(Option.some(name), (candidate) =>
    Option.contains(didFor(candidate), did)
  );
};

const didForms = (candidate: string) => [
  FLEET_TEMPLATE_DID(candidate.replace("/", ".")),
  FLEET_TEMPLATE_DID(candidate),
  `did:web:${candidate}.ratking-fleet.invalid`,
  `did:web:${candidate}.muster.ratking-fleet.invalid`,
  Option.getOrElse(didFor(candidate), () => candidate),
];

it.prop(
  "the Postbox names exactly the DIDs it named before, for every name its mailbox accepts and every DID form",
  { candidate: Arbitrary.schema(identityPool) },
  ({ candidate }) => {
    for (const did of didForms(candidate)) {
      expect(nameFor(did), did).toStrictEqual(previousNameFor(did));
    }
  },
  { arbitrary: { runs: 2000 } }
);

it("one DID to name mapping: callerName and fleetNameOf agree on legacy, template and reserved DIDs", () => {
  const cases: readonly (readonly [string, string | undefined])[] = [
    ["did:web:desk-beta.ratking-fleet.invalid", "desk-beta"],
    ["did:web:desk.beta.pi.ratking-fleet.invalid", "desk/beta"],
    ["did:web:solo.pi.ratking-fleet.invalid", "solo"],
    ["did:web:operator.ratking-fleet.invalid", "operator"],
    ["did:web:cliproxy-owner.muster.ratking-fleet.invalid", "cliproxy-owner"],
    ["did:web:desk.beta.ratking-fleet.invalid", undefined],
    ["did:web:Desk.pi.ratking-fleet.invalid", undefined],
  ];

  for (const [did, name] of cases) {
    expect(Option.getOrUndefined(callerName(did)), did).toBe(name);
    expect(Option.getOrUndefined(fleetNameOf(did)), did).toBe(name);
  }

  expect(
    Option.getOrUndefined(callerName("did:web:ship.pi.ratking-fleet.invalid"))
  ).toBe("ship");
  expect(
    Option.isNone(fleetNameOf("did:web:ship.pi.ratking-fleet.invalid"))
  ).toBe(true);
});

const RESERVED_REACH_DIDS = [
  "did:web:cliproxy-owner.muster.ratking-fleet.invalid",
  "did:web:claude-bridge-owner.muster.ratking-fleet.invalid",
  "did:web:rubicon-fitness-owner.muster.ratking-fleet.invalid",
  "did:web:operator.ratking-fleet.invalid",
  "did:web:ship.ratking-fleet.invalid",
];

const previousReachName = (did: string) => {
  const scoped =
    /^did:web:(?<project>[a-z0-9-]+)\.(?<desk>[a-z0-9_-]+)\.pi\.ratking-fleet\.invalid$/u.exec(
      did
    );

  const bare =
    /^did:web:(?<name>[a-z0-9_-]+)(?:\.pi)?\.ratking-fleet\.invalid$/u.exec(
      did
    );

  const name =
    scoped === null
      ? bare?.groups?.name
      : `${scoped.groups?.project}/${scoped.groups?.desk}`;

  return Option.flatMap(
    Option.fromNullishOr(name),
    Schema.decodeUnknownOption(RatKingName)
  );
};

const reachDidForms = (candidate: string) => [
  `did:web:${candidate.replace("/", ".")}.pi.ratking-fleet.invalid`,
  `did:web:${candidate}.pi.ratking-fleet.invalid`,
  `did:web:${candidate}.ratking-fleet.invalid`,
  `did:web:${candidate}.muster.ratking-fleet.invalid`,
  `did:web:${candidate.replace("/", ".")}.ratking-fleet.invalid`,
  candidate,
];

it.prop(
  "callerReach accepts exactly the caller DIDs it accepted before the shared DID mapping existed",
  { candidate: Arbitrary.schema(AgentName) },
  ({ candidate }) => {
    for (const did of [...reachDidForms(candidate), ...RESERVED_REACH_DIDS]) {
      expect(reachName(did), did).toStrictEqual(previousReachName(did));
      expect(callerReach(did).names, did).toStrictEqual(
        Option.match(previousReachName(did), {
          onNone: () => [],
          onSome: (name) => [name],
        })
      );
    }
  },
  { arbitrary: { runs: 1500 } }
);
