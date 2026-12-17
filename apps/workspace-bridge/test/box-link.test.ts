import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { createServer } from "@mischief/model-bridge/server";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Redacted,
  Predicate,
  Ref,
  Schema,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { TestClock } from "effect/testing";

import { boxRequest } from "../../worker/src/box-link.js";
import { BoxLinkPins, boxLinkRoutes } from "../src/box/link-http.js";
import { BoxLinkLedger } from "../src/box/link-ledger.js";
import { ADMIT_PATH, RECORD_PATH } from "../src/box/spend-protocol.js";

const serverOptions = { disableListenLog: true, disableLogger: true };

const controlKey = Redacted.make("fixture-control-bearer");

const spendKey = Redacted.make("fixture-spend-bearer");

const template = {
  tools: "all",
  model: "sol",
  thinking: "low",
  limits: { cpus: 1, memory: "1g", pids: 10 },
  workspace: { repo: "example/box", sha: "a".repeat(40) },
};

const SignerKey = Schema.Struct({
  crv: Schema.Literal("P-256"),
  kty: Schema.Literal("EC"),
  x: Schema.String,
  y: Schema.String,
  d: Schema.String,
});

const signerFixture = Effect.fn("fixture.boxKey")(function* signerFixture(
  scope: "control" | "spend"
) {
  const pair = yield* Effect.promise(
    // @effect-diagnostics-next-line asyncFunction:off -- The overloaded WebCrypto fixture requires a typed Promise thunk.
    async () =>
      await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"]
      )
  );

  const key = yield* Effect.promise(
    // @effect-diagnostics-next-line asyncFunction:off -- The overloaded JWK export requires a typed Promise thunk.
    async () => await crypto.subtle.exportKey("jwk", pair.privateKey)
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(SignerKey)));

  const issuer = `did:web:${scope}.test.invalid`;

  return {
    pin: { issuer, scope, x: key.x, y: key.y },
    link: {
      mode: "signed",
      signer: JSON.stringify({ issuer, key }),
      url: "https://boxes.test.invalid",
    } as const,
  };
});

const fakeManager = Effect.gen(function* fakeManager() {
  const calls = yield* Ref.make<
    readonly {
      readonly method: string;
      readonly target: string;
      readonly authorization: string | undefined;
      readonly json: string;
      readonly operation: string | undefined;
    }[]
  >([]);

  const routes = HttpRouter.add(
    "*",
    "/*",
    Effect.gen(function* observe() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const json = yield* request.text;
      yield* Ref.update(calls, (seen) => [
        ...seen,
        {
          method: request.method,
          target: request.url,
          json,
          authorization: request.headers.authorization,
          operation: request.headers["x-mischief-box-operation"],
        },
      ]);

      if (request.url.endsWith("/export")) {
        return HttpServerResponse.empty({
          status: 307,
          headers: { location: "/v1/boxes/redirected" },
        });
      }

      return HttpServerResponse.jsonUnsafe({ target: request.url });
    })
  );

  const port = yield* startServer(HttpRouter.serve(routes, serverOptions));

  return { port, calls: Ref.get(calls) };
});

const startServer = <A, E, R>(server: Layer.Layer<A, E, R>) =>
  server.pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 })
    ),
    Layer.build,
    // @effect-diagnostics-next-line unstableApiUsage:off -- The TCP seam uses the actual bound port, never a guessed test port.
    Effect.map((built) => Context.get(built, HttpServer.HttpServer).address),
    Effect.flatMap((address) =>
      Predicate.isTagged(address, "InetAddressV4")
        ? Effect.succeed(address.port)
        : Effect.die("Expected an ephemeral TCP test listener")
    )
  );

const fixture = Effect.gen(function* fixture() {
  const control = yield* signerFixture("control");
  const spend = yield* signerFixture("spend");
  const manager = yield* fakeManager;
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();

  const pins = yield* Schema.decodeEffect(BoxLinkPins)(
    JSON.stringify([control.pin, spend.pin])
  );

  const boot = startServer(
    HttpRouter.serve(
      boxLinkRoutes({ managerPort: manager.port, pins, controlKey, spendKey }),
      serverOptions
    ).pipe(Layer.provide(BoxLinkLedger.layer(`${dir}/box-link.sqlite`)))
  );

  return { boot, control, spend, calls: manager.calls };
});

const send = (
  port: number,
  request: HttpClientRequest.HttpClientRequest,
  target?: string
) =>
  HttpClient.execute(
    HttpClientRequest.setUrl(
      request,
      `http://127.0.0.1:${port}${target ?? new URL(request.url).pathname}`
    )
  );

const signed = (
  link: Parameters<typeof boxRequest>[0],
  target: string,
  payload?: Schema.Json,
  operationId?: string
) =>
  boxRequest(link, {
    target,
    method: payload === undefined ? "GET" : "POST",
    json: payload === undefined ? undefined : JSON.stringify(payload),
    operationId,
  });

const provideTest = Effect.provide(
  Layer.merge(NodeServices.layer, FetchHttpClient.layer)
);

