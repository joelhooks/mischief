// @effect-diagnostics asyncFunction:off -- this test-only Worker drives the production Postbox receive path over Promise fetches.
import { DurableObject } from "cloudflare:workers";
import { Effect, Layer, Option, Schema } from "effect";

import { didFor, nameFor } from "../../src/fleet-names.js";
import { Mailroom, SendVerdict } from "../../src/mailroom-port.js";
import { planRunDelivery } from "../../src/plan-run-delivery.js";
import type { Env } from "../../src/plan-run-object.js";
import { OBJECT_HEADER } from "../../src/postbox-mail.js";
import { postbox } from "../../src/postbox.js";
import { runIdOf } from "../../src/run-address.js";

export { CallerThinks } from "../../src/caller-think-object.js";

export { PlanRun } from "../../src/plan-run-object.js";

export { Schedule } from "../../src/schedule-object.js";

export { ServiceTokenLedger } from "../../src/service-tokens.js";

const Receive = Schema.Struct({
  askId: Schema.String,
  body: Schema.String,
  messageId: Schema.String,
  runObject: Schema.String,
  senderDid: Schema.String,
});

const ReceiveRoute = Schema.Struct({
  askId: Schema.String,
  body: Schema.String,
  messageId: Schema.String,
  runId: Schema.String,
  senderDid: Schema.String,
});

const mailroomFor = (askId: string) =>
  Layer.succeed(
    Mailroom,
    Mailroom.of({
      nameOf: (did) => Effect.succeed(nameFor(did)),
      seal: (to, body) =>
        Effect.succeed({ envelope: `${to} ${body}`, messageId: askId }),
      send: () => Effect.succeed(SendVerdict.cases.Accepted.make({})),
      surface: () => Effect.void,
      tell: () => Effect.void,
    })
  );

export class Postbox extends DurableObject<Env> {
  override async fetch(request: Request) {
    const received = Schema.decodeUnknownSync(Receive)(await request.json());
    const box = postbox(this.ctx.storage);
    const mailroom = mailroomFor(received.askId);

    await Effect.runPromise(
      box
        .seal(received.runObject, "desk/alpha", "ask")
        .pipe(Effect.provide(mailroom))
    );

    await Effect.runPromise(
      box
        .receive({
          body: received.body,
          messageId: received.messageId,
          replyTo: Option.some(received.askId),
          senderDid: received.senderDid,
        })
        .pipe(
          Effect.provide(
            Layer.merge(mailroom, planRunDelivery(this.env.PLAN_RUN))
          )
        )
    );

    const parked = this.ctx.storage.sql
      .exec("SELECT message_id FROM postbox_parked")
      .toArray().length;

    const delivered = this.ctx.storage.sql
      .exec("SELECT message_id FROM postbox_delivered")
      .toArray().length;

    return Response.json({ delivered, parked });
  }
}

const OWNER = "postbox/fixture";

export default {
  async fetch(request, env) {
    const text = await request.clone().text();
    const route = new URL(request.url).pathname;
    const owner = Option.getOrThrow(didFor(OWNER));

    if (route === "/postboxReceive") {
      const { runId, ...received } = Schema.decodeUnknownSync(
        Schema.fromJsonString(ReceiveRoute)
      )(text);

      return await env.POSTBOX.get(env.POSTBOX.idFromName("fixture")).fetch(
        new Request("https://mischief.internal/receive", {
          body: JSON.stringify({
            ...received,
            runObject: `${owner}/${runId}`,
          }),
          method: "POST",
        })
      );
    }

    const runId = Option.getOrElse(runIdOf(text), () => "bootstrap");

    const headers = new Headers(request.headers);

    headers.set(OBJECT_HEADER, `${owner}/${runId}`);

    return await env.PLAN_RUN.get(
      env.PLAN_RUN.idFromName(`${owner}/${runId}`)
    ).fetch(new Request(request, { headers }));
  },
} satisfies ExportedHandler<Env>;
