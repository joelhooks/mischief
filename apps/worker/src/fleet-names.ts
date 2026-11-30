import { canonicalName, reservedFleetNames } from "@mischief/core";
import { AgentName } from "@rat-king/mailbox-client";
import { Option, Schema } from "effect";

export {
  canonicalName,
  RESERVED_FLEET_NAMES as RESERVED,
} from "@mischief/core";

export const FLEET_TEMPLATE = "did:web:{agent}.pi.ratking-fleet.invalid";

const isName = Schema.is(AgentName);

export const didFor = (name: string): Option.Option<string> => {
  if (!isName(name)) {
    return Option.none();
  }

  return Option.some(
    reservedFleetNames.find(([key]) => key === canonicalName(name))?.[1].did ??
      FLEET_TEMPLATE.replace("{agent}", name.replace("/", "."))
  );
};

export const nameFor = (did: string): Option.Option<string> => {
  const fixed = reservedFleetNames.find(([, entry]) => entry.did === did);

  if (fixed !== undefined) {
    return Option.some(fixed[0]);
  }

  const [prefix = "", suffix = ""] = FLEET_TEMPLATE.split("{agent}");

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
