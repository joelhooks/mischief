// @effect-diagnostics asyncFunction:off -- a Durable Object stub's fetch is a Promise API.
import { Effect, Layer } from "effect";

import { withDeadline } from "./call-deadline.js";
import { decodeDelivery } from "./decode-delivery.js";
import { PostboxFailed } from "./postbox-failed.js";
import { Runs } from "./runs-port.js";
import type { ReplyLine } from "./runs-port.js";

export const planRunDelivery = (planRun: DurableObjectNamespace) =>
  Layer.succeed(
    Runs,
    Runs.of({
      deliver: (objectName: string, line: ReplyLine) =>
        Effect.tryPromise({
          catch: () =>
            new PostboxFailed({ reason: `run ${objectName} did not answer` }),
          try: async () => {
            const run = planRun.get(planRun.idFromName(objectName));

            const response = await run.fetch(
              new Request("https://mischief.internal/deliverReply", {
                body: JSON.stringify(line),
                headers: { "content-type": "application/json" },
                method: "POST",
              })
            );

            return { body: await response.text(), status: response.status };
          },
        }).pipe(
          withDeadline("PlanRun.deliverReply"),
          Effect.catchTag("ObjectCallTimedOut", ({ message }) =>
            Effect.fail(
              new PostboxFailed({ reason: `run ${objectName}: ${message}` })
            )
          ),
          Effect.flatMap(({ body, status }) =>
            decodeDelivery(objectName, status, body)
          )
        ),
    })
  );
