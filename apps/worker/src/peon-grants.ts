import { peonCapabilityNames } from "@mischief/core";
import { Option, Schema } from "effect";

const decodeGrants = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Array(Schema.String))
  )
);

export const peonGranted = (
  grants: string | undefined,
  owner: string,
  capability: string
) =>
  peonCapabilityNames.has(capability) &&
  Option.exists(decodeGrants(grants ?? "{}"), (value) => {
    const granted = Object.hasOwn(value, owner) ? value[owner] : undefined;

    return (
      granted?.includes(capability) === true ||
      (capability === "tailPeon" && granted?.includes("inspectPeon") === true)
    );
  });
