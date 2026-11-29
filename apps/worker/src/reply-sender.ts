// @effect-diagnostics asyncFunction:off -- called from the Worker fetch handler, a Promise API.
import {
  callerName,
  ReplyRefused,
  submitMailReachReason,
} from "@mischief/core";
import { DateTime, Effect, Option, Schema } from "effect";

import { canonicalName, nameFor } from "./fleet-names.js";
import { runIdOf } from "./run-address.js";

const decodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      from: Schema.optionalKey(Schema.String),
      replyTo: Schema.optionalKey(Schema.String),
    })
  )
);

export type SenderComparison = "match" | "mismatch" | "no-from";

const ownName = (did: string) =>
  Option.map(
    Option.orElse(nameFor(did), () => callerName(did)),
    canonicalName
  );

export const senderComparison = (
  did: string,
  from: string | undefined
): SenderComparison => {
  if (from === undefined) {
    return "no-from";
  }

  return Option.exists(ownName(did), (own) => own === canonicalName(from))
    ? "match"
    : "mismatch";
};

export const replySenderRefusal = (did: string, body: string) => {
  const line = decodeLine(body);

  if (Option.isNone(line)) {
    return Option.none<ReplyRefused>();
  }

  const own = ownName(did);
  const { from, replyTo = "" } = line.value;

  if (senderComparison(did, from) === "match") {
    return Option.none<ReplyRefused>();
  }

  const who = Option.getOrElse(own, () => did);

  return Option.some(
    new ReplyRefused({
      reason:
        from === undefined
          ? `this call names no sender. Over the Worker a reply is accepted only from the authenticated caller, ${who}. Send the same call with from set to ${who} if the ask was addressed to ${who}.`
          : `this reply says it is from ${from}, but the authenticated caller is ${who}. Over the Worker a caller can answer only as itself. ${from} answers by mailing Mischief's Postbox, or by calling deliverReply itself with from set to ${from}. Nothing changed.`,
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

export type ReplyRoute = "postbox" | "public";

export type ReplyResult =
  | "accepted"
  | "already-journaled"
  | "failed"
  | "refused";

export const replyAuditLine = (entry: {
  readonly at: string;
  readonly comparison: SenderComparison;
  readonly from: string | undefined;
  readonly issuer: string;
  readonly result: ReplyResult;
  readonly route: ReplyRoute;
  readonly runId: string | undefined;
}) =>
  `deliverReply ${JSON.stringify({
    at: entry.at,
    comparison: entry.comparison,
    from: entry.from ?? null,
    issuer: entry.issuer,
    result: entry.result,
    route: entry.route,
    runId: entry.runId ?? null,
  })}`;

const decodeFrom = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ from: Schema.optionalKey(Schema.String) })
  )
);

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
  readonly from: string | undefined;
  readonly issuer: string;
  readonly result: ReplyResult;
  readonly route: ReplyRoute;
  readonly runId: string | undefined;
}) {
  const now = yield* DateTime.now;

  yield* Effect.logInfo(
    replyAuditLine({
      ...entry,
      at: DateTime.formatIso(now),
      comparison: senderComparison(entry.issuer, entry.from),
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
      logReply({
        from: Option.getOrUndefined(decodeFrom(body))?.from,
        issuer,
        result: await resultOf(response),
        route: "public",
        runId: Option.getOrUndefined(runIdOf(body)),
      })
    );
  }

  return response;
};

export const postboxReplyAudit = (
  objectName: string,
  line: { readonly from?: string | undefined },
  result: ReplyResult
) => {
  const cut = objectName.lastIndexOf("/");

  return logReply({
    from: line.from,
    issuer: objectName.slice(0, cut),
    result,
    route: "postbox",
    runId: objectName.slice(cut + 1),
  });
};

const DELIVERED_RESULTS = new Map<string, ReplyResult>([
  ["AlreadyJournaled", "already-journaled"],
  ["Journaled", "accepted"],
]);

export const deliveredResult = (tag: string): ReplyResult =>
  DELIVERED_RESULTS.get(tag) ?? "refused";
