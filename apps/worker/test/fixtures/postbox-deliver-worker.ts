// @effect-diagnostics asyncFunction:off -- this test-only Worker drives the production Postbox delivery layer over a Promise fetch.
import { Effect, Option, Schema } from "effect";

import { didFor } from "../../src/fleet-names.js";
import { planRunDelivery } from "../../src/plan-run-delivery.js";
import type { Env } from "../../src/plan-run-object.js";
import { OBJECT_HEADER } from "../../src/postbox-mail.js";
import { runIdOf } from "../../src/run-address.js";
import { Runs } from "../../src/runs-port.js";

export { CallerThinks } from "../../src/caller-think-object.js";

export { PlanRun } from "../../src/plan-run-object.js";

export { Postbox } from "../../src/postbox-object.js";

export { Schedule } from "../../src/schedule-object.js";

export { ServiceTokenLedger } from "../../src/service-tokens.js";

const Delivery = Schema.Struct({
  line: Schema.Struct({
    body: Schema.String,
    from: Schema.String,
    messageId: Schema.String,
    replyTo: Schema.String,
  }),
  runId: Schema.String,
});

const OWNER = "postbox/fixture";

export default {
  async fetch(request, env) {
    const text = await request.clone().text();
    const route = new URL(request.url).pathname;

    if (route === "/postboxDeliver") {
      const { line, runId } = Schema.decodeUnknownSync(Delivery)(
        JSON.parse(text)
      );

      const objectName = `${Option.getOrThrow(didFor(OWNER))}/${runId}`;

      const outcome = await Effect.runPromise(
        Runs.use((runs) => runs.deliver(objectName, line)).pipe(
          Effect.provide(planRunDelivery(env.PLAN_RUN))
        )
      );

      return Response.json(outcome);
    }

    const runId = Option.getOrElse(runIdOf(text), () => "bootstrap");

    const headers = new Headers(request.headers);

    headers.set(OBJECT_HEADER, `${Option.getOrThrow(didFor(OWNER))}/${runId}`);

    return await env.PLAN_RUN.get(
      env.PLAN_RUN.idFromName(`${Option.getOrThrow(didFor(OWNER))}/${runId}`)
    ).fetch(new Request(request, { headers }));
  },
} satisfies ExportedHandler<Env>;
