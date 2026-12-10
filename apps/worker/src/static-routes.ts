import {
  peonCapabilityNames,
  runCapabilities,
  thinkingCapabilities,
  watchCapabilityNames,
} from "@mischief/core";

import { inspectDeskWake } from "./desk-wake-contract.js";
import { SCHEDULE_CAPABILITIES } from "./schedule-address.js";

export const openApi = { name: "openApi", path: "/openapi.json" } as const;

const capabilityNames = (
  capabilities: readonly { readonly contract: { readonly name: string } }[]
) => capabilities.map(({ contract }) => contract.name);

const groups = {
  deskWake: [inspectDeskWake.name],
  openApi: [openApi.name],
  peon: peonCapabilityNames,
  run: capabilityNames(runCapabilities),
  schedule: SCHEDULE_CAPABILITIES,
  thinking: capabilityNames(thinkingCapabilities),
  watch: watchCapabilityNames,
} as const;

export const staticRoutes: ReadonlyMap<string, string> = new Map(
  Object.entries(groups).flatMap(([group, names]) =>
    Array.from(names, (name): readonly [string, string] => [name, group])
  )
);
