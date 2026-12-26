import { NodeHttpClient, NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { createServer } from "@mischief/model-bridge/server";
import { Effect, Layer, Logger, Redacted, Ref, Tracer } from "effect";
import {
  HttpBody,
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
} from "effect/http";

import { FullProxy, fullProxyRoutes } from "../src/full-proxy.js";
import { Proxy, proxyRoutes } from "../src/proxy.js";
import { capturedBody, capturedHeaders } from "./messages-fixture.js";

const sol = "gpt-6.1-sol";

const legacy = "claude-opus-5-5";

const next = "claude-opus-5-6";

const unknown = "must-not-log";

for (const full of [false, true]) {
  const key = full ? "MISCHIEF_PEON_FULL_MODELS" : "MISCHIEF_PEON_MODELS";
  it.effect.each([
    {
      label: "legacy",
      list: [sol, legacy],
      models: [sol, legacy],
      positions: [],
      missing: [],
    },
    {
      label: "expanded",
      list: [sol, legacy, next],
      models: [sol, legacy, next],
      positions: [],
      missing: [],
    },
    {
      label: "full-only Responses models",
      list: [sol, legacy, "gpt-6.2-sol", "gpt-6.3-astra"],
      models: full
        ? [sol, legacy, "gpt-6.2-sol", "gpt-6.3-astra"]
        : [sol, legacy],
      positions: full ? [] : [2, 3],
      missing: [],
    },
    {
      label: "one unknown",
      list: [sol, unknown, legacy, next],
      models: [sol, legacy, next],
      positions: [1],
      missing: [],
    },
    {
      label: "duplicate and non-text",
      list: [legacy, legacy, null, {}, sol],
      models: [legacy, sol],
      positions: [1, 2, 3],
      missing: [],
    },
    {
      label: "no Sol",
      list: [legacy],
      models: [legacy],
      positions: [],
      missing: [sol],
    },
    {
      label: "no frozen Opus",
      list: [sol, next],
      models: [sol, next],
      positions: [],
      missing: [legacy],
    },
  ])(
    `${key} serves only the usable models: $label`,
    ({ list, models, positions, missing }) =>
      Effect.gen(function* proxyHealth() {
        const logs: unknown[] = [];

        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Error") {
            logs.push(message);
          }
        });

        const calls = yield* Ref.make(0);
        const admissions = yield* Ref.make(0);

        const client = HttpClient.make((request) =>
          Ref.update(calls, (n) => n + 1).pipe(
            Effect.as(
              HttpClientResponse.fromWeb(
                request,
                new Response("ok", {
                  headers: { "content-type": "text/event-stream" },
                })
              )
            )
          )
        );

        const config = {
          key: Redacted.make("host-key"),
          models: JSON.stringify(list),
          upstream: "http://provider.test",
          spend: () =>
            Ref.update(admissions, (n) => n + 1).pipe(Effect.as(undefined)),
        };

        const options = { disableListenLog: true, disableLogger: true };

        const server = full
          ? HttpRouter.serve(fullProxyRoutes, options).pipe(
              Layer.provide(FullProxy.layer(config))
            )
          : HttpRouter.serve(proxyRoutes, options).pipe(
              Layer.provide(Proxy.layer(config, client))
            );

        yield* server.pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
          Layer.provide(Logger.layer([logger])),
          Layer.build
        );
        const response = yield* HttpClient.get("/healthz");
        const degraded = positions.length + missing.length > 0;
        expect(response.status).toBe(200);
        expect(yield* response.json).toEqual({
          models,
          dropped: positions.length,
          missing,
          status: degraded ? "degraded" : "ok",
        });
        expect(yield* Ref.get(calls)).toBe(0);
        expect(yield* Ref.get(admissions)).toBe(0);
        expect(logs).toHaveLength(degraded ? 1 : 0);

        if (degraded) {
          const line = JSON.stringify(logs);
          expect(line).not.toContain(unknown);
          expect(line).toContain("peon_proxy_models_degraded");
          expect(line).toContain(key);
          expect(logs.flat()).toEqual([
            JSON.stringify({
              event: "peon_proxy_models_degraded",
              setting: key,
              positions,
              missing,
              models,
            }),
          ]);
        }

        for (const model of [
          unknown,
          sol,
          legacy,
          next,
          "gpt-6.2-sol",
          "gpt-6.3-astra",
        ]) {
          const result = yield* model.startsWith("gpt-") || model === unknown
            ? HttpClient.post("/v1/responses", {
                body: HttpBody.jsonUnsafe({ model, input: [], stream: true }),
              })
            : HttpClient.post("/v1/messages", {
                body: HttpBody.jsonUnsafe({ ...capturedBody, model }),
                headers: capturedHeaders,
              });

          const text = yield* result.text;
          expect(result.status, `${model}: ${text}`).toBe(
            models.includes(model) ? 200 : 403
          );
          expect(text).not.toContain(unknown);
        }

        expect(yield* Ref.get(calls)).toBe(models.length);
        expect(yield* Ref.get(admissions)).toBe(models.length);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          // @effect-diagnostics-next-line unstableApiUsage:off -- The Fetch test client adds browser headers forbidden by the pinned Messages contract.
          HttpServer.layerTestClient.pipe(
            Layer.provide(NodeHttpClient.layerNodeHttp),
            Layer.provideMerge(
              NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 })
            )
          )
        ),
        Effect.provideService(Tracer.DisablePropagation, true)
      )
  );
}
