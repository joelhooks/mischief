import { Option, Schema } from "effect";

import { RatKingName } from "../plans/schema.js";

interface ReservedName {
  readonly aliases?: readonly string[];
  readonly did: string;
}

export const RESERVED_FLEET_NAMES = {
  "claude-bridge-owner": {
    did: "did:web:claude-bridge-owner.muster.ratking-fleet.invalid",
  },
  "cliproxy-owner": {
    did: "did:web:cliproxy-owner.muster.ratking-fleet.invalid",
  },
  "joel-iphone": {
    aliases: ["joel-phone"],
    did: "did:web:joel-iphone.ratking-fleet.invalid",
  },
  operator: {
    aliases: ["ship"],
    did: "did:web:operator.ratking-fleet.invalid",
  },
  "pennywise-owner": {
    aliases: ["servo"],
    did: "did:web:pennywise-owner.ratking-fleet.invalid",
  },
  "rubicon-fitness-owner": {
    aliases: ["titan"],
    did: "did:web:rubicon-fitness-owner.muster.ratking-fleet.invalid",
  },
  switchboard: {
    aliases: ["ernestine"],
    did: "did:web:switchboard.ratking-fleet.invalid",
  },
} as const satisfies Readonly<Record<string, ReservedName>>;

export const reservedFleetNames: readonly (readonly [string, ReservedName])[] =
  Object.entries(RESERVED_FLEET_NAMES);

export const reservedAlias = (name: string) =>
  reservedFleetNames.find(
    ([, entry]) => entry.aliases?.includes(name) === true
  )?.[0] ?? name;

const FLEET_DID_PREFIX = "did:web:";

const FLEET_DID_SUFFIX = ".pi.ratking-fleet.invalid";

const LEGACY_DID_SUFFIX = ".ratking-fleet.invalid";

const isRatKingName = Schema.is(RatKingName);

const between = (did: string, suffix: string) =>
  did.startsWith(FLEET_DID_PREFIX) &&
  did.endsWith(suffix) &&
  did.length > FLEET_DID_PREFIX.length + suffix.length
    ? Option.some(
        did.slice(FLEET_DID_PREFIX.length, did.length - suffix.length)
      )
    : Option.none<string>();

export const templateNameOf = (did: string): Option.Option<string> =>
  Option.map(between(did, FLEET_DID_SUFFIX), (name) => name.replace(".", "/"));

const reservedKeyOf = (did: string) =>
  Option.fromUndefinedOr(
    reservedFleetNames.find(([, entry]) => entry.did === did)?.[0]
  );

const legacyNameOf = (did: string) =>
  Option.filter(between(did, LEGACY_DID_SUFFIX), (name) => !name.includes("."));

export const callerName = (did: string): Option.Option<string> =>
  Option.orElse(reservedKeyOf(did), () =>
    Option.filter(
      Option.orElse(templateNameOf(did), () => legacyNameOf(did)),
      isRatKingName
    )
  );

export const fleetNameOf = (did: string): Option.Option<string> =>
  Option.orElse(reservedKeyOf(did), () =>
    Option.filter(
      callerName(did),
      (candidate) =>
        reservedAlias(candidate) === candidate &&
        !reservedFleetNames.some(([key]) => key === candidate)
    )
  );

export const canonicalSender = (name: string) => {
  const normalized = name.toLowerCase().replace(/\/$/u, "");

  return reservedAlias(
    Option.getOrElse(fleetNameOf(normalized), () => normalized)
  );
};
