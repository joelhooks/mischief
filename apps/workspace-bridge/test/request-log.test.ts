import { expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted, Ref, Result, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { HttpClient, HttpClientResponse } from "effect/http";

import { FullProxy } from "../src/full-proxy.js";
import type { ModelSpend } from "../src/model-spend.js";
import { refusal } from "../src/protocol.js";
import { replaceLog } from "./log-fixture.js";
import { messages, modelProxy, responses } from "./sealed-proxy-fixture.js";

const Line = Schema.fromJsonString(
  Schema.Struct({
    event: Schema.Literal("peon_model_request"),
    model: Schema.NullOr(Schema.String),
    otherModels: Schema.Array(Schema.String),
    outcome: Schema.Literals(["forwarded", "refused"]),
    peer: Schema.NullOr(Schema.String),
    peonId: Schema.NullOr(Schema.String),
    reason: Schema.NullOr(Schema.String),
    route: Schema.NullOr(Schema.String),
    tools: Schema.Record(Schema.String, Schema.Int),
  })
);

const recorded = Effect.fnUntraced(function* recorded<A, E, R>(
  run: Effect.Effect<A, E, R>
) {
  const lines: string[] = [];
  yield* replaceLog((line) => {
    lines.push(line);
  });
  const result = yield* run;

  const entries = yield* Effect.all(
    lines.map((line) =>
      Schema.decodeEffect(Line)(line, { onExcessProperty: "error" })
    )
  );

  return { entries, lines, result };
});

const SECRET = "caller-secret";

const kinds = {
  custom: { label: "custom", type: "custom" },
  dated: { label: "web_search", type: "web_search_20260318" },
  "dated with dashes": {
    label: "web_search_preview",
    type: "web_search_preview_2025_03_11",
  },
  function: { label: "function", type: "function" },
  image: { label: "image_generation", type: "image_generation" },
  invented: { label: "other", type: `function ${SECRET}` },
  "invented family": { label: "other", type: `${SECRET}_20260318` },
  numeric: { label: "other", type: 7 },
  prototype: { label: "other", type: "__proto__" },
  untyped: { label: "untyped", type: undefined },
};

const Added = Schema.Struct({
  kind: Schema.Literals([
    "custom",
    "dated",
    "dated with dashes",
    "function",
    "image",
    "invented",
    "invented family",
    "numeric",
    "prototype",
    "untyped",
  ]),
  place: Schema.Literals(["top", "history", "found", "nested", "defined"]),
});

const toolOf = ({ kind }: typeof Added.Type) => ({
  description: SECRET,
  name: SECRET,
  parameters: { properties: { model: { const: SECRET } }, tools: [SECRET] },
  type: kinds[kind].type,
});

const toolsAt = (
  added: readonly (typeof Added.Type)[],
  place: (typeof Added.Type)["place"]
) => added.flatMap((entry) => (entry.place === place ? [toolOf(entry)] : []));

it.effect.prop(
  "the log line counts every tool by a known type and holds nothing else the box wrote",
  {
    added: Arbitrary.schema(Schema.Array(Added).check(Schema.isMaxLength(12))),
    route: Arbitrary.schema(Schema.Literals([messages, responses])),
    type: Arbitrary.schema(
      Schema.Literals([
        "tool_use",
        "mcp_tool_use",
        "server_tool_use",
        "tool_definition",
        SECRET,
      ])
    ),
  },
  ({ added, route, type }) =>
    Effect.gen(function* census() {
      const model = route === messages ? "claude-opus-5-5" : "gpt-6.1-sol";

      const body = {
        [SECRET]: SECRET,
        input: [
          { content: SECRET, role: "user", type: "message" },
          {
            role: "developer",
            tools: toolsAt(added, "history"),
            type: "additional_tools",
          },
          { tools: toolsAt(added, "found"), type: "tool_search_output" },
          { definition: SECRET, type: SECRET },
        ],
        messages: [
          {
            content: toolsAt(added, "defined").map((definition) => ({
              tool: { definition, type: "tool_definition" },
              type: "tool_addition",
            })),
            role: "system",
          },
        ],
        metadata: { tools: [{ type: "function" }] },
        model,
        tool_choice: { tools: [{ name: SECRET, type: "function" }] },
        tools: [
          ...toolsAt(added, "top"),
          { name: SECRET, tools: toolsAt(added, "nested"), type: "namespace" },
        ],
        type,
      };

      const { entries, lines, result } = yield* recorded(
        Effect.gen(function* logged() {
          const { post } = yield* modelProxy("full");

          return yield* post(route, JSON.stringify(body));
        })
      );

      const expected = new Map([["namespace", 1]]);

      for (const { kind } of added) {
        const { label } = kinds[kind];
        expected.set(label, (expected.get(label) ?? 0) + 1);
      }

      expect(result.status).toBe(200);
      expect(entries).toEqual([
        {
          event: "peon_model_request",
          model,
          otherModels: [],
          outcome: "forwarded",
          peer: null,
          peonId: null,
          reason: null,
          route: route.replace("?beta=true", ""),
          tools: Object.fromEntries(expected),
        },
      ]);
      expect(lines.join("")).not.toContain(SECRET);
      expect(lines.join("").length).toBeLessThan(1000);
    }).pipe(Effect.scoped)
);

const forward = Effect.fnUntraced(function* forward(
  input: Parameters<(typeof FullProxy.Service)["forward"]>[0],
  spend: ModelSpend = () => Effect.succeed(undefined),
  open = 0
) {
  const provider = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response("data: {}\n\n", {
          headers: { "content-type": "text/event-stream" },
        })
      )
    )
  );

  const services = yield* Layer.build(
    FullProxy.layer({
      key: Redacted.make("host-only-key"),
      models: ["gpt-6.1-sol", "claude-opus-5-5"],
      spend,
      upstream: "http://provider.test",
    }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, provider)))
  );

  const { forward: send } = yield* FullProxy.pipe(Effect.provide(services));

  for (let started = 0; started < open; started += 1) {
    yield* send(input);
  }

  return yield* Effect.result(send(input));
});

