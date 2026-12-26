import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { ProviderUnavailable, Thinker } from "@mischief/core";
import { BridgeFailure } from "@mischief/model-bridge/bridge-failure";
import { gatewayThinkerOptions, piThinker } from "@mischief/thinking";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Predicate,
  Redacted,
  Ref,
  Schema,
  Scope,
} from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
} from "effect/http";

import { createStartingBridge, serveBridge } from "../src/bridge-server.js";
import { Bridge } from "../src/bridge.js";
import { Exports } from "../src/exports.js";
import { Runner } from "../src/runner.js";
import { Sandbox } from "../src/sandbox.js";
import { digest, image, name, piOutput, request, sha } from "./fixtures.js";
import { observedServer } from "./server-fixture.js";

const key = Redacted.make("workspace-key");

const provideTest = Effect.provide(
  Layer.mergeAll(
    NodeServices.layer,
    SecureRandom.layerWebCrypto,
    FetchHttpClient.layer
  )
);

const hostFixture = Effect.gen(function* hostFixture() {
  const fs = yield* FileSystem.FileSystem;

  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "workspace-bridge-" })
  );

  const checkout = `${root}/${sha}`;
  yield* fs.makeDirectory(checkout);
  const commands = yield* Ref.make<readonly string[]>([]);
  const listing = yield* Deferred.make<undefined>();
  const release = yield* Deferred.make<undefined>();

  const start = Effect.fnUntraced(function* start(options: {
    readonly before?: (command: string) => Effect.Effect<void>;
    readonly listExit?: number;
    readonly port?: number;
  }) {
    const runner = Runner.of({
      run: ({ args }) =>
        Effect.gen(function* fakeDocker() {
          const command = args[0] ?? "";
          yield* Ref.update(commands, (seen) => [...seen, command]);
          yield* options.before?.(command) ?? Effect.void;

          if (command === "ps") {
            yield* Deferred.succeed(listing, undefined);
            yield* Deferred.await(release);

            return {
              exit: options.listExit ?? 0,
              stdout: "0123456789ab\n",
            };
          }

          if (command === "inspect") {
            return { exit: 0, stdout: `/${name}\n` };
          }

          return { exit: 0, stdout: command === "run" ? piOutput : "" };
        }),
    });

    const server = yield* observedServer(createStartingBridge);

    const layer = serveBridge({
      key,
      makeServer: server.makeServer,
      port: options.port ?? 0,
      services: Bridge.layer.pipe(
        Layer.provide(Sandbox.layer(image)),
        Layer.provide(
          Layer.succeed(
            Exports,
            Exports.of({
              checkout: () => Effect.succeed({ digest, path: checkout }),
              gc: Effect.void,
            })
          )
        ),
        Layer.provide(Layer.succeed(Runner, runner))
      ),
    });

    return { layer, port: server.port };
  });

  return {
    commands: Ref.get(commands),
    listing: Deferred.await(listing),
    release: Deferred.succeed(release, undefined),
    start,
  };
});

const health = (port: number) =>
  HttpClient.get(`http://127.0.0.1:${port}/healthz`).pipe(
    Effect.tap((response) => response.text)
  );

const Refused = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      message: Schema.String,
      type: Schema.Literal("workspace_bridge_error"),
    }),
  })
);

it.effect(
  "requests during start-up are refused at once, and a plan's think is held and then answered once",
  () =>
    Effect.gen(function* earlyThink() {
      const host = yield* hostFixture;
      const bridge = yield* host.start({});
      const booting = yield* Layer.build(bridge.layer).pipe(Effect.forkScoped);
      const port = yield* bridge.port;
      yield* host.listing;
      const url = `http://127.0.0.1:${port}/v1/responses`;

      for (const early of [
        HttpClientRequest.get(`http://127.0.0.1:${port}/healthz`),
        HttpClientRequest.post(url, { body: HttpBody.jsonUnsafe(request) }),
      ]) {
        const response = yield* HttpClient.execute(early);
        expect(response.status).toBe(503);
        expect(response.headers["retry-after"]).toMatch(/^[1-9]\d*$/u);

        const { error } = yield* Schema.decodeEffect(Refused)(
          yield* response.text,
          { onExcessProperty: "error" }
        );

        expect(error.message).toContain("workspace bridge is starting");
      }

      const thinker = yield* Layer.build(
        piThinker(
          gatewayThinkerOptions(() => Effect.succeed(new MemoryStorage()), {
            apiKey: Redacted.make("gateway-key"),
            baseUrl: "https://gateway.invalid/v1",
            workspaceBridge: { apiKey: key, baseUrl: url },
          })
        )
      );

      const think = Thinker.use((model) =>
        model.think({
          agent: {
            model: "sol",
            thinking: "medium",
            tools: [...request.tools],
            workspace: request.workspace,
          },
          ceiling: "high",
          epoch: 0,
          key: "review",
          prompt: "Read this fixture",
          runId: "early-think",
          visit: 1,
        })
      ).pipe(Effect.provide(thinker));

      const held = yield* Effect.flip(think);
      expect(held).toBeInstanceOf(ProviderUnavailable);
      expect(held).toMatchObject({ provider: "workspace bridge", status: 503 });
      expect(yield* host.commands).toEqual(["ps"]);

      yield* host.release;
      yield* Fiber.join(booting);
      expect((yield* think).output).toBe("verdict");
      expect(
        (yield* host.commands).filter((command) => command === "run")
      ).toHaveLength(1);
    }).pipe(provideTest)
);

