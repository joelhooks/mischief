import {
  callerName,
  mailReachReason,
  submitMailReachReason,
} from "@mischief/core";
import type { SqlStorage } from "@mischief/plan-run";
import { Option, Schema } from "effect";

export const FLEET_MAIL_HEADER = "x-mischief-fleet-mail";

export const markFleetMail = (headers: Headers, selfOnly: boolean) => {
  if (selfOnly) {
    headers.set(FLEET_MAIL_HEADER, "self");
  }

  return headers;
};

const POLICY =
  "CREATE TABLE IF NOT EXISTS mischief_fleet_mail (id INTEGER PRIMARY KEY CHECK (id = 1))";

export const rememberFleetMail = (storage: SqlStorage, request: Request) => {
  if (request.headers.get(FLEET_MAIL_HEADER) === "self") {
    storage.sql.exec(POLICY);
    storage.sql.exec(
      "INSERT OR IGNORE INTO mischief_fleet_mail (id) VALUES (1)"
    );
  }
};

export const fleetMailOnly = (storage: SqlStorage) => {
  storage.sql.exec(POLICY);

  return (
    storage.sql
      .exec("SELECT id FROM mischief_fleet_mail WHERE id = 1")
      .toArray().length !== 0
  );
};

export const recipientReachReason = (
  did: string,
  key: string,
  to: string,
  config: string | undefined,
  selfOnly: boolean
) => {
  if (!selfOnly) {
    return mailReachReason(did, key, to, config);
  }

  const own = callerName(did);

  return Option.contains(own, to)
    ? undefined
    : `step ${key}: Rat King name "${to}" is outside caller ${did}'s mail reach. Fleet admission permits only the caller's own name; use that name and retry.`;
};

const Recipients = Schema.fromJsonString(
  Schema.Struct({
    escalateTo: Schema.optionalKey(Schema.String),
    plan: Schema.optionalKey(
      Schema.Struct({
        envelope: Schema.Struct({ names: Schema.Array(Schema.String) }),
      })
    ),
  })
);

export const submissionReachReason = (
  did: string,
  body: string,
  config: string | undefined,
  selfOnly: boolean
) => {
  if (!selfOnly) {
    return submitMailReachReason(did, body, config);
  }

  return Option.getOrUndefined(
    Option.map(
      Schema.decodeOption(Recipients)(body),
      ({ escalateTo, plan }) => {
        const escalation =
          escalateTo === undefined
            ? undefined
            : recipientReachReason(
                did,
                "escalateTo",
                escalateTo,
                undefined,
                true
              );

        return (
          escalation ??
          plan?.envelope.names
            .map((to, index) =>
              recipientReachReason(
                did,
                `envelope.names[${index}]`,
                to,
                undefined,
                true
              )
            )
            .find((reason) => reason !== undefined)
        );
      }
    )
  );
};
