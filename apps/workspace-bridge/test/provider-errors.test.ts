import {
  brotliCompressSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";

import { isContextOverflow } from "@earendil-works/pi-ai";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Logger, Ref, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import recordings from "./claude-code-recoveries.json" with { type: "json" };
import { capturedBody } from "./messages-fixture.js";
import { messages, responses, sealedProxy } from "./sealed-proxy-fixture.js";

const invalid = "invalid_request_error";

const wires = {
  [messages]: JSON.stringify(capturedBody),
  [responses]: JSON.stringify({ input: [], model: "gpt-6.1-sol" }),
};

const providerError = (
  status: number,
  message: string,
  type = invalid,
  headers: Readonly<Record<string, string>> = {}
) =>
  Response.json(
    {
      error: { code: "acct-fixture", message, type },
      request_id: "req-fixture",
      type: "error",
    },
    { headers, status }
  );

const ErrorJson = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      message: Schema.String,
      type: Schema.optionalKey(Schema.String),
    }),
    type: Schema.optionalKey(Schema.Literal("error")),
  })
);

const answer = Effect.fnUntraced(function* answer(
  route: typeof messages | typeof responses,
  reply: () => Response
) {
  const { post, sent } = yield* sealedProxy(reply);
  const response = yield* post(route, wires[route]);
  expect(yield* Ref.get(sent)).toHaveLength(1);

  const body = yield* Schema.decodeEffect(ErrorJson)(response.text, {
    onExcessProperty: "error",
  });

  expect(body.type).toBe(route === messages ? "error" : undefined);

  return { ...response, error: body.error };
}, Effect.scoped);

it.effect(
  "the recorded recoveries belong to the Claude Code and Pi the image pins",
  () =>
    Effect.gen(function* pins() {
      const fs = yield* FileSystem.FileSystem;
      const image = yield* fs.readFileString("Dockerfile");
      const bridge = yield* fs.readFileString("image/bridge.Dockerfile");
      expect(image).toContain(`= "${recordings.pi}"`);
      expect(bridge).toContain(
        `claude-code-linux-$arch@${recordings.claudeCode}"`
      );
    }).pipe(Effect.provide(NodeServices.layer))
);

for (const { provider, sent, status, then } of recordings.recoveries) {
  it.effect(
    `Claude Code gets the sentence it was recorded acting on (${then}) for: ${provider.slice(0, 60)}`,
    () =>
      Effect.gen(function* recovery() {
        for (const text of [
          provider,
          `acct-fixture at internal.invalid: ${provider} (acct-fixture at internal.invalid)`,
        ]) {
          const { error, status: answered } = yield* answer(messages, () =>
            providerError(status, text)
          );

          expect(answered).toBe(status);
          expect(error).toEqual({ message: sent, type: invalid });
        }
      })
  );
}

it("Pi recognises the overflow that Claude Code reports to it", () => {
  const reported = recordings.recoveries.filter(
    ({ then }) => then === recordings.overflow
  );

  expect(reported.length).toBeGreaterThan(0);
  expect(
    isContextOverflow({
      api: "claude-bridge",
      content: [],
      errorMessage: recordings.overflow,
      model: "claude-opus-5-6",
      provider: "claude-bridge",
      role: "assistant",
      stopReason: "error",
      timestamp: 0,
      usage: {
        cacheRead: 0,
        cacheWrite: 0,
        cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
        input: 0,
        output: 0,
        totalTokens: 0,
      },
    })
  ).toBe(true);
});

const overLimit = (input: string, output: string, limit: string) =>
  `input length and \`max_tokens\` exceed context limit: ${input} + ${output} > ${limit}`;

for (const { message, name, route, status, type } of [
  {
    message: overLimit("1888240000", "128000", "200000"),
    name: "a token count over nine digits",
    route: messages,
    status: 400,
    type: invalid,
  },
  {
    message: overLimit("188240", "128000", "2000000000"),
    name: "a limit over nine digits",
    route: messages,
    status: 400,
    type: invalid,
  },
  {
    message: overLimit("188240", "acct-fixture", "200000"),
    name: "a count that is not a number",
    route: messages,
    status: 400,
    type: invalid,
  },
  {
    message: "prompt is too long: 2 tokens > 1 maximum",
    name: "an overflow text under a server error",
    route: messages,
    status: 500,
    type: invalid,
  },
  {
    message: "prompt is too long: 2 tokens > 1 maximum",
    name: "an overflow text under another error type",
    route: messages,
    status: 400,
    type: "permission_error",
  },
  {
    message: overLimit("188240", "128000", "200000"),
    name: "a Claude Code recovery on the Responses route",
    route: responses,
    status: 400,
    type: invalid,
  },
  {
    message: "Your input exceeds the context window of this model",
    name: "a Responses overflow on the Messages route",
    route: messages,
    status: 400,
    type: invalid,
  },
] as const) {
  it.effect(`${name} gets the fixed text`, () =>
    Effect.gen(function* fixed() {
      const { error } = yield* answer(route, () =>
        providerError(status, message, type)
      );

      expect(error.type).toBe(type);
      expect(error.message).toMatch(
        new RegExp(`^The \\S+ provider answered HTTP ${status}; `, "u")
      );
      expect(error.message).not.toMatch(/too long|exceed|acct/u);
    })
  );
}