it.effect(
  "requests sent without a pause while the bridge becomes ready all get one answer",
  () =>
    Effect.gen(function* changeover() {
      const host = yield* hostFixture;
      const bridge = yield* host.start({});
      const booting = yield* Layer.build(bridge.layer).pipe(Effect.forkScoped);
      const port = yield* bridge.port;
      yield* host.listing;

      const refusedOnce = yield* Effect.forEach([1, 2, 3, 4], () =>
        Deferred.make<undefined>()
      );

      const callers = yield* Effect.forEach(
        refusedOnce,
        Effect.fnUntraced(function* keepAsking(asked) {
          const statuses: number[] = [];

          while (statuses.filter((status) => status !== 503).length < 5) {
            const { status } = yield* health(port);
            statuses.push(status);
            yield* Deferred.succeed(asked, undefined);
          }

          return statuses;
        }),
        { concurrency: "unbounded" }
      ).pipe(Effect.forkScoped);

      yield* Effect.forEach(refusedOnce, Deferred.await, { discard: true });
      yield* host.release;
      yield* Fiber.join(booting);

      for (const statuses of yield* Fiber.join(callers)) {
        const ready = statuses.indexOf(200);
        expect(ready).toBeGreaterThan(0);
        expect(new Set(statuses.slice(0, ready))).toEqual(new Set([503]));
        expect(new Set(statuses.slice(ready))).toEqual(new Set([200]));
      }
    }).pipe(provideTest)
);

it.effect(
  "a second bridge on the same port fails before it can clear the first one's containers",
  () =>
    Effect.gen(function* secondBridge() {
      const first = yield* hostFixture;
      const live = yield* first.start({});
      yield* first.release;
      yield* Layer.build(live.layer);
      const port = yield* live.port;

      const second = yield* hostFixture;
      yield* second.release;
      const late = yield* second.start({ port });
      const failure = yield* Effect.flip(Layer.launch(late.layer));
      expect(Predicate.isTagged(failure, "ServeError")).toBe(true);
      expect(failure).toMatchObject({ cause: { code: "EADDRINUSE" } });
      expect(yield* second.commands).toEqual([]);
      expect((yield* health(port)).status).toBe(200);
    }).pipe(provideTest)
);

it.effect(
  "a bridge that can't list containers closes its port and fails instead of staying in start-up",
  () =>
    Effect.gen(function* failedStart() {
      const host = yield* hostFixture;
      const bridge = yield* host.start({ listExit: 1 });
      const running = yield* Layer.launch(bridge.layer).pipe(Effect.forkScoped);
      const port = yield* bridge.port;
      yield* host.listing;
      expect((yield* health(port)).status).toBe(503);
      yield* host.release;
      expect(yield* Effect.flip(Fiber.join(running))).toBeInstanceOf(
        BridgeFailure
      );
      const { reason } = yield* Effect.flip(health(port));
      expect(Predicate.isTagged(reason, "TransportError")).toBe(true);
    }).pipe(provideTest)
);

it.effect(
  "a stop ends running and waiting calls without a pause, and a request on an open connection starts nothing",
  () =>
    Effect.gen(function* stopWithCalls() {
      const host = yield* hostFixture;
      const running = yield* Deferred.make<undefined>();
      const removing = yield* Deferred.make<undefined>();
      const removed = yield* Deferred.make<undefined>();

      const bridge = yield* host.start({
        before: (command) => {
          if (command === "run") {
            return Deferred.succeed(running, undefined).pipe(
              Effect.andThen(Effect.never)
            );
          }

          return command === "rm" && Deferred.isDoneUnsafe(running)
            ? Deferred.succeed(removing, undefined).pipe(
                Effect.andThen(Deferred.await(removed))
              )
            : Effect.void;
        },
      });

      const process = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(process, Exit.void));
      yield* host.release;
      yield* Layer.buildWithScope(bridge.layer, process);
      const port = yield* bridge.port;

      const think = HttpClientRequest.post(
        `http://127.0.0.1:${port}/v1/responses`
      ).pipe(
        HttpClientRequest.bearerToken(key),
        HttpClientRequest.bodyJsonUnsafe(request),
        HttpClient.execute,
        Effect.flatMap((response) =>
          response.text.pipe(
            Effect.map((body) => ({ body, status: response.status }))
          )
        )
      );

      const first = yield* think.pipe(Effect.forkScoped);
      yield* Deferred.await(running);

      const connection = yield* Layer.build(
        NodeHttpClient.layerUndiciOptions({ connections: 1 })
      );

      const second = yield* think.pipe(
        Effect.provide(connection),
        Effect.forkScoped
      );

      yield* HttpClient.get(`http://127.0.0.1:${port}/healthz`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.repeat({ until: (body) => body.includes('"running":2') })
      );

      const stopping = yield* Scope.close(process, Exit.void).pipe(
        Effect.forkScoped({ startImmediately: true })
      );

      yield* Deferred.await(removing);
      const waited = yield* Fiber.join(second);
      expect(waited.status).toBe(503);
      expect(waited.body).not.toContain('"code"');

      const late = yield* think.pipe(Effect.provide(connection));
      expect(late.status).toBe(503);

      const { error } = yield* Schema.decodeEffect(Refused)(late.body, {
        onExcessProperty: "error",
      });

      expect(error.message).toContain("workspace bridge is stopping");
      expect(stopping.pollUnsafe()).toBeUndefined();

      yield* Deferred.succeed(removed, undefined);
      expect((yield* Fiber.join(first)).status).toBe(503);
      yield* Fiber.join(stopping);
      expect(
        (yield* host.commands).filter((command) => command === "run")
      ).toHaveLength(1);
    }).pipe(provideTest)
);
