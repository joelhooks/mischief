import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Deferred, Effect, FileSystem, Layer, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";
import { TestClock } from "effect/testing";

import { bridgeServer } from "../src/bridge-server.js";
import { createServer } from "../src/server.js";
import { request } from "./fixtures.js";

it.effect(
  "the first connection during a slow catalogue check gets health and a retryable review response within one second",
  () =>
    Effect.gen(function* firstConnection() {
      const listening = yield* Deferred.make<number>();

      const layer = bridgeServer(
        {
          claude: "/unused/claude",
          cliproxyKey: Redacted.make("test"),
          cliproxyUrl: "https://cliproxy.invalid",
          extension: "/slow.ts",
          home: yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(),
          pi: `${import.meta.dirname}/fake-pi.ts`,
        },
        Redacted.make("test"),
        "127.0.0.1",
        0,
        () => {
          const server = createServer();
          server.once("listening", () => {
            const { port } = Schema.decodeUnknownSync(
              Schema.Struct({ port: Schema.Finite })
            )(server.address());

            Deferred.doneUnsafe(listening, Effect.succeed(port));
          });

          return server;
        }
      );

      yield* Layer.launch(layer).pipe(Effect.forkScoped);
      const base = `http://127.0.0.1:${yield* Deferred.await(listening)}`;

      const [health, review] = yield* Effect.all(
        [
          HttpClient.get(`${base}/healthz`).pipe(Effect.flatMap((r) => r.json)),
          HttpClient.post(`${base}/v1/responses`, {
            body: HttpBody.jsonUnsafe(request),
            headers: { authorization: "Bearer test" },
          }),
        ],
        { concurrency: "unbounded" }
      ).pipe(Effect.timeout("1 second"));

      expect(health).toMatchObject({ lastCheckAgeSeconds: null });
      expect(review.status).toBe(503);
      expect(review.headers["retry-after"]).toBe("120");
    }).pipe(
      Effect.scoped,
      // @effect-diagnostics-next-line unstableApiUsage:off -- Independent loopback client must start before the server layer finishes building.
      Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
      TestClock.withLive
    ),
  10_000
);
