// @effect-diagnostics asyncFunction:off -- called from the Worker fetch handler, a Promise API.
import {
  callerName,
  ReplyRefused,
  submitMailReachReason,
} from "@mischief/core";
import { DateTime, Effect, Option, Schema } from "effect";

import { canonicalSender, nameFor, RESERVED } from "./fleet-names.js";
import { runIdOf } from "./run-address.js";

const decodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      from: Schema.optionalKey(Schema.String),
      replyTo: Schema.optionalKey(Schema.String),
    })
  )
);

export type SenderComparison =
  | "match"
  | "mismatch"
  | "no-fleet-name"
  | "no-from"
  | "undecodable";

const reservedNames = new Set([
  ...Object.keys(RESERVED),
  ...Object.values(RESERVED).flatMap((entry) =>
    "aliases" in entry ? entry.aliases : []
  ),
]);

const ownName = (did: string) =>
  Option.map(
    Option.orElse(nameFor(did), () =>
      Option.filter(callerName(did), (name) => !reservedNames.has(name))
    ),
    canonicalSender
  );

export const senderComparison = (
  did: string,
  from: string | undefined
): SenderComparison => {
  const own = ownName(did);

  if (Option.isNone(own)) {
    return "no-fleet-name";
  }

  if (from === undefined) {
    return "no-from";
  }

  return own.value === canonicalSender(from) ? "match" : "mismatch";
};

const reasonFor = (
  comparison: SenderComparison,
  who: string,
  from: string | undefined
) => {
  if (comparison === "no-fleet-name") {
    return `the authenticated caller ${who} has no Rat King name, so it cannot answer an ask over the Worker. Call from an identity enrolled in the fleet with a name, such as desk/alpha. Nothing changed.`;
  }

  if (comparison === "no-from") {
    return `this call names no sender. Over the Worker a reply is accepted only from the authenticated caller, ${who}. Send the same call with from set to ${who}, if the ask was addressed to ${who}. Nothing changed.`;
  }

  if (comparison === "undecodable") {
    return `the body is not a reply line: it must be a JSON object whose from and replyTo, when present, are strings. Send { body, replyTo, from } with from the caller's own Rat King name, ${who}. Nothing changed.`;
  }

  return `this reply says it is from ${from}, but the authenticated caller is ${who}. Over the Worker a caller can answer only as itself. ${from} answers by mailing Mischief's Postbox, or by calling deliverReply itself with from set to ${from}. Nothing changed.`;
};

const comparisonOf = (
  did: string,
  line: Option.Option<{ readonly from?: string | undefined }>
): SenderComparison =>
  Option.match(line, {
    onNone: (): SenderComparison => "undecodable",
    onSome: ({ from }) => senderComparison(did, from),
  });

export const replySenderRefusal = (did: string, body: string) => {
  const line = decodeLine(body);
  const comparison = comparisonOf(did, line);

  if (comparison === "match") {
    return Option.none<ReplyRefused>();
  }

  const { from, replyTo = "" } = Option.getOrElse(line, () => ({
    from: undefined,
    replyTo: "",
  }));

  const who = Option.getOrElse(ownName(did), () => did);

  return Option.some(
    new ReplyRefused({
      reason: reasonFor(comparison, who, from),
      replyTo,
    })
  );
};

export const replyRefusedResponse = (refusal: ReplyRefused) =>
  Response.json(Schema.encodeSync(ReplyRefused)(refusal), { status: 422 });

export const bodyRefusal = (
  capability: string,
  iss: string,
  body: string,
  env: { readonly MISCHIEF_MAIL_REACH?: string | undefined }
): Option.Option<Response> => {
  if (capability === "submitPlan" || capability === "createSchedule") {
    return Option.map(
      Option.fromUndefinedOr(
        submitMailReachReason(iss, body, env.MISCHIEF_MAIL_REACH)
      ),
      (reason) => Response.json({ error: reason }, { status: 403 })
    );
  }

  if (capability === "deliverReply") {
    return Option.map(replySenderRefusal(iss, body), replyRefusedResponse);
  }

  return Option.none();
};

export type ReplyResult = "accepted" | "already-journaled" | "refused";

export const replyAuditLine = (entry: {
  readonly at: string;
  readonly comparison: SenderComparison;
  readonly from: string | undefined;
  readonly issuer: string;
  readonly result: ReplyResult;
  readonly runId: string | undefined;
}) =>
  `deliverReply ${JSON.stringify({
    at: entry.at,
    comparison: entry.comparison,
    from: entry.from ?? null,
    issuer: entry.issuer,
    result: entry.result,
    route: "public",
    runId: entry.runId ?? null,
  })}`;

const decodeTag = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ _tag: Schema.String }))
);

const resultOf = async (response: Response): Promise<ReplyResult> => {
  if (response.ok) {
    return "accepted";
  }

  const tag = decodeTag(await response.clone().text());

  return Option.exists(tag, ({ _tag }) => _tag === "AlreadyJournaled")
    ? "already-journaled"
    : "refused";
};

const logReply = Effect.fn("reply.audit")(function* logReply(entry: {
  readonly body: string;
  readonly issuer: string;
  readonly result: ReplyResult;
}) {
  const now = yield* DateTime.now;
  const line = decodeLine(entry.body);
  const from = Option.getOrUndefined(line)?.from;

  yield* Effect.logInfo(
    replyAuditLine({
      at: DateTime.formatIso(now),
      comparison: comparisonOf(entry.issuer, line),
      from,
      issuer: entry.issuer,
      result: entry.result,
      runId: Option.getOrUndefined(runIdOf(entry.body)),
    })
  );
});

export const auditPublicReply = async (
  capability: string,
  issuer: string,
  body: string,
  response: Response
) => {
  if (capability === "deliverReply") {
    await Effect.runPromise(
      logReply({ body, issuer, result: await resultOf(response) })
    );
  }

  return response;
};
