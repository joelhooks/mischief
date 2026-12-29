import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Stream,
  Tracer,
} from "effect";
import * as Arbitrary from "effect/Arbitrary";
import {
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
} from "effect/http";

import { FullProxy, fullProxyRoutes } from "../src/full-proxy.js";
import { messages, modelProxy, responses } from "./sealed-proxy-fixture.js";

it.effect(
  "fallbacks is refused on both routes before a slot, spend or the provider",
  () =>
    Effect.gen(function* fallbacksRefused() {
      const { booked, post, sent } = yield* modelProxy("full");

      for (const [route, body] of [
        [messages, { messages: [], model: "claude-opus-5-5" }],
        [responses, { input: [], model: "gpt-6.1-sol" }],
      ] as const) {
        for (const fallbacks of [
          [{ model: "model-fixture" }],
          [{ model: body.model }],
          [],
          "default",
          null,
        ]) {
          const reply = yield* post(
            route,
            JSON.stringify({ ...body, fallbacks })
          );

          expect(reply.status, JSON.stringify(fallbacks)).toBe(403);
          expect(reply.text).toContain("Refused fallbacks:");
          expect(reply.text).not.toContain("model-fixture");
        }
      }

      expect(yield* Ref.get(sent)).toEqual([]);
      expect(yield* Ref.get(booked)).toBe(0);

      const wire = JSON.stringify({ messages: [], model: "claude-opus-5-5" });
      expect((yield* post(messages, wire)).status).toBe(200);
      expect(yield* Ref.get(sent)).toEqual([wire]);
    }).pipe(Effect.scoped)
);

const Place = Schema.Literals([
  "responses tool",
  "svg author in an image tool",
  "namespaced tool",
  "tool added in the history",
  "tool found in the history",
  "messages tool",
  "tool added in a turn",
  "tool result",
  "unknown field",
  "model list",
]);

const turn = (block: Schema.Json) => ({
  messages: [{ content: [block], role: "user" }],
});

const bodyNaming = (place: typeof Place.Type, named: Schema.Json) => {
  const tool = { model: named, name: "advisor", type: "advisor_20260301" };
  const image = { model: named, type: "image_generation" };

  return {
    "responses tool": { tools: [{ type: "web_search" }, image] },
    "svg author in an image tool": {
      tools: [{ svg: { model: named }, type: "image_generation" }],
    },
    "namespaced tool": {
      tools: [{ name: "n", tools: [image], type: "namespace" }],
    },
    "tool added in the history": {
      input: [{ role: "developer", tools: [image], type: "additional_tools" }],
    },
    "tool found in the history": {
      input: [{ tools: [image], type: "tool_search_output" }],
    },
    "messages tool": { messages: [], tools: [tool] },
    "tool added in a turn": turn({ tool, type: "tool_addition" }),
    "tool result": turn({
      content: [{ tool, type: "tool_definition" }],
      type: "tool_result",
    }),
    "unknown field": { routing: { fallback_model: named } },
    "model list": { models: [named] },
  }[place];
};

const callerData = {
  input: [
    {
      arguments: { model: "caller-model" },
      type: "tool_search_call",
    },
  ],
  messages: [
    {
      content: [
        { input: { model: "caller-model" }, name: "agent", type: "tool_use" },
      ],
      role: "assistant",
    },
  ],
  metadata: { model: "caller-model" },
  text: {
    format: {
      schema: { properties: { model: { enum: ["caller-model"] } } },
      type: "json_schema",
    },
  },
  tools: [
    {
      input_examples: [{ model: "caller-model" }],
      input_schema: { properties: { model: { type: "string" } } },
      name: "agent",
    },
    {
      name: "agent",
      parameters: { properties: { model: { type: "string" } } },
      type: "function",
    },
    { type: "web_search" },
    { type: "image_generation" },
  ],
};

