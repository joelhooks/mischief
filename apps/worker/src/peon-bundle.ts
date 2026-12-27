import { PeonBundle, PeonRefused } from "@mischief/core";
import type { readPeonBundleContract } from "@mischief/core";
import { Duration, Effect, Predicate, Schedule, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import {
  boxLink,
  boxLinkFault,
  boxRequest,
  isBoxLinkFault,
  linkFailure,
} from "./box-link.js";
import type { BoxLinkEnv } from "./box-link.js";
import { freshPeonId } from "./peon-crypto.js";

const unavailable = () =>
  new PeonRefused({
    reason:
      "Box manager could not return packet.bundle. Check that the Worker and box service both support readPeonBundle, then retry.",
  });

const disconnected = () =>
  boxLinkFault("lost", {
    reason:
      "The box link dropped before packet.bundle was acknowledged. Retry readPeonBundle with the same peonId.",
  });

export const fetchPeonBundle = (
  env: BoxLinkEnv,
  { peonId }: typeof readPeonBundleContract.input.Type
) => {
  const link = boxLink(env);

  const read = (operationId?: string) =>
    Effect.gen(function* fetchBundle() {
      const request = yield* boxRequest(link, {
        method: "GET",
        target: `/v1/boxes/${peonId}/bundle`,
        operationId,
      });

      const transportFailure =
        link.mode === "signed" ? disconnected : unavailable;

      const response = yield* HttpClient.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "manual",
        }),
        Effect.mapError(transportFailure)
      );

      if (response.status === 404) {
        return yield* new PeonRefused({
          reason:
            "The box service does not support readPeonBundle yet. Restart the box service with the matching Mischief release, then retry.",
          httpStatus: 409,
        });
      }

      if (link.mode === "signed") {
        const failure = linkFailure(
          response.status,
          response.headers,
          `Signed box bundle returned HTTP ${response.status}. Check the link and retry readPeonBundle.`
        );

        if (failure !== null) {
          return yield* Effect.fail(failure);
        }
      }

      const ok = yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.mapError(unavailable)
      );

      const text = yield* ok.text.pipe(Effect.mapError(transportFailure));

      // oxlint-disable-next-line typescript/no-unsafe-assignment -- Effect Schema's JSON decoder reports a provider-specific error type at this boundary.
      const decoded = yield* Schema.decodeEffect(
        Schema.fromJsonString(PeonBundle)
      )(text).pipe(Effect.mapError(() => unavailable()));

      // oxlint-disable-next-line typescript/no-unsafe-return -- The decoded value is constrained by PeonBundle immediately above.
      return decoded;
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
                  Predicate.isTagged(failure, "PeonRefused") &&
                  isBoxLinkFault(failure) &&
                  failure.linkFailure === "lost",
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
