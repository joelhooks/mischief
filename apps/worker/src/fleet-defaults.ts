import { Option, Schema } from "effect";

const PEON_RUN_CAPABILITIES = [
  "submitPlan",
  "inspectRun",
  "abortRun",
  "readRun",
] as const;

const FleetCapability = Schema.Literals(PEON_RUN_CAPABILITIES);

const fleetDefaults = <Name extends string>(capability: Schema.Codec<Name>) =>
  Schema.fromJsonString(
    Schema.Struct({
      everyone: Schema.Array(capability),
      desks: Schema.Array(capability),
    })
  );

export const FleetDefaults = fleetDefaults(FleetCapability);

const RuntimeFleetDefaults = fleetDefaults(Schema.String);

const isFleetCapability = Schema.is(FleetCapability);

export const DEFAULT_FLEET_GRANTS = JSON.stringify({
  everyone: PEON_RUN_CAPABILITIES,
  desks: [],
});

export const DEFAULT_ADMISSION_RESERVED_NAMES =
  "claude-bridge-owner,cliproxy-owner,joel-iphone,mailbox,operator,pennywise-owner,rubicon-fitness-owner,servo,ship,switchboard,titan";

const DESK = /^[a-z0-9-]+\/(?:[a-z0-9-]+-)?desk[0-9]*$/u;

export const fleetGrants = (config: string | undefined, name: string) =>
  Schema.decodeOption(RuntimeFleetDefaults)(
    config === undefined || config === "" ? DEFAULT_FLEET_GRANTS : config,
    {
      onExcessProperty: "error",
    }
  ).pipe(
    Option.map(
      ({ everyone, desks }) =>
        new Set<string>(
          (DESK.test(name) ? [...everyone, ...desks] : everyone).filter(
            isFleetCapability
          )
        )
    )
  );
