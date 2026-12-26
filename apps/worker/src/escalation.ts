// @effect-diagnostics asyncFunction:off -- Durable Object RPC stubs are Promise APIs.
import { EscalateToSchema, fleetNameOf } from "@mischief/core";
import type { Held, QuestionInput, StepFailure } from "@mischief/core";
import type { SqlStorage } from "@mischief/plan-run";
import { Effect, Option, Result, Schema } from "effect";

import { withDeadline } from "./call-deadline.js";
import type { ObjectCall } from "./call-deadline.js";
import type { FailureItem } from "./failure-digest.js";
import { recipientReachReason } from "./fleet-mail-policy.js";
import type { PostboxRpc } from "./postbox-mail.js";

const TARGET =
  "CREATE TABLE IF NOT EXISTS mischief_escalate_to (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL)";

export const SEALED =
  "CREATE TABLE IF NOT EXISTS mischief_escalations (notice TEXT PRIMARY KEY, envelope TEXT NOT NULL, message_id TEXT NOT NULL)";

const HOST_DEFAULT = "";

const SubmitEscalation = Schema.Struct({
  escalateTo: Schema.optionalKey(EscalateToSchema),
});

const decodeSubmit = Schema.decodeUnknownOption(
  Schema.fromJsonString(SubmitEscalation)
);

const TargetRow = Schema.Struct({ name: Schema.String });

const SealedRow = Schema.Struct({
  envelope: Schema.String,
  message_id: Schema.String,
});

export const fixEscalationAtFirstSubmit = (
  storage: SqlStorage,
  body: string
) => {
  storage.sql.exec(TARGET);

  const name = decodeSubmit(body).pipe(
    Option.flatMap(({ escalateTo }) => Option.fromNullishOr(escalateTo)),
    Option.getOrElse((): string => HOST_DEFAULT)
  );

  const inserted = storage.transactionSync(() => {
    const fixed =
      storage.sql
        .exec("SELECT name FROM mischief_escalate_to WHERE id = 1")
        .toArray().length > 0;

    if (!fixed) {
      storage.sql.exec(
        "INSERT INTO mischief_escalate_to (id, name) VALUES (1, ?)",
        name
      );
    }

    return !fixed;
  });

  return () => {
    if (inserted) {
      storage.sql.exec("DELETE FROM mischief_escalate_to WHERE id = 1");
    }
  };
};

export const escalationTargetOf = (storage: SqlStorage) => {
  storage.sql.exec(TARGET);

  return Option.fromNullishOr(
    storage.sql
      .exec("SELECT name FROM mischief_escalate_to WHERE id = 1")
      .toArray()[0]
  ).pipe(
    Option.flatMap(Schema.decodeUnknownOption(TargetRow)),
    Option.map(({ name }) => name),
    Option.filter((name) => name !== HOST_DEFAULT)
  );
};

const isText = Schema.is(Schema.String);

const meaningOf = (criterion: Schema.Json | undefined) =>
  isText(criterion) ? criterion : JSON.stringify(criterion);

export const escalationText = (
  runId: string,
  { criteria, key, options, question, reason }: QuestionInput
) =>
  [
    `Mischief run ${runId} is waiting on a judge that could not decide at state ${key}: ${question}`,
    ...(reason === undefined ? [] : ["", reason]),
    ...(criteria === undefined
      ? []
      : [
          "",
          ...options.map(
            (option) => `- ${option}: ${meaningOf(criteria[option])}`
          ),
        ]),
    "",
    JSON.stringify({ criteria, options, question, reason, runId, state: key }),
    "",
    `Fix: answer it with answerRun {"runId": "${runId}", "reply": "<one of ${options.join(", ")}>"} under the identity that submitted the run. Replying to this message does not answer it.`,
  ].join("\n");

