import { Option, Schema } from "effect";

import {
  ScheduleCapability,
  SCHEDULE_CAPABILITIES,
} from "./schedule-address.js";

const DocumentCapability = Schema.Union([
  ScheduleCapability,
  Schema.Literals([
    "submitPlan",
    "inspectRun",
    "thinkStatus",
    "inspectDeskWake",
    "openApi",
  ]),
]);

export const FleetDefaults = Schema.fromJsonString(
  Schema.Struct({
    everyone: Schema.Array(DocumentCapability),
    desks: Schema.Array(Schema.Literal("armWatch")),
  })
);

export const DEFAULT_FLEET_GRANTS = JSON.stringify({
  everyone: [
    "submitPlan",
    "inspectRun",
    ...SCHEDULE_CAPABILITIES,
    "thinkStatus",
    "inspectDeskWake",
    "openApi",
  ],
  desks: ["armWatch"],
});

const DESK = /^[a-z0-9-]+\/(?:[a-z0-9-]+-)?desk[0-9]*$/u;

export const fleetGrants = (config: string | undefined, name: string) =>
  Schema.decodeOption(FleetDefaults)(
    config === undefined || config === "" ? DEFAULT_FLEET_GRANTS : config,
    {
      onExcessProperty: "error",
    }
  ).pipe(
    Option.map(
      ({ everyone, desks }) =>
        new Set<string>(DESK.test(name) ? [...everyone, ...desks] : everyone)
    )
  );
