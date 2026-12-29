import { Effect, Option, Schema } from "effect";

import { BridgeFailure } from "./bridge-failure.js";
import { CompletionSchema } from "./protocol.js";
import type { Completion } from "./protocol.js";

const Event = Schema.Struct({ type: Schema.String });

const End = Schema.Struct({
  message: Schema.Struct({
    content: Schema.Array(
      Schema.Union([
        Schema.Struct({ text: Schema.String, type: Schema.Literal("text") }),
        Schema.Struct({
          thinking: Schema.String,
          type: Schema.Literal("thinking"),
        }),
      ])
    ),
    errorMessage: Schema.optionalKey(Schema.String),
    responseModel: Schema.optionalKey(Schema.String),
    role: Schema.Literal("assistant"),
    stopReason: Schema.Literals(["stop", "length", "error", "aborted"]),
    usage: CompletionSchema.fields.usage,
  }),
  type: Schema.Literal("message_end"),
});

const NonAssistant = Schema.Struct({
  message: Schema.Struct({ role: Schema.Literals(["user", "system"]) }),
  type: Schema.Literal("message_end"),
});

const malformed = () =>
  new BridgeFailure({
    message:
      "Pi returned an incomplete or unsupported JSON event stream. Check the bridge's pinned Pi and claude-bridge versions before resuming the run.",
    status: 502,
  });

const DECLINED =
  /^API Error: (?!\d{3}\b)[^\n]*(?:safeguards flagged|can['’]t help with this)/u;

const REWORD =
  "Reword the request or name another approved model, then submit it as new work.";

export const declinedFailure = (diagnostic: string, advice = REWORD) =>
  DECLINED.test(diagnostic)
    ? new BridgeFailure({
        message: `The model declined this request. The provider is healthy and the same text gets the same answer, so do not repeat it unchanged. ${advice}`,
        status: 400,
      })
    : null;

const DATED = /^-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u;

const servedAs = (served: string, requested: string) =>
  served === requested ||
  (served.startsWith(requested) && DATED.test(served.slice(requested.length)));

const MODEL_NAME = /^[\w.:-]{1,64}$/u;

export const servedModelFailure = (served: string, requested: string) =>
  servedAs(served, requested)
    ? null
    : new BridgeFailure({
        message: `${MODEL_NAME.test(served) ? served : "Another model"} answered a request for ${requested}, so the answer was discarded. Check the provider's model routing, then submit the request as new work.`,
        status: 400,
      });

const unreportedModel = (requested: string) =>
  new BridgeFailure({
    message: `Pi did not report which model answered, so an answer from a model other than ${requested} would go unnoticed. Point MISCHIEF_OPUS_EXTENSION at pi-claude-bridge fb26fe8 or later, then resume the run.`,
    status: 503,
  });

const identityFailure = (
  served: string | undefined,
  requested: string | undefined
) => {
  if (requested === undefined) {
    return null;
  }

  return served === undefined
    ? unreportedModel(requested)
    : servedModelFailure(served, requested);
};

export const failureOf = (
  exitCode: number,
  diagnostic: string
): BridgeFailure => {
  const explicit =
    /(?:\b(?:http|status|(?:api )?error(?: code)?)\s*[:=(]?\s*|^)(?<status>[45]\d{2})\b/iu.exec(
      diagnostic
    )?.groups?.status;

  const status = explicit === undefined ? undefined : Number(explicit);

  const limited =
    status === 429 ||
    /rate.?limit|too many requests|out of extra usage/iu.test(diagnostic);

  const retry = /retry[- ]after\s*[:=]?\s*(?<seconds>\d+)/iu.exec(diagnostic)
    ?.groups?.seconds;

  if (limited) {
    return new BridgeFailure({
      message:
        "Claude is rate limited. Hold this step and resume after retry-after.",
      retryAfter:
        retry === undefined ? 60 : Math.min(86_400, Math.max(1, Number(retry))),
      status: 429,
    });
  }

  if (
    status === 401 ||
    status === 403 ||
    /authentication|unauthorized|invalid.*(?:key|token)/iu.test(diagnostic)
  ) {
    return new BridgeFailure({
      message:
        "Claude authentication failed. Fix the dedicated bridge credentials before resubmitting.",
      status: status === 403 ? 403 : 401,
    });
  }

  if (status !== undefined && status < 500) {
    const clientStatus = status === 404 ? 404 : 400;

    return new BridgeFailure({
      message:
        "Claude refused the request. Inspect the plan's text, model and effort before resubmitting.",
      status: status === 413 ? 413 : clientStatus,
    });
  }

  return new BridgeFailure({
    message: `Pi failed (exit ${exitCode}). Check bridge health and provider availability, then resume the run.`,
    status: 500,
  });
};

const outputLimit =
  /^API Error: Claude's response exceeded the \d+ output token maximum\. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable\.$/u;

export const completionOf = Effect.fn("Bridge.completionOf")(
  function* completionOf(
    stdout: string,
    exitCode: number,
    stderr: string,
    requested?: string
  ) {
    let completion: Completion | undefined;

    for (const line of stdout.split("\n")) {
      if (line.trim() === "") {
        continue;
      }

      const event = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Event)
      )(line).pipe(Effect.mapError(malformed));

      if (event.type !== "message_end") {
        if (
          event.type.startsWith("tool_execution") ||
          event.type === "auto_retry_start" ||
          event.type === "compaction_start"
        ) {
          return yield* malformed();
        }

        continue;
      }

      if (
        Option.isSome(
          Schema.decodeUnknownOption(Schema.fromJsonString(NonAssistant))(line)
        )
      ) {
        continue;
      }

      const { message } = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(End)
      )(line).pipe(Effect.mapError(malformed));

      const truncated =
        message.stopReason === "error" &&
        outputLimit.test(message.errorMessage ?? "");

      const stopReason = truncated ? "length" : message.stopReason;

      if (stopReason === "error" || stopReason === "aborted") {
        const diagnostic = message.errorMessage ?? stderr;

        return yield* (
          declinedFailure(diagnostic) ?? failureOf(exitCode, diagnostic)
        );
      }

      const misattributed = identityFailure(message.responseModel, requested);

      if (misattributed !== null) {
        return yield* misattributed;
      }

      if (completion !== undefined) {
        return yield* malformed();
      }

      completion = {
        stopReason,
        text: message.content
          .filter(
            (part) =>
              !truncated ||
              part.type !== "text" ||
              part.text !== message.errorMessage
          )
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join(""),
        usage: message.usage,
      };
    }

    if (exitCode !== 0) {
      return yield* failureOf(exitCode, stderr);
    }

    return completion ?? (yield* malformed());
  }
);