export const holdAlarmText = (
  runId: string,
  held: readonly Held[],
  attempts: number
) =>
  [
    `Mischief run ${runId} exhausted its ${attempts} automatic provider resume attempts and stays waiting-for-provider.`,
    ...held.map(
      ({ error, key, provider, status }) =>
        `State ${key}: ${provider}, HTTP ${status ?? "unknown"}. Last error: ${error === "" ? "not available in this older run" : error}`
    ),
    `Resolve the reported error, then call resumeRun {"runId":"${runId}"} under the identity that submitted the run. The automatic attempt budget will not reset.`,
  ].join("\n");

export const failedText = (runId: string, failures: readonly StepFailure[]) =>
  [
    `Mischief run ${runId} failed${failures[0] === undefined ? "" : ` at ${failures[0].key}`}. It will not continue on its own.`,
    ...failures.map(({ key, reason }) => `${key}: ${reason}`),
    "",
    JSON.stringify({ failures, runId, status: "failed" }),
    "",
    `Fix: inspectRun {"runId":"${runId}"} under the identity that submitted it for the full report, fix the cause, then submit the plan again under a new runId.`,
  ].join("\n");

export const holdAlarmTargets = (text: string | undefined) =>
  [
    ...new Set(
      (text ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== "")
    ),
  ].map((name) => Schema.decodeUnknownSync(EscalateToSchema)(name));

export const heldText = (
  runId: string,
  { cause, error, key, provider, resumeAfter, since, status }: Held
) =>
  [
    `Mischief run ${runId} is held at state ${key}: its model provider ${provider} is unavailable (${cause}${status === null ? "" : `, HTTP ${status}`}). The run is waiting-for-provider, not failed.`,
    ...(error === "" ? [] : [`Last error: ${error}`]),
    "",
    JSON.stringify({
      cause,
      provider,
      resumeAfter,
      runId,
      since,
      state: key,
      status,
    }),
    ...(resumeAfter === null || cause === "billing"
      ? []
      : [
          `The host will automatically retry no earlier than Unix time ${resumeAfter} ms, through the run's think permit.`,
        ]),
    "",
    cause === "billing"
      ? `Fix: the ${provider} account has a billing hold; tell Joel. Once it is cleared, call resumeRun {"runId": "${runId}"} under the identity that submitted the run.`
      : `Fix: once ${provider} answers again, call resumeRun {"runId": "${runId}"} under the identity that submitted the run.`,
  ].join("\n");

const sealedFor = (storage: SqlStorage, notice: string) =>
  Option.fromNullishOr(
    storage.sql
      .exec(
        "SELECT envelope, message_id FROM mischief_escalations WHERE notice = ?",
        notice
      )
      .toArray()[0]
  ).pipe(Option.flatMap(Schema.decodeUnknownOption(SealedRow)));

const posted = <A extends object>(
  name: ObjectCall,
  call: () => Promise<
    | ({ readonly ok: true } & A)
    | { readonly ok: false; readonly reason: string }
  >
) =>
  Effect.tryPromise({
    catch: (cause) => `the Postbox did not answer: ${String(cause)}`,
    try: call,
  }).pipe(
    withDeadline(name),
    Effect.catchTag("ObjectCallTimedOut", ({ message }) =>
      Effect.fail(message)
    ),
    Effect.flatMap((result) =>
      result.ok ? Effect.succeed(result) : Effect.fail(result.reason)
    )
  );

const sealOnce = (
  storage: SqlStorage,
  postbox: () => Pick<PostboxRpc, "seal">,
  objectName: string,
  to: string,
  text: string,
  notice: string
) =>
  Effect.suspend(() =>
    Option.match(sealedFor(storage, notice), {
      onNone: () =>
        posted(
          "Postbox.seal",
          async () => await postbox().seal(objectName, to, text)
        ).pipe(
          Effect.map(({ envelope, messageId }) => {
            storage.sql.exec(
              "INSERT INTO mischief_escalations (notice, envelope, message_id) VALUES (?, ?, ?) ON CONFLICT (notice) DO NOTHING",
              notice,
              envelope,
              messageId
            );

            return Option.getOrElse(sealedFor(storage, notice), () => ({
              envelope,
              message_id: messageId,
            }));
          })
        ),
      onSome: Effect.succeed,
    })
  );