const sol = {
  body: { input: [], model: "gpt-6.1-sol" },
  headers: {},
  peer: "::ffff:172.30.212.9",
  target: "/v1/responses",
} as const;

const image = { model: "gpt-image-1", type: "image_generation" };

const capped =
  (status: 400 | 403 | 429 | 503): ModelSpend =>
  (_peer, _bytes, _output, onBox) =>
    (onBox?.("box-a") ?? Effect.void).pipe(
      Effect.andThen(Effect.fail(refusal(SECRET, status)))
    );

const deep = (levels: number) => "[".repeat(levels) + "]".repeat(levels);

const refusals = [
  {
    input: {
      body: {
        ...sol.body,
        input: Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(
          deep(5000)
        ),
        tools: [{ type: "web_search" }],
      },
    },
    reason: "nesting",
    tools: { web_search: 1 },
  },
  { input: { body: { ...sol.body, model: SECRET } }, reason: "model" },
  { input: { body: { ...sol.body, model: "gpt-6.2-sol" } }, reason: "model" },
  { input: { target: "/v1/messages" }, reason: "route" },
  {
    input: { body: { ...sol.body, fallbacks: SECRET } },
    reason: "fallbacks",
  },
  {
    input: { body: { ...sol.body, tools: [image] } },
    reason: "second model",
    tools: { image_generation: 1 },
  },
  { input: { body: { ...sol.body, background: true } }, reason: "background" },
  {
    input: {
      body: { ...sol.body, tools: [{ type: "web_search" }] },
      peer: "172.30.213.9",
    },
    reason: "browser tools",
    tools: { web_search: 1 },
  },
  { input: {}, open: 8, reason: "busy" },
  { input: {}, reason: "output limit", spend: capped(400) },
  { input: {}, reason: "box unknown", spend: capped(403) },
  { input: {}, reason: "spend", spend: capped(429) },
  { input: {}, reason: "manager", spend: capped(503) },
] as const;