it.effect.prop(
  "no place in a full request may name a model outside the approved list, on either route",
  {
    messagesRoute: Arbitrary.schema(Schema.Boolean),
    named: Arbitrary.schema(
      Schema.Literals([
        "gpt-6.1-sol",
        "claude-opus-5-5",
        "claude-opus-5-6",
        "gpt-image-1",
        "claude-opus-5-5-mini",
        "CLAUDE-OPUS-5-5",
        "",
      ])
    ),
    place: Arbitrary.schema(Place),
    wrapped: Arbitrary.schema(Schema.Literals(["name", "object", "null"])),
  },
  ({ messagesRoute, named, place, wrapped }) =>
    Effect.gen(function* secondModel() {
      const { booked, post, sent } = yield* modelProxy("full");
      const value = { name: named, null: null, object: { id: named } }[wrapped];

      const wire = JSON.stringify({
        ...bodyNaming(place, value),
        model: messagesRoute ? "claude-opus-5-5" : "gpt-6.1-sol",
      });

      const reply = yield* post(messagesRoute ? messages : responses, wire);

      if (
        wrapped === "null" ||
        (wrapped === "name" &&
          ["gpt-6.1-sol", "claude-opus-5-5"].includes(named))
      ) {
        expect(reply.status).toBe(200);
        expect(yield* Ref.get(sent)).toEqual([wire]);

        return;
      }

      expect(reply.status).toBe(403);
      expect(reply.text).toMatch(
        /Refused (?:tools|input|messages|routing|models)(?:\[\d+\])?: it names a model outside/u
      );
      expect(reply.text).not.toMatch(/gpt-image|mini|CLAUDE/u);
      expect(yield* Ref.get(sent)).toEqual([]);
      expect(yield* Ref.get(booked)).toBe(0);
    }).pipe(Effect.scoped)
);

it.effect(
  "a model in a tool's schema, a tool call's arguments or metadata is the caller's own data, and provider tools still pass",
  () =>
    Effect.gen(function* callerModels() {
      const { post, sent } = yield* modelProxy("full");

      for (const [route, model] of [
        [messages, "claude-opus-5-5"],
        [responses, "gpt-6.1-sol"],
      ] as const) {
        const wire = JSON.stringify({ ...callerData, model });
        expect((yield* post(route, wire)).status).toBe(200);
        expect((yield* Ref.get(sent)).at(-1)).toBe(wire);
      }
    }).pipe(Effect.scoped)
);

it.effect(
  "the refusal shows an unknown field as * and never its name, and deep nesting is still searched",
  () =>
    Effect.gen(function* refusalText() {
      const { post, sent } = yield* modelProxy("full");

      const unknown = yield* post(
        responses,
        JSON.stringify({
          "Private-Field": { model: "gpt-image-1" },
          model: "gpt-6.1-sol",
        })
      );

      expect(unknown.status).toBe(403);
      expect(unknown.text).toContain("Refused *:");
      expect(unknown.text).not.toContain("Private-Field");

      const deep = yield* post(
        responses,
        `{"model":"gpt-6.1-sol","input":${'[{"content":'.repeat(4000)}{"model":"gpt-image-1"}${"}]".repeat(4000)}}`
      );

      expect(deep.status).toBe(403);
      expect(yield* Ref.get(sent)).toEqual([]);
    }).pipe(Effect.scoped)
);

it.effect(
  "full model HTTP routes swap both keys and preserve beta headers, arbitrary fields, full tools and streaming bytes",
  () =>
    Effect.gen(function* passthrough() {
      const captured = yield* Ref.make<HttpClientRequest.HttpClientRequest[]>(
        []
      );

      const stream = "event: message_start\ndata: {}\n\n";

      const upstream = HttpClient.make((request) =>
        Ref.update(captured, (requests) => [...requests, request]).pipe(
          Effect.as(
            HttpClientResponse.fromWeb(
              request,
              new Response(stream, {
                headers: { "content-type": "text/event-stream" },
              })
            )
          )
        )
      );

      yield* HttpRouter.serve(fullProxyRoutes, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(
          FullProxy.layer({
            key: Redacted.make("host-only-secret"),
            models: ["gpt-6.1-sol", "claude-opus-5-5", "claude-opus-5-6"],
            upstream: "http://192.0.2.1",
          }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, upstream)))
        ),
        Layer.build
      );

      const body = {
        background: true,
        model: "claude-opus-5-6",
        output_config: { effort: "max" },
        tools: [
          { name: "write", parameters: {}, type: "function" },
          { type: "web_search" },
        ],
      };

      const response = yield* HttpClient.post("/v1/messages?beta=true", {
        body: HttpBody.jsonUnsafe(body),
        headers: {
          "anthropic-beta": "interleaved-thinking-2025-05-14",
          authorization: "Bearer box-placeholder",
          "x-api-key": "box-api-placeholder",
          "x-future-feature": "enabled",
        },
      });

      expect(response.status).toBe(200);
      expect(yield* response.text).toBe(stream);
      const requests = yield* Ref.get(captured);
      expect(requests).toHaveLength(1);
      const [request] = requests;
      expect(request?.headers).toMatchObject({
        "anthropic-beta": "interleaved-thinking-2025-05-14",
        authorization: "Bearer host-only-secret",
        "x-api-key": "host-only-secret",
        "x-future-feature": "enabled",
      });
      expect(
        request === undefined ? Option.none() : HttpClientRequest.toUrl(request)
      ).toEqual(Option.some(new URL("http://192.0.2.1/v1/messages?beta=true")));
      expect(request?.body._tag).toBe("Uint8Array");

      if (request?.body._tag === "Uint8Array") {
        expect(new TextDecoder().decode(request.body.body)).toBe(
          JSON.stringify({ ...body, output_config: { effort: "xhigh" } })
        );
      }

      const codex = yield* HttpClient.post("/v1/responses", {
        body: HttpBody.jsonUnsafe({
          model: "gpt-6.1-sol",
          tools: [{ name: "apply_patch", type: "custom" }],
        }),
      });

      expect(codex.status).toBe(200);
      expect(yield* codex.text).toBe(stream);

      for (const model of ["not-approved", "", null, 123]) {
        const refused = yield* HttpClient.post("/v1/responses", {
          body: HttpBody.jsonUnsafe({ model }),
        });

        expect(refused.status).toBe(403);
      }

      expect(yield* Ref.get(captured)).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(Tracer.DisablePropagation, true)
    )
);

