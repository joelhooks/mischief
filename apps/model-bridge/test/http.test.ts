import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Layer, Logger, Redacted, Ref } from "effect";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import { TestClock } from "effect/testing";

import { BridgeFailure } from "../src/bridge-failure.js";
import { Bridge } from "../src/bridge.js";
import { monitorCatalogue } from "../src/catalogue.js";
import { bridgeRoutes } from "../src/http.js";
import { PiProcess } from "../src/pi-process.js";
import { completion, request } from "./fixtures.js";

const post = (body: typeof request, authorization: string) =>
  HttpClient.post("/v1/responses", {
    body: HttpBody.jsonUnsafe(body),
    headers: { authorization },
  });

it.effect(
  "a stalled poll expires both the ready and blocked rows on admission and health reads until the poll finishes",
  () =>
    Effect.gen(function* stalled() {
      const ready = "claude-opus-5-5";
      const blocked = "claude-opus-5-6";
      const gate = yield* Deferred.make<string>();
      const first = yield* Ref.make(true);

      const { health, admit } = yield* monitorCatalogue(
        Ref.getAndSet(first, false).pipe(
          Effect.flatMap((initial) =>
            initial
              ? Effect.succeed(`claude-bridge ${ready} 1M 128K yes`)
              : Deferred.await(gate)
          )
        )
      );

      const process = PiProcess.of({
        health,
        run: (input) => admit(input.model).pipe(Effect.as(completion)),
      });

      yield* HttpRouter.serve(bridgeRoutes(Redacted.make("test")), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(
          Bridge.layer.pipe(Layer.provide(Layer.succeed(PiProcess, process)))
        ),
        Layer.build
      );

      const check = HttpClient.get("/healthz").pipe(
        Effect.flatMap((r) => r.json)
      );

      yield* TestClock.adjust("9 minutes");
      expect((yield* post(request, "Bearer test")).status).toBe(200);
      expect(
        (yield* post({ ...request, model: blocked }, "Bearer test")).status
      ).toBe(400);
      expect(yield* check).toMatchObject({
        lastCheckAgeSeconds: 540,
        models: {
          [ready]: { state: "ready" },
          [blocked]: { state: "blocked" },
        },
      });
      yield* TestClock.adjust("61 seconds");

      for (const model of [ready, blocked] as const) {
        const response = yield* post({ ...request, model }, "Bearer test");
        expect(response.status).toBe(503);
        expect(response.headers["retry-after"]).toBe("120");
        expect(yield* response.text).toContain("10 minutes");
      }

      expect(yield* check).toMatchObject({
        lastCheckAgeSeconds: 601,
        models: {
          [ready]: { state: "unknown" },
          [blocked]: { state: "unknown" },
        },
      });
      yield* Deferred.succeed(gate, `claude-bridge ${ready} 1M 128K yes`);
      yield* TestClock.adjust(1);
      expect(yield* check).toMatchObject({
        lastCheckAgeSeconds: 0,
        models: {
          [ready]: { state: "ready" },
          [blocked]: { state: "blocked" },
        },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest))
);

it.effect(
  "the HTTP seam authenticates before starting Pi, returns typed failures and never logs prompts",
  () =>
    Effect.gen(function* httpSeam() {
      const logs: string[] = [];

      const logger = Logger.make(({ message }) => {
        logs.push(JSON.stringify(message));
      });

      let starts = 0;

      const process = PiProcess.of({
        health: Effect.succeed({
          lastCheckAgeSeconds: 0,
          models: { "claude-opus-5-5": null, "claude-opus-5-6": null },
        }),
        run: (input) => {
          starts += 1;

          return input.instructions === "fail"
            ? Effect.fail(
                new BridgeFailure({
                  message: "upstream failed",
                  retryAfter: 60,
                  status: 429,
                })
              )
            : Effect.succeed(completion);
        },
      });

      const key = Redacted.make("test-bearer-secret");
      yield* HttpRouter.serve(bridgeRoutes(key), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(
          Bridge.layer.pipe(Layer.provide(Layer.succeed(PiProcess, process)))
        ),
        Layer.provide(Logger.layer([logger])),
        Layer.build
      );
      const noAuth = yield* post(request, "Bearer wrong");
      expect(noAuth.status).toBe(401);
      expect(starts).toBe(0);

      const invalid = yield* HttpClient.post("/v1/responses", {
        body: HttpBody.jsonUnsafe({
          ...request,
          tools: [],
          unknownSecret: "must never log",
        }),
        headers: { authorization: "Bearer test-bearer-secret" },
      });

      expect(invalid.status).toBe(400);
      expect(yield* invalid.text).toContain("tools");
      expect(starts).toBe(0);
      const success = yield* post(request, "Bearer test-bearer-secret");
      expect(success.status).toBe(200);
      expect(yield* success.text).toContain("response.completed");

      const error = yield* post(
        { ...request, instructions: "fail" },
        "Bearer test-bearer-secret"
      );

      expect(error.status).toBe(429);
      expect(error.headers["retry-after"]).toBe("60");
      expect(starts).toBe(2);
      const health = yield* HttpClient.get("/healthz");
      expect(yield* health.json).toMatchObject({
        inFlight: 0,
        models: {
          "claude-opus-5-5": { state: "ready" },
          "claude-opus-5-6": { state: "ready" },
        },
        version: "0.1.0",
      });
      expect(logs.length).toBeGreaterThan(0);
      const logged = logs.join("\n");
      expect(logged).not.toContain("private review prompt");
      expect(logged).not.toContain("test-bearer-secret");
      expect(logged).not.toContain("must never log");
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest))
);
