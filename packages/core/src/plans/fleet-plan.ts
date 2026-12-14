import { Option, Schema } from "effect";
import { absurd } from "effect/Function";

import { stepsOf } from "./doc-refs.js";
import { initialPlanInput, PlanSchema, strict } from "./schema.js";
import type { AgentConfig, Step } from "./schema.js";

const usesHost = (agent: AgentConfig | undefined) =>
  agent !== undefined &&
  (agent.workspace !== undefined ||
    (agent.tools?.length ?? 0) > 0 ||
    (agent.skills?.length ?? 0) > 0 ||
    (agent.extensions?.length ?? 0) > 0);

const needsDesk = (step: Step): boolean => {
  switch (step.kind) {
    case "think": {
      return (
        usesHost(step.agent) ||
        step.ephemeral !== undefined ||
        step.post !== undefined
      );
    }

    case "call":
    case "sketch": {
      return true;
    }

    case "ask":
    case "ask-joel":
    case "judge":
    case "parallel":
    case "switch": {
      return false;
    }

    default: {
      return absurd(step);
    }
  }
};

export const fleetPlanNeedsDesk = (input: Schema.Json) =>
  Schema.decodeUnknownOption(
    PlanSchema,
    strict
  )(initialPlanInput(input)).pipe(
    Option.map(
      (plan) =>
        usesHost(plan.defaults.agent) ||
        stepsOf(plan.machine.states).some(({ step }) => needsDesk(step))
    )
  );