it.effect(
  "the signed link forwards create, prompt, inspect and tail with only the loopback credential",
  () =>
    Effect.gen(function* accepted() {
      const { boot, control, spend, calls } = yield* fixture;
      const port = yield* boot;
      const id = "attempt-1";
      const permit = "123e4567-e89b-42d3-a456-426614174000";

      const steps = [
        yield* signed(
          control.link,
          "/v1/boxes",
          { peonId: "demo", requestId: id, template },
          id
        ),
        yield* signed(
          control.link,
          "/v1/boxes/demo/prompt",
          { requestId: "turn-1", text: "Hi 🐀" },
          "turn-1"
        ),
        yield* signed(control.link, "/v1/boxes/demo"),
        yield* signed(control.link, "/v1/boxes/demo/tail", { sinceId: "b10" }),
        yield* signed(
          spend.link,
          ADMIT_PATH,
          { peer: "192.0.2.1", requestId: permit, tokens: 100 },
          permit
        ),
        yield* signed(
          spend.link,
          RECORD_PATH,
          { receipt: permit, tokens: 1 },
          "record-1"
        ),
      ];

      for (const step of steps) {
        const response = yield* send(port, step);
        expect(response.status).toBe(200);
        expect(yield* response.json).toEqual({
          target: new URL(step.url).pathname,
        });
      }

      expect(
        (yield* calls).map(({ authorization, operation, target }) => ({
          authorization,
          operation,
          target,
        }))
      ).toEqual(
        steps.map((step, index) => ({
          authorization: `Bearer ${Redacted.value(index < 4 ? controlKey : spendKey)}`,
          operation: undefined,
          target: new URL(step.url).pathname,
        }))
      );
      expect((yield* calls)[1]?.json).toContain("Hi 🐀");
    }).pipe(provideTest)
);

it.effect(
  "the ingress refuses unsigned, wrong-scope, expired, altered, unknown and oversized requests before the manager",
  () =>
    Effect.gen(function* refused() {
      const { boot, control, spend, calls } = yield* fixture;
      const port = yield* boot;
      const prompt = "/v1/boxes/demo/prompt";

      const expired = yield* signed(
        control.link,
        prompt,
        { requestId: "expired", text: "test" },
        "expired"
      );

      yield* TestClock.adjust("61 seconds");
      const body = { requestId: "turn-1", text: "original" };
      const valid = yield* signed(control.link, prompt, body, body.requestId);

      const wrongScope = yield* signed(
        spend.link,
        prompt,
        body,
        body.requestId
      );

      const invalidId = yield* signed(control.link, prompt, body, "other-id");

      const unknown = yield* signed(
        control.link,
        "/v1/boxes/demo/not-declared",
        body,
        body.requestId
      );

      const large = "x".repeat(8 * 1024 * 1024 + 1);

      const chunked = HttpClientRequest.bodyStream(
        valid,
        Stream.make(new TextEncoder().encode(large)),
        { contentType: "application/json" }
      );

      const trials = [
        { request: HttpClientRequest.post(prompt), status: 401 },
        {
          request: HttpClientRequest.setHeader(
            valid,
            "authorization",
            "Bearer fixture-control-bearer"
          ),
          status: 401,
        },
        { request: wrongScope, status: 403 },
        { request: expired, status: 401 },
        { request: valid, status: 401, target: `${prompt}?changed=true` },
        { request: valid, status: 401, target: "/v1/boxes/other/prompt" },
        {
          request: HttpClientRequest.bodyText(
            valid,
            JSON.stringify({ ...body, text: "altered" })
          ),
          status: 401,
        },
        { request: invalidId, status: 400 },
        { request: unknown, status: 404 },
        { request: HttpClientRequest.bodyText(valid, large), status: 413 },
        { request: chunked, status: 413 },
      ];

      for (const { request, status, target } of trials) {
        const response = yield* send(
          port,
          request,
          target ?? (request.url === prompt ? prompt : undefined)
        );

        expect(response.status).toBe(status);
      }

      expect(yield* calls).toEqual([]);
    }).pipe(provideTest)
);

it.effect(
  "a restart preserves the nonce and operation fingerprints; a fresh nonce redrives unchanged bytes",
  () =>
    Effect.gen(function* restart() {
      const { boot, control, calls } = yield* fixture;
      const target = "/v1/boxes/demo/prompt";
      const body = { requestId: "turn-1", text: "unchanged" };

      const original = yield* signed(
        control.link,
        target,
        body,
        body.requestId
      );

      yield* Effect.scoped(
        Effect.gen(function* first() {
          expect((yield* send(yield* boot, original)).status).toBe(200);
        })
      );

      const restarted = yield* boot;
      expect((yield* send(restarted, original)).status).toBe(409);

      const edited = yield* signed(
        control.link,
        target,
        { ...body, text: "changed" },
        body.requestId
      );

      expect((yield* send(restarted, edited)).status).toBe(409);
      expect(yield* calls).toHaveLength(1);
      const redrive = yield* signed(control.link, target, body, body.requestId);
      expect(redrive.headers.authorization).not.toBe(
        original.headers.authorization
      );
      const reply = yield* send(restarted, redrive);
      expect(reply.status).toBe(200);
      expect(yield* reply.json).toEqual({ target });
      expect(yield* calls).toHaveLength(2);
    }).pipe(provideTest)
);

it.effect("a loopback redirect never follows or returns a Location", () =>
  Effect.gen(function* redirect() {
    const { boot, control, calls } = yield* fixture;
    const id = "export-1";

    const reply = yield* send(
      yield* boot,
      yield* signed(
        control.link,
        "/v1/boxes/demo/export",
        { requestId: id },
        id
      )
    );

    expect(reply.status).toBe(502);
    expect(reply.headers.location).toBeUndefined();
    expect(yield* calls).toHaveLength(1);
  }).pipe(provideTest)
);
