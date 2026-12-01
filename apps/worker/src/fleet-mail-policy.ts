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

export const fleetMailPolicy = (storage: SqlStorage) => {
  let stored: boolean | undefined;

  const selfOnly = () => {
    if (stored === undefined) {
      const hasPolicy =
        storage.sql
          .exec(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mischief_fleet_mail'"
          )
          .toArray().length !== 0;

      stored =
        hasPolicy &&
        storage.sql
          .exec("SELECT id FROM mischief_fleet_mail WHERE id = 1")
          .toArray().length !== 0;
    }

    return stored;
  };

  return {
    selfOnly,
    remember: () => {
      if (!selfOnly()) {
        storage.sql.exec(POLICY);
        storage.sql.exec(
          "INSERT OR IGNORE INTO mischief_fleet_mail (id) VALUES (1)"
        );
        stored = true;
      }
    },
  };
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
    plan: Schema.Struct({
      envelope: Schema.Struct({ names: Schema.Array(Schema.String) }),
    }),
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

  return Option.match(Schema.decodeOption(Recipients)(body), {
    onNone: () =>
      "The submission's mail recipients are malformed. Omit escalateTo or provide your own Rat King name, and send a plan with an envelope names array.",
    onSome: ({ escalateTo, plan }) => {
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
        plan.envelope.names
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
    },
  });
};
