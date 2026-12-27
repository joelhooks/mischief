import { PeonBundle, PeonBundleRefusalCode, PeonRefused } from "@mischief/core";
import type { readPeonBundleContract } from "@mischief/core";
import { Duration, Effect, Option, Schedule, Schema } from "effect";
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

const bundleFailure = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      code: PeonBundleRefusalCode,
      size: Schema.optionalKey(Schema.Finite),
    }),
  })
);

export const bundleRefusal = (
  code: typeof PeonBundleRefusalCode.Type,
  httpStatus: number,
  size?: number
) => {
  const reasons = {
    BundleBoxMissing:
      "The box does not exist on this manager. Call listPeons and check the box host.",
    BundleBoxUnavailable:
      "The box is busy or unavailable. Call inspectPeon and retry readPeonBundle when idle or suspended.",
    BundleBoxRunning:
      "A running prompt may still be writing packet.bundle. Retry readPeonBundle after it finishes.",
    BundleBoxHibernated:
      "Reading a hibernated box would unpack its full home. Call resumePeon first, then retry readPeonBundle.",
    BundleMissing:
      "No packet.bundle exists. Write /home/peon/packet.bundle and retry readPeonBundle.",
    BundleUnsafe:
      "The box home or packet.bundle cannot be opened safely. Check permissions and remove symlinks before retrying readPeonBundle.",
    BundleChanged:
      "packet.bundle changed during the read. Wait for writes to finish and retry readPeonBundle.",
    BundleNotRegular:
      "packet.bundle is not a regular file. Replace it with a regular file and retry readPeonBundle.",
    BundleTooLarge: `packet.bundle ${size === undefined ? "" : `is ${size} bytes and `}exceeds 5242880 bytes. Reduce it and retry readPeonBundle.`,
  };

  const details = { bundleCode: code, httpStatus, reason: reasons[code] };

  return new PeonRefused(
    size === undefined ? details : { ...details, bundleSize: size }
  );
};

const refusalFromResponse = (response: {
  readonly status: number;
  readonly text: string;
}) =>
  Option.match(Schema.decodeOption(bundleFailure)(response.text), {
    onNone: () =>
      response.status === 404
        ? new PeonRefused({
            httpStatus: 404,
            reason:
              "The box service returned an uncoded bundle refusal. Restart it with the matching Mischief release, then retry readPeonBundle.",
          })
        : unavailable(),
    onSome: ({ error: { code, size } }) =>
      bundleRefusal(code, response.status, size),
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

      if (link.mode === "signed" && response.status !== 404) {
        const failure = linkFailure(
          response.status,
          response.headers,
          `Signed box bundle returned HTTP ${response.status}. Check the link and retry readPeonBundle.`
        );

        if (failure !== null) {
          return yield* failure;
        }
      }

      if (response.status >= 400) {
        return yield* refusalFromResponse({
          status: response.status,
          text: yield* response.text.pipe(Effect.mapError(transportFailure)),
        });
      }

      const ok = yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.mapError(unavailable)
      );

      const text = yield* ok.text.pipe(Effect.mapError(transportFailure));

      return yield* Schema.decodeEffect(Schema.fromJsonString(PeonBundle))(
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
      : read()
  ).pipe(Effect.provide(FetchHttpClient.layer));
};
