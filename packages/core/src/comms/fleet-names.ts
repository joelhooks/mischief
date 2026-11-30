import { Option } from "effect";

import { callerName } from "./mail-reach.js";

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

export const canonicalName = (name: string) => {
  const normalized = name.toLowerCase().replace(/\/$/u, "");
  const did = reservedFleetNames.find(([, entry]) => entry.did === normalized);

  const fleetName =
    did?.[0] ?? Option.getOrElse(callerName(normalized), () => normalized);

  return (
    reservedFleetNames.find(
      ([, entry]) => entry.aliases?.includes(fleetName) === true
    )?.[0] ?? fleetName
  );
};
