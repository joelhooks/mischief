import {
  BoxTailResult,
  PeonRefused,
  peonTailEntryBudget,
  peonTailLastToolLimit,
  peonTailNameBudget,
  previewTailText,
} from "@mischief/core";
import type {
  PeonReport,
  PeonTailContext,
  tailPeonContract,
} from "@mischief/core";
import { Duration, Effect, Schedule, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import {
  boxLinkFault,
  boxLink,
  boxRequest,
  isBoxLinkFault,
  linkFailure,
} from "./box-link.js";
import type { BoxLinkEnv } from "./box-link.js";
import { freshPeonId } from "./peon-crypto.js";

export const safeLastTurn = (
  turn: typeof PeonReport.Type.lastTurn
): typeof PeonTailContext.Type.lastTurn => {
  if (turn === null) {
    return null;
  }

  const safe = {
    exit: turn.exit,
    output: previewTailText(turn.output, peonTailEntryBudget),
    toolCallCount: turn.toolCalls.length,
    toolCalls: turn.toolCalls
      .slice(0, peonTailLastToolLimit)
      .map((name) => previewTailText(name, peonTailNameBudget)),
    usage: turn.usage,
    wallMs: turn.wallMs,
  };

  return turn.resumeMs === undefined
    ? safe
    : { ...safe, resumeMs: turn.resumeMs };
};

const unavailable = () =>
  new PeonRefused({
    reason:
      "Box manager could not return a safe session tail. Check that the box manager supports tail and retry tailPeon.",
  });

const disconnected = () =>
  boxLinkFault("lost", {
    reason:
      "The box link dropped before the tail page was acknowledged. Retry tailPeon with the same sinceId.",
  });

export const fetchPeonTail = (
  env: BoxLinkEnv,
  { peonId, ...query }: typeof tailPeonContract.input.Type
) => {
  const link = boxLink(env);

  const read = (operationId?: string) =>
    Effect.gen(function* fetchTail() {
      const request = yield* boxRequest(link, {
        method: "POST",
        target: `/v1/boxes/${peonId}/tail`,
        json: JSON.stringify(query),
        operationId,
      });

      const transportFailure =
        link.mode === "signed" ? disconnected : unavailable;

      const exchange =
        link.mode === "signed"
          ? HttpClient.execute(request).pipe(
              Effect.provideService(FetchHttpClient.RequestInit, {
                redirect: "manual",
              })
            )
          : HttpClient.execute(
              HttpClientRequest.setHeader(
                request,
                "content-type",
                "application/json"
              )
            );

      const response = yield* exchange.pipe(Effect.mapError(transportFailure));

      if (link.mode === "signed") {
        const failure = linkFailure(
          response.status,
          response.headers,
          `Signed box tail returned HTTP ${response.status}. Check the link and retry tailPeon with the same sinceId.`
        );

        if (failure !== null) {
          return yield* failure;
        }
      }

      if (response.status === 404) {
        return { reason: "absent", status: "not-live" } as const;
      }

      const ok = yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.mapError(unavailable)
      );

      const text = yield* ok.text.pipe(Effect.mapError(transportFailure));

      return yield* Schema.decodeEffect(Schema.fromJsonString(BoxTailResult))(
        text
      ).pipe(Effect.mapError(unavailable));
    });

  return (
    link.mode === "signed"
      ? freshPeonId.pipe(
          Effect.flatMap((id) =>
            read(id).pipe(
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () => Effect.fail(disconnected()),
              }),
              Effect.retry({
                schedule: Schedule.exponential("1 second").pipe(
                  Schedule.modifyDelay(({ duration }) =>
                    Effect.succeed(Duration.min(duration, Duration.seconds(20)))
                  )
                ),
                while: (failure) =>
                  isBoxLinkFault(failure) && failure.linkFailure === "lost",
              }),
              Effect.timeoutOrElse({
                duration: "6 minutes",
                orElse: () => Effect.fail(disconnected()),
              })
            )
          )
        )
      : read().pipe(Effect.mapError(unavailable))
  ).pipe(Effect.provide(FetchHttpClient.layer));
};
