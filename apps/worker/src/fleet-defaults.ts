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
    "answerRun",
    "abortRun",
    "resumeRun",
    "reviseRun",
    "thinkStatus",
    "inspectDeskWake",
    "openApi",
  ]),
]);

export const FleetDefaults = Schema.fromJsonString(
  Schema.Struct({
    everyone: Schema.Array(DocumentCapability),
    desks: Schema.Array(
      Schema.Literals([
        "armWatch",
        "listWatches",
        "inspectWatch",
        "cancelWatch",
        "completeWatch",
      ])
    ),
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

export const DEFAULT_ADMISSION_RESERVED_NAMES =
  "claude-bridge-owner,cliproxy-owner,joel-iphone,mailbox,operator,pennywise-owner,rubicon-fitness-owner,servo,ship,switchboard,titan";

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
