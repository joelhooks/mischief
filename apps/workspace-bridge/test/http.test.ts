import {
  NodeCrypto,
  NodeHttpServer,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted, Ref, Logger, FileSystem } from "effect";
import type { Schema } from "effect";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import { TestClock } from "effect/testing";

import { Bridge, DOWNTIME_START, DOWNTIME_END } from "../src/bridge.js";
import { Exports } from "../src/exports.js";
import { bridgeRoutes } from "../src/http.js";
import { refusal } from "../src/protocol.js";
import { Runner } from "../src/runner.js";
import { Sandbox } from "../src/sandbox.js";
import { completion, request, image, piOutput } from "./fixtures.js";

const post = (body: Schema.Json, authorization = "Bearer workspace-key") =>
  HttpClient.post("/v1/responses", {
    body: HttpBody.jsonUnsafe(body),
    headers: { authorization },
  });

it.effect(
  "the bridge authenticates before admission, returns reasoned refusals, and preserves the Responses stream and load contract",
  () =>
    Effect.gen(function* seam() {
      const calls = yield* Ref.make(0);

      const bridge = Bridge.of({
        prepareFailures: Effect.succeed(2),
        inFlight: Effect.succeed(0),
        run: (input) =>
          Ref.update(calls, (count) => count + 1).pipe(
            Effect.andThen(
              input.instructions === "busy"
                ? Effect.fail(
                    refusal(
                      "Eight workspaces are busy. Retry this think later.",
                      503
                    )
                  )
                : Effect.succeed(completion)
            )
          ),
      });

      yield* HttpRouter.serve(bridgeRoutes(Redacted.make("workspace-key")), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(Layer.succeed(Bridge, bridge)),
        Layer.provide(NodeCrypto.layer),
        Layer.build
      );
      expect((yield* post(request, "Bearer wrong")).status).toBe(401);
      expect(yield* Ref.get(calls)).toBe(0);
      expect(
        (yield* post({
          ...request,
          workspace: { ...request.workspace, sha: "main" },
        })).status
      ).toBe(400);
      const wrongModel = yield* post({ ...request, model: "claude-sonnet-5" });
      expect(wrongModel.status).toBe(403);
      expect(yield* wrongModel.text).toContain(
        "Other Claude models are not enabled"
      );
      expect(yield* Ref.get(calls)).toBe(0);
      const busy = yield* post({ ...request, instructions: "busy" });
      expect(busy.status).toBe(503);
      expect(yield* busy.text).toContain("Retry");
      const success = yield* post(request);
      expect(success.status).toBe(200);
      expect(yield* success.text).toContain("response.completed");
      expect(yield* (yield* HttpClient.get("/healthz")).json).toEqual({
        prepareFailures: 2,
        queued: 0,
        running: 0,
        version: "0.1.0",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest))
);

const health = (count: number) =>
  Effect.gen(function* checkHealth() {
    expect(yield* (yield* HttpClient.get("/healthz")).json).toMatchObject({
      prepareFailures: count,
    });
  });

it.effect(
  "checkout alarms cross HTTP, stay private and clear only after progress on the affected repo",
  () =>
    Effect.gen(function* alarms() {
      const fs = yield* FileSystem.FileSystem;

      const root = yield* fs.makeTempDirectoryScoped({
        directory: process.cwd(),
        prefix: ".workspace-test-",
      });

      const errors: unknown[] = [];

      const logger = Logger.make(({ message, logLevel }) => {
        if (logLevel === "Error") {
          errors.push(message);
        }
      });

      const fault = yield* Ref.make("clone");

      const runner = Layer.succeed(
        Runner,
        Runner.of({
          run: (command) =>
            Effect.gen(function* execute() {
              const phase = yield* Ref.get(fault);

              if (command.args.includes(phase)) {
                return {
                  exit: phase === "run" ? 125 : 1,
                  stdout: "",
                  stderr: "must-not-log",
                };
              }

              if (command.args[0] === "clone") {
                yield* fs
                  .makeDirectory(command.args.at(-1) ?? "")
                  .pipe(Effect.orDie);
              }

              if (command.executable === "sha256sum") {
                return { exit: 0, stdout: `${"a".repeat(64)}  tree.tar` };
              }

              if (command.args[0] === "run") {
                return { exit: 0, stdout: piOutput };
              }

              return {
                exit: 0,
                stdout: command.executable === "du" ? "1\tcache\n" : "",
              };
            }),
        })
      );

      const repos = {
        [request.workspace.repo]: "must-not-log",
        "example/other": "must-not-log",
      };

      const sandbox = Sandbox.layer(image).pipe(
        Layer.provide(Exports.layer({ repos, root })),
        Layer.provide(runner)
      );

      yield* HttpRouter.serve(bridgeRoutes(Redacted.make("workspace-key")), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(Bridge.layer),
        Layer.provide(sandbox),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Logger.layer([logger])),
        Layer.build
      );

      yield* health(0);

      for (const [phase, status, step] of [
        ["clone", 503, "mirror_clone"],
        ["fetch", 503, "fetch"],
        ["cat-file", 400, "missing_commit"],
        ["ls-tree", 400, "export"],
        ["run", 503, "start"],
      ] as const) {
        yield* Ref.set(fault, phase);
        expect((yield* post(request)).status).toBe(status);
        yield* health(step === "missing_commit" ? 0 : 1);
        expect(errors.flat().at(-1)).toBe(
          JSON.stringify({
            event: "box_prepare_failed",
            repo: request.workspace.repo,
            step,
          })
        );
      }

      expect(errors.flat()).toHaveLength(5);
      yield* Ref.set(fault, "cat-file");
      expect((yield* post(request)).status).toBe(400);
      yield* health(1);
      yield* Ref.set(fault, "no-fault");
      expect(
        (yield* post({
          ...request,
          workspace: { ...request.workspace, repo: "example/other" },
        })).status
      ).toBe(200);
      yield* health(1);
      expect((yield* post(request)).status).toBe(200);
      yield* health(0);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))
    )
);

it.effect(
  "scheduled downtime is unavailable rather than queued and ends exactly at the published end",
  () =>
    Effect.gen(function* downtime() {
      const calls = yield* Ref.make(0);

      const sandbox = Sandbox.of({
        run: () =>
          Ref.update(calls, (count) => count + 1).pipe(Effect.as(completion)),
        prepareFailures: Effect.succeed(0),
        sweep: Effect.void,
      });

      yield* Effect.gen(function* service() {
        const bridge = yield* Bridge;
        yield* TestClock.setTime(DOWNTIME_START);
        expect((yield* Effect.flip(bridge.run(request))).status).toBe(503);
        yield* TestClock.setTime(DOWNTIME_END - 1);
        expect((yield* Effect.flip(bridge.run(request))).status).toBe(503);
        expect(yield* Ref.get(calls)).toBe(0);
        expect(yield* bridge.inFlight).toBe(0);
        yield* TestClock.setTime(DOWNTIME_END);
        expect((yield* bridge.run(request)).text).toBe("verdict");
        expect(yield* Ref.get(calls)).toBe(1);
      }).pipe(
        Effect.provide(Bridge.layer),
        Effect.provideService(Sandbox, sandbox)
      );
    })
);