it.effect.each(refusals)(
  "a request refused before the provider gets one line with its reason: $reason",
  ({ input, reason, ...fixture }) =>
    Effect.gen(function* refusedLine() {
      const open = "open" in fixture ? fixture.open : 0;
      const spend = "spend" in fixture ? fixture.spend : undefined;
      const tools = "tools" in fixture ? fixture.tools : {};

      const { entries, lines, result } = yield* recorded(
        forward({ ...sol, ...input }, spend, open)
      );

      expect(Result.isFailure(result)).toBe(true);
      expect(entries).toHaveLength(open + 1);
      expect(entries.at(-1)).toMatchObject({
        outcome: "refused",
        peer: "peer" in input ? input.peer : "172.30.212.9",
        peonId: spend === undefined ? null : "box-a",
        reason,
        tools,
      });
      expect(lines.join("")).not.toContain(SECRET);
      expect(lines.join("")).not.toContain("gpt-image-1");
    }).pipe(Effect.scoped)
);

it.effect(
  "requests the router refuses get a line without the text they carried",
  () =>
    Effect.gen(function* routerRefusals() {
      const { entries, lines } = yield* recorded(
        Effect.gen(function* refusedPosts() {
          const { post } = yield* modelProxy("full");

          expect((yield* post(responses, `{"${SECRET}`)).status).toBe(400);
          expect((yield* post(`/v1/messages?${SECRET}`, "{}")).status).toBe(
            400
          );
          expect((yield* post(`/v1/images/${SECRET}`, "{}")).status).toBe(405);
        })
      );

      expect(entries.map(({ reason, route }) => ({ reason, route }))).toEqual([
        { reason: "body", route: "/v1/responses" },
        { reason: "path", route: null },
        { reason: "path", route: null },
      ]);
      expect(lines.join("")).not.toContain(SECRET);
    }).pipe(Effect.scoped)
);

it.effect(
  "a full request nested past the limit is refused before a slot, spend or the provider, with a line",
  () =>
    Effect.gen(function* nesting() {
      const { booked, post, sent } = yield* modelProxy("full");

      const { entries } = yield* recorded(
        Effect.gen(function* nestedPosts() {
          for (const field of ["input", "model_list", "models", "metadata"]) {
            for (const levels of [256, 5000, 200_000]) {
              const reply = yield* post(
                responses,
                `{"model":"gpt-6.1-sol","${field}":${deep(levels)}}`
              );

              expect(reply.status, `${field} ${levels}`).toBe(403);
              expect(reply.text).toContain("deeper than 256 levels");
            }
          }
        })
      );

      expect(entries.map(({ reason }) => reason)).toEqual(
        Array.from({ length: 12 }, () => "nesting")
      );
      expect(yield* Ref.get(sent)).toEqual([]);
      expect(yield* Ref.get(booked)).toBe(0);

      const shallow = `{"model":"gpt-6.1-sol","input":${deep(250)}}`;
      expect((yield* post(responses, shallow)).status).toBe(200);
      expect(yield* Ref.get(sent)).toEqual([shallow]);
    }).pipe(Effect.scoped)
);

it.effect("an approved model that a tool names is in the line", () =>
  Effect.gen(function* approvedTool() {
    const { entries } = yield* recorded(
      forward({
        ...sol,
        body: {
          messages: [],
          model: "claude-opus-5-5",
          tools: [
            { model: "claude-opus-5-5", type: "advisor_20260301" },
            { model: "gpt-6.1-sol", type: "advisor_20260301" },
          ],
        },
        target: "/v1/messages",
      })
    );

    expect(entries).toMatchObject([
      {
        otherModels: ["claude-opus-5-5", "gpt-6.1-sol"],
        outcome: "forwarded",
        tools: { advisor: 2 },
      },
    ]);
  }).pipe(Effect.scoped)
);

it.effect("a log that cannot be written does not stop the request", () =>
  Effect.gen(function* brokenLog() {
    let attempts = 0;
    yield* replaceLog(() => {
      attempts += 1;

      throw new Error("closed pipe");
    });

    expect(Result.isSuccess(yield* forward(sol))).toBe(true);
    expect(attempts).toBe(1);
  }).pipe(Effect.scoped)
);