export const mailOnce =
  ({
    objectName,
    postbox,
    storage,
  }: {
    readonly objectName: () => Option.Option<string>;
    readonly postbox: () => Pick<PostboxRpc, "seal" | "send">;
    readonly storage: SqlStorage;
  }) =>
  (runId: string, to: string, notice: string, text: string) => {
    storage.sql.exec(SEALED);

    const name = objectName();

    if (Option.isNone(name)) {
      return Effect.void;
    }

    return sealOnce(storage, postbox, name.value, to, text, notice).pipe(
      Effect.flatMap(({ envelope }) =>
        posted("Postbox.send", async () => await postbox().send(envelope))
      ),
      Effect.matchEffect({
        onFailure: (reason) =>
          Effect.logWarning(
            `${runId} could not mail ${notice} to ${to}: ${reason}. The run still waits; inspectRun shows why`
          ),
        onSuccess: () => Effect.void,
      })
    );
  };

export const mailConfirmed = (
  ports: {
    readonly objectName: () => Option.Option<string>;
    readonly postbox: () => Pick<PostboxRpc, "seal" | "send">;
    readonly storage: SqlStorage;
  },
  runId: string,
  to: string,
  notice: string,
  text: string
): Effect.Effect<void, string> => {
  ports.storage.sql.exec(SEALED);

  return Option.match(ports.objectName(), {
    onNone: () =>
      Effect.fail(
        `${runId} cannot mail ${notice} to ${to}: the run object name is not stored. Check the run object routing, then redeliver its alarm`
      ),
    onSome: (name) =>
      sealOnce(ports.storage, ports.postbox, name, to, text, notice).pipe(
        Effect.flatMap(({ envelope }) =>
          posted(
            "Postbox.send",
            async () => await ports.postbox().send(envelope)
          )
        ),
        Effect.asVoid
      ),
  });
};

export interface CallerMailPorts {
  readonly collect?: (did: string, item: FailureItem) => Promise<void>;
  readonly selfOnly?: () => boolean;
  readonly mailReach?: () => string | undefined;
  readonly objectName: () => Option.Option<string>;
  readonly postbox: () => Pick<PostboxRpc, "seal" | "send">;
  readonly storage: SqlStorage;
}

export const callerMailOnce =
  (ports: CallerMailPorts) =>
  (runId: string, to: string, notice: string, text: string) =>
    Effect.suspend(() => {
      const reason = Option.match(ports.objectName(), {
        onNone: () =>
          "the caller identity is missing. Submit through the Worker so mail reach can be checked",
        onSome: (name) =>
          recipientReachReason(
            name.slice(0, name.lastIndexOf("/")),
            notice,
            to,
            ports.mailReach?.(),
            ports.selfOnly?.() === true
          ),
      });

      return reason === undefined
        ? mailOnce(ports)(runId, to, notice, text)
        : Effect.logWarning(
            `${runId} refused caller notice ${notice}: ${reason}`
          );
    });

const submitterOf = (ports: CallerMailPorts) => {
  const did = Option.getOrElse(
    Option.map(ports.objectName(), (name) =>
      name.slice(0, name.lastIndexOf("/"))
    ),
    () => "unknown"
  );

  return { did, mailbox: Option.getOrUndefined(fleetNameOf(did)) };
};

const grouped = Effect.fn("Mischief.collectFailures")(function* grouped(
  ports: CallerMailPorts,
  notice: string,
  text: string,
  reason: string
) {
  const name = Option.getOrUndefined(ports.objectName());
  const { collect } = ports;

  if (collect === undefined || name === undefined) {
    return false;
  }

  const { did } = submitterOf(ports);
  const { sql } = ports.storage;
  sql.exec("CREATE TABLE IF NOT EXISTS grouped (id TEXT PRIMARY KEY)");

  const recorded = (id: string) =>
    sql.exec("SELECT 1 FROM grouped WHERE id=?", id).toArray().length > 0;

  if (recorded(notice)) {
    return true;
  }

  const item = {
    name,
    text,
    reason,
    selfOnly: ports.selfOnly?.() === true,
    hold: notice === "hold-alarm",
    previouslyHeld: recorded("hold-alarm"),
  };

  const result = yield* Effect.tryPromise(async () => {
    await collect(did, item);
  }).pipe(Effect.timeout("2 seconds"), Effect.result);

  if (Result.isSuccess(result)) {
    sql.exec("INSERT OR IGNORE INTO grouped VALUES (?)", notice);
  } else {
    yield* Effect.logWarning(
      JSON.stringify({
        event: "failure_digest_unavailable",
        name,
        notice,
        reason: result.failure._tag,
        action: "send single notice",
      })
    );
  }

  return Result.isSuccess(result);
});