it.effect.prop(
  "credential replacement holds for arbitrary caller keys without filtering feature headers",
  {
    caller: Arbitrary.schema(Schema.String),
    key: Arbitrary.schema(Schema.String),
  },
  ({ key, caller }) =>
    Effect.gen(function* keySwap() {
      const seen = yield* Ref.make<Readonly<Record<string, string>>>({});

      const upstream = HttpClient.make((request) =>
        Ref.set(seen, request.headers).pipe(
          Effect.as(HttpClientResponse.fromWeb(request, new Response("ok")))
        )
      );

      const hostKey = `host-${new TextEncoder().encode(key).join("-")}`;
      yield* FullProxy.use(({ forward }) =>
        forward({
          body: { arbitrary: true, model: "gpt-6.1-sol" },
          headers: {
            Authorization: caller,
            "X-Api-Key": caller,
            "anthropic-beta": "all-tools",
          },
          target: "/v1/responses",
        }).pipe(Effect.flatMap((response) => Stream.runDrain(response.body)))
      ).pipe(
        Effect.scoped,
        Effect.provide(
          FullProxy.layer({
            key: Redacted.make(hostKey),
            models: ["gpt-6.1-sol"],
            upstream: "http://192.0.2.2",
          })
        ),
        Effect.provideService(HttpClient.HttpClient, upstream)
      );
      expect(yield* Ref.get(seen)).toMatchObject({
        "anthropic-beta": "all-tools",
        authorization: `Bearer ${hostKey}`,
        "x-api-key": hostKey,
      });
    })
);

it.effect(
  "eight streamed calls hold their slots until scope completion and the ninth gets a retryable overload",
  () =>
    Effect.gen(function* slots() {
      const release = yield* Deferred.make<boolean>();
      const entered = yield* Deferred.make<boolean>();
      const count = yield* Ref.make(0);

      const upstream = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("stream"))
        )
      );

      yield* Effect.gen(function* operations() {
        const proxy = yield* FullProxy;

        const fibers = yield* Effect.forEach(
          Array.from({ length: 8 }, () => 0),
          () =>
            Effect.forkChild(
              Effect.scoped(
                proxy
                  .forward({
                    body: { model: "gpt-6.1-sol" },
                    headers: {},
                    target: "/v1/responses",
                  })
                  .pipe(
                    Effect.andThen(
                      Ref.updateAndGet(count, (value) => value + 1)
                    ),
                    Effect.tap((value) =>
                      value === 8
                        ? Deferred.succeed(entered, true)
                        : Effect.void
                    ),
                    Effect.andThen(Deferred.await(release))
                  )
              )
            )
        );

        yield* Deferred.await(entered);
        expect(
          (yield* Effect.flip(
            Effect.scoped(
              proxy.forward({
                body: { model: "gpt-6.1-sol" },
                headers: {},
                target: "/v1/responses",
              })
            )
          )).status
        ).toBe(503);
        yield* Deferred.succeed(release, true);
        yield* Effect.all(fibers.map((fiber) => Fiber.join(fiber)));
        expect(
          (yield* Effect.scoped(
            proxy.forward({
              body: { model: "gpt-6.1-sol" },
              headers: {},
              target: "/v1/responses",
            })
          )).status
        ).toBe(200);
      }).pipe(
        Effect.provide(
          FullProxy.layer({
            key: Redacted.make("host-key"),
            models: ["gpt-6.1-sol"],
            upstream: "http://192.0.2.3",
          })
        ),
        Effect.provideService(HttpClient.HttpClient, upstream)
      );
    }).pipe(Effect.scoped)
);
