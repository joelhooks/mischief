import { fleetPlanNeedsDesk } from "@mischief/core";
import { Option, Schema } from "effect";

const SubmissionPlan = Schema.fromJsonString(
  Schema.Struct({ plan: Schema.Json })
);

export const SANDBOX_TEMPLATE_REASON =
  "sandbox templates are desk-only until the sandbox fence review; ask your desk";

const sandboxTemplateRefusal = () =>
  Response.json(
    {
      error: "SandboxTemplatesDeskOnly",
      message: SANDBOX_TEMPLATE_REASON,
    },
    { status: 403 }
  );

export const fleetPlanRefusal = (body: string) =>
  Schema.decodeOption(SubmissionPlan)(body).pipe(
    Option.flatMap(({ plan }) => fleetPlanNeedsDesk(plan)),
    Option.match({
      onNone: () =>
        Option.some(
          Response.json(
            {
              error: "FleetPlanUnclassified",
              message:
                "Mischief could not check this plan for sandbox execution. Submit a valid model-only plan, or ask your desk to review it.",
            },
            { status: 422 }
          )
        ),
      onSome: (needsDesk) =>
        needsDesk ? Option.some(sandboxTemplateRefusal()) : Option.none(),
    })
  );