it.effect.prop(
  "a provider error reaches the box as its status, a listed type and a fixed text",
  {
    listed: Arbitrary.schema(
      Schema.Literals([
        "api_error",
        "authentication_error",
        "billing_error",
        "insufficient_quota",
        "invalid_request_error",
        "not_found_error",
        "permission_error",
        "rate_limit_error",
        "request_too_large",
        "server_error",
        "timeout_error",
        "usage_limit_reached",
      ])
    ),
    route: Arbitrary.schema(Schema.Literals([messages, responses])),
    form: Arbitrary.schema(
      Schema.Literals(["listed", "unlisted", "text", "detail"])
    ),
    status: Arbitrary.schema(
      Schema.Literals([400, 401, 402, 403, 404, 413, 500, 502, 504])
    ),
  },
  ({ listed, route, form, status }) =>
    Effect.gen(function* passthrough() {
      const text = "acct-fixture@example.invalid on internal.invalid:8080";

      const {
        error,
        headers,
        status: answered,
      } = yield* answer(route, () => {
        if (form === "text") {
          return new Response(text, { status });
        }

        return form === "detail"
          ? Response.json({ detail: text }, { status })
          : providerError(
              status,
              text,
              form === "listed" ? listed : `acct-fixture_${listed}`
            );
      });

      expect(answered).toBe(status);
      expect(headers["content-type"]).toBe("application/json");
      expect(error.type).toBe(form === "listed" ? listed : undefined);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(JSON.stringify({ error, headers })).not.toMatch(
        /fixture|invalid:|example/u
      );
    })
);

it.effect(
  "the host log names the model, status and listed type, never the provider's text",
  () =>
    Effect.gen(function* journal() {
      const entries: unknown[] = [];

      const recorder = Logger.make(({ message }) => {
        entries.push(message);
      });

      yield* Effect.forEach([invalid, "acct-fixture_error"], (type) =>
        answer(messages, () => providerError(400, "acct-fixture", type))
      ).pipe(Effect.provide(Logger.layer([recorder])));

      for (const type of [invalid, "unlisted"]) {
        expect(entries.flat()).toContainEqual({
          event: "peon_provider_error",
          provider: "claude-bridge/claude-opus-5-5",
          status: 400,
          type,
        });
      }

      expect(JSON.stringify(entries)).not.toContain("acct-fixture");
    })
);

it.effect("an error keeps only the rate limit headers Claude Code reads", () =>
  Effect.gen(function* errorHeaders() {
    const upstream = {
      "anthropic-organization-id": "org-fixture",
      "anthropic-ratelimit-unified-status": "rejected",
      "request-id": "req-fixture",
      server: "internal.invalid",
      "x-account": "acct-fixture",
    };

    const claude = yield* answer(messages, () =>
      providerError(400, "x", invalid, upstream)
    );

    expect(claude.headers).toEqual({
      "anthropic-ratelimit-unified-status": "rejected",
      "content-type": "application/json",
    });

    const pi = yield* answer(responses, () =>
      providerError(400, "x", invalid, upstream)
    );

    expect(pi.headers).toEqual({ "content-type": "application/json" });
  })
);

for (const [encoding, compress] of [
  ["br", brotliCompressSync],
  ["deflate", deflateSync],
  ["gzip", gzipSync],
  ["zstd", zstdCompressSync],
] as const) {
  it.effect(
    `reads a ${encoding} provider error and answers in plain JSON`,
    () =>
      Effect.gen(function* compressed() {
        const { error, headers } = yield* answer(
          messages,
          () =>
            new Response(
              compress(
                JSON.stringify({
                  error: { message: "prompt is too long", type: invalid },
                })
              ),
              { headers: { "content-encoding": encoding }, status: 400 }
            )
        );

        expect(error.message).toContain("prompt is too long");
        expect(headers).not.toHaveProperty("content-encoding");
      })
  );
}
