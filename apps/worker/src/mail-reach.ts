import { callerName, callerReach, Mail, StepFailed } from "@mischief/core";
import { Effect, Layer, Option, Schema } from "effect";

import { recipientReachReason } from "./fleet-mail-policy.js";
import { didFor, nameFor } from "./fleet-names.js";
import { attributeMail } from "./mail-attribution.js";

const Recipient = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ to: Schema.String }),
    Schema.Struct({ aad: Schema.Struct({ recipientDid: Schema.String }) }),
  ])
);

const recipientName = (
  recipient: typeof Recipient.Type,
  did: string,
  config: string | undefined,
  strict: boolean
) => {
  if ("to" in recipient) {
    return recipient.to;
  }

  const { recipientDid } = recipient.aad;

  if (strict) {
    return recipientDid === did
      ? Option.getOrElse(callerName(did), () => did)
      : recipientDid;
  }

  return (
    callerReach(did, config).names.find((candidate) =>
      Option.contains(didFor(candidate), recipientDid)
    ) ?? Option.getOrElse(nameFor(recipientDid), () => recipientDid)
  );
};

export const reachableMail = (
  objectName: () => Option.Option<string>,
  config: () => string | undefined,
  selfOnly: () => boolean = () => false
) => {
  const identity = (key: string): Effect.Effect<string, StepFailed> =>
    Option.match(objectName(), {
      onNone: () =>
        Effect.fail(
          new StepFailed({
            key,
            reason:
              "this run has no submitting caller identity. Resubmit it through the Worker so mail reach can be checked",
          })
        ),
      onSome: Effect.succeed,
    });

  const check = (key: string, recipient: typeof Recipient.Type) =>
    identity(key).pipe(
      Effect.flatMap((name) => {
        const did = name.slice(0, name.lastIndexOf("/"));
        const strict = selfOnly();
        const reach = config();
        const to = recipientName(recipient, did, reach, strict);
        const reason = recipientReachReason(did, key, to, reach, strict);

        return reason === undefined
          ? Effect.succeed(name)
          : Effect.fail(new StepFailed({ key, reason }));
      })
    );

  return Layer.effect(
    Mail,
    Effect.gen(function* checkedMail() {
      const mail = yield* Mail;

      return Mail.of({
        seal: (call) =>
          (selfOnly()
            ? check(call.key, { to: call.to })
            : identity(call.key)
          ).pipe(
            Effect.flatMap((name) =>
              mail.seal({ ...call, message: attributeMail(name, call.message) })
            )
          ),
        send: (call, sealed) =>
          Schema.decodeEffect(Recipient)(sealed.envelope).pipe(
            Effect.mapError(
              () =>
                new StepFailed({
                  key: call.key,
                  reason:
                    "the stored mail has no readable recipient, so caller reach cannot be checked. Ask the Mischief desk (pi-durable/desk) to inspect this run's sealed envelope",
                })
            ),
            Effect.flatMap((recipient) => check(call.key, recipient)),
            Effect.andThen(mail.send(call, sealed))
          ),
      });
    })
  );
};
