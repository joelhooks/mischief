import {
  reservedAlias,
  reservedFleetNames,
  templateNameOf,
} from "@mischief/core";
import { AgentName } from "@rat-king/mailbox-client";
import { Option, Schema } from "effect";

export {
  canonicalSender,
  reservedAlias,
  RESERVED_FLEET_NAMES as RESERVED,
} from "@mischief/core";

export const FLEET_TEMPLATE = "did:web:{agent}.pi.ratking-fleet.invalid";

const isName = Schema.is(AgentName);

export const didFor = (name: string): Option.Option<string> => {
  if (!isName(name)) {
    return Option.none();
  }

  return Option.some(
    reservedFleetNames.find(([key]) => key === reservedAlias(name))?.[1].did ??
      FLEET_TEMPLATE.replace("{agent}", name.replace("/", "."))
  );
};

export const nameFor = (did: string): Option.Option<string> =>
  Option.orElse(
    Option.fromUndefinedOr(
      reservedFleetNames.find(([, entry]) => entry.did === did)?.[0]
    ),
    () =>
      Option.filter(templateNameOf(did), (candidate) =>
        Option.contains(didFor(candidate), did)
      )
  );
