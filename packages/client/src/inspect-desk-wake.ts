import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { DeskInspection, DeskName } from "@mischief/core/desk-wake";
import { importSigning } from "@rat-king/mailbox-client";
import { serviceToken } from "@rat-king/mailbox-client/auth";
import { Clock, Console, Effect, Layer, Schema } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { Host } from "./client.js";
import { loadWakeOperatorIdentity } from "./identity.js";

const usage =
  "Run node packages/client/dist/inspect-desk-wake.js <trusted HTTP(S) origin> <Worker DID> <project/desk>. Pass no credentials in the arguments.";

export const inspectDeskWake = Effect.fn("inspectDeskWake")(
  function* inspect(argv: readonly string[], executable?: string) {
    const [endpoint, did, name] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.String, Schema.String, DeskName])
    )(argv).pipe(Effect.mapError(() => usage));

    const host = yield* Schema.decodeEffect(Host)({
      audience: `${did}#mischief`,
      endpoint,
    }).pipe(Effect.mapError(() => usage));

    const identity = yield* loadWakeOperatorIdentity(executable).pipe(
      Effect.mapError(({ reason }) => reason)
    );

    const key = yield* importSigning(identity).pipe(
      Effect.mapError(
        () => "The wake operator identity has no usable signing key."
      )
    );

    const http = HttpClient.withScope(yield* HttpClient.HttpClient);

    const request = HttpClientRequest.post(
      new URL("/inspectDeskWake", host.endpoint)
    ).pipe(
      HttpClientRequest.bodyText(JSON.stringify({ name }), "application/json")
    );

    const send = (outbound: HttpClientRequest.HttpClientRequest) =>
      http.execute(outbound).pipe(
        Effect.timeout("10 seconds"),
        Effect.mapError(
          () => "inspectDeskWake did not reach the configured Worker origin."
        )
      );

    const unsigned = yield* send(request).pipe(
      Effect.map(({ status }) => status),
      Effect.scoped
    );

    if (unsigned !== 401) {
      return yield* Effect.fail(
        `Unsigned inspectDeskWake returned ${unsigned}, expected 401. Check the Worker origin before retrying.`
      );
    }

    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const random = yield* SecureRandom.SecureRandom;

    const token = yield* serviceToken(
      {
        aud: host.audience,
        exp: iat + 60,
        iat,
        iss: identity.did,
        jti: yield* random.uuidV4(),
        lxm: "sh.mschf.mischief.inspectDeskWake",
      },
      key
    ).pipe(
      Effect.mapError(() => "Could not sign the inspectDeskWake request.")
    );

    const signed = yield* send(
      request.pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${token}`)
      )
    );

    if (signed.status !== 200) {
      return yield* Effect.fail(
        `Signed inspectDeskWake returned ${signed.status}, expected 200. Verify the Worker's operator grant, audience and desk wake configuration before retrying.`
      );
    }

    const data = yield* signed.json.pipe(
      Effect.timeout("10 seconds"),
      Effect.flatMap(Schema.decodeUnknownEffect(DeskInspection)),
      Effect.mapError(
        () => "inspectDeskWake did not return a valid desk wake inspection."
      )
    );

    return yield* Console.log(
      JSON.stringify({
        invalidLeaseCount: data.consecutiveInvalidLeaseChecks ?? null,
        lastRefusalAtPresent: data.lastRefusal?.at !== undefined,
        lastRefusalPermanent: data.lastRefusal?.permanent ?? null,
        lastRefusalPresent: data.lastRefusal !== undefined,
        retryableLeaseCount: data.consecutiveRetryableLeaseRefusals ?? null,
        signed: signed.status,
        state: data.state,
        unsigned,
      })
    );
  },
  Effect.scoped,
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.tapError((failure) => Console.error(failure))
);

if (import.meta.main) {
  NodeRuntime.runMain(
    inspectDeskWake(process.argv.slice(2)).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          SecureRandom.layerWebCrypto,
          FetchHttpClient.layer
        )
      )
    ),
    { disableErrorReporting: true }
  );
}
