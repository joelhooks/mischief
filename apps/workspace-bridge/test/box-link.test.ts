import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Redacted, Ref, Stream } from "effect";
import {
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { TestClock } from "effect/testing";

import { ADMIT_PATH, RECORD_PATH } from "../src/box/spend-protocol.js";
import {
  controlKey,
  linkFixture,
  provideTest,
  send,
  serverOptions,
  signed,
  spendKey,
  startServer,
} from "./box-link-fixture.js";

const template = {
  tools: "all",
  model: "sol",
  thinking: "low",
  limits: { cpus: 1, memory: "1g", pids: 10 },
  workspace: { repo: "example/box", sha: "a".repeat(40) },
};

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

      if (request.url === "/" && request.headers.authorization === undefined) {
        return HttpServerResponse.empty({ status: 404 });
      }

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

const fixture = Effect.gen(function* fixture() {
  const manager = yield* fakeManager;
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const link = yield* linkFixture(manager.port, `${dir}/box-link.sqlite`);

  return { ...link, calls: manager.calls };
});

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

it.effect(
  "a signed create cannot reuse an operation ID for a different peonId",
  () =>
    Effect.gen(function* globalCreateId() {
      const { boot, control, spend, calls } = yield* fixture;
      const port = yield* boot;
      const target = "/v1/boxes";
      const id = "123e4567-e89b-42d3-a456-426614174000";
      const create = { peonId: "demo", requestId: id, template };
      const original = yield* signed(control.link, target, create, id);
      expect((yield* send(port, original)).status).toBe(200);

      for (const changed of [
        yield* signed(control.link, target, { ...create, peonId: "other" }, id),
        yield* signed(
          control.link,
          "/v1/boxes/demo/prompt",
          { requestId: id, text: "wrong target" },
          id
        ),
        yield* signed(
          spend.link,
          ADMIT_PATH,
          { peer: "192.0.2.1", requestId: id, tokens: 100 },
          id
        ),
      ]) {
        expect(changed.headers.authorization).not.toBe(
          original.headers.authorization
        );
        const refusal = yield* send(port, changed);
        expect(refusal.status).toBe(409);
        expect(yield* refusal.text).toContain(
          "already bound to different request bytes"
        );
      }

      expect(yield* calls).toHaveLength(1);
      expect(
        (yield* send(port, yield* signed(control.link, target, create, id)))
          .status
      ).toBe(200);
      expect(yield* calls).toHaveLength(2);
    }).pipe(provideTest)
);

it.effect("a read-only tail still consumes its signature nonce", () =>
  Effect.gen(function* tailReplay() {
    const { boot, control, calls } = yield* fixture;
    const port = yield* boot;
    const path = "/v1/boxes/demo/tail";
    const id = "same-tail-poll";
    const first = yield* signed(control.link, path, { sinceId: "b10" }, id);
    expect((yield* send(port, first)).status).toBe(200);
    expect((yield* send(port, first)).status).toBe(409);
    expect(yield* calls).toHaveLength(1);
    const next = yield* signed(control.link, path, { sinceId: "b20" }, id);
    expect((yield* send(port, next)).status).toBe(200);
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