export const alarmOnFailure =
  (ports: CallerMailPorts) =>
  (runId: string, failures: readonly StepFailure[], notice: string) =>
    Effect.gen(function* announceFailure() {
      const { mailbox } = submitterOf(ports);
      const target = escalationTargetOf(ports.storage);
      const text = failedText(runId, failures);

      const reason = failures.map((f) => f.reason).join("; ");
      const queued = yield* grouped(ports, notice, text, reason);
      const same = Option.contains(target, mailbox ?? "");

      if (queued && same) {
        return;
      }

      if (!queued && mailbox !== undefined && !same) {
        yield* callerMailOnce(ports)(
          runId,
          mailbox,
          `${notice}:${mailbox}`,
          text
        );
      }

      yield* escalate(ports)(runId, notice, text);
    });

export const alarmOnHolds =
  (ports: CallerMailPorts, targets: readonly string[]) =>
  (runId: string, held: readonly Held[], attempts: number, notice: string) =>
    Effect.gen(function* announceHold() {
      const { did, mailbox } = submitterOf(ports);
      const target = Option.getOrUndefined(escalationTargetOf(ports.storage));
      const text = holdAlarmText(runId, held, attempts);

      const deliver = (to: string, body: string) =>
        mailConfirmed(ports, runId, to, `${notice}:${to}`, body);

      const fallback = Effect.gen(function* trySubmitter() {
        if (mailbox === undefined) {
          return "no mailbox for the submitting identity";
        }

        if (
          recipientReachReason(
            did,
            notice,
            mailbox,
            ports.mailReach?.(),
            ports.selfOnly?.() === true
          ) !== undefined
        ) {
          return "the submitter's mail reach excludes its mailbox";
        }

        const outcome = yield* Effect.result(deliver(mailbox, text));

        if (Result.isSuccess(outcome)) {
          return null;
        }

        return outcome.failure.startsWith("the mailbox refused the message:")
          ? "the mailbox refused delivery"
          : "delivery was not confirmed; the submitter may already have the message";
      });

      const reason = (yield* grouped(
        ports,
        notice,
        text,
        held.map((h) => h.error || h.cause).join("; ")
      ))
        ? null
        : yield* fallback;

      const hosts = new Set(reason === null ? [] : targets);

      if (target !== undefined && target !== mailbox && !hosts.has(target)) {
        yield* callerMailOnce(ports)(
          runId,
          target,
          `${notice}:${target}`,
          text
        );
      }

      if (reason === null) {
        return yield* Effect.void;
      }

      const explanation = `Fallback for ${mailbox ?? did}: ${reason}.`;

      if (hosts.size === 0) {
        return yield* Effect.fail(
          `${explanation} Configure MISCHIEF_HOLD_ALARM_TO and redeliver the alarm for ${runId}.`
        );
      }

      const results = yield* Effect.forEach([...hosts], (to) =>
        Effect.result(deliver(to, `${explanation}\n\n${text}`))
      );

      for (const result of results) {
        yield* Effect.fromResult(result);
      }

      return yield* Effect.void;
    });

export const escalate =
  (ports: CallerMailPorts) => (runId: string, notice: string, text: string) => {
    ports.storage.sql.exec(SEALED);

    return Option.match(escalationTargetOf(ports.storage), {
      onNone: () => Effect.void,
      onSome: (target) => callerMailOnce(ports)(runId, target, notice, text),
    });
  };
