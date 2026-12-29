import {
  brotliCompressSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";

import {
  isContextOverflow,
  isRetryableAssistantError,
} from "@earendil-works/pi-ai";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Logger, Ref, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { TestClock } from "effect/testing";

import { workspaceCompletion } from "../src/pi-output.js";
import recordings from "./claude-code-recoveries.json" with { type: "json" };
import { capturedBody } from "./messages-fixture.js";
import { messages, modelProxy, responses } from "./sealed-proxy-fixture.js";
import type { ProxyKind } from "./sealed-proxy-fixture.js";

const proxies = ["sealed", "full"] as const;

const advice = {
  full: "then retry the peon prompt.",
  sealed: "then resume the think.",
};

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
  reply: () => Response,
  proxy: ProxyKind = "sealed"
) {
  const { post, sent } = yield* modelProxy(proxy, reply);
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

for (const { provider, proxy, sent, status, then, type } of proxies.flatMap(
  (kind) => recordings.recoveries.map((entry) => ({ ...entry, proxy: kind }))
)) {
  it.effect(
    `${proxy}: Claude Code gets the sentence it was recorded acting on (${then}) for ${status} ${type}: ${provider.slice(0, 60)}`,
    () =>
      Effect.gen(function* recovery() {
        for (const text of [
          provider,
          `acct-fixture at internal.invalid: ${provider} (acct-fixture at internal.invalid)`,
        ]) {
          const { error, status: answered } = yield* answer(
            messages,
            () => providerError(status, text, type),
            proxy
          );

          expect(answered).toBe(status);
          expect(error).toEqual({ message: sent, type });
        }
      })
  );
}

const retried = Effect.fnUntraced(function* retried(
  route: typeof messages | typeof responses,
  reply: () => Response,
  proxy: ProxyKind = "sealed"
) {
  const { post, sent } = yield* modelProxy(proxy, reply);
  const fiber = yield* Effect.forkChild(post(route, wires[route]));
  yield* TestClock.adjust("14 seconds");
  const response = yield* Fiber.join(fiber);
  expect(yield* Ref.get(sent)).toHaveLength(proxy === "full" ? 1 : 4);

  return {
    ...response,
    ...(yield* Schema.decodeEffect(ErrorJson)(response.text)),
  };
}, Effect.scoped);

for (const {
  bridge,
  client,
  message,
  provider,
  status,
  type,
} of recordings.failures) {
  it.effect(
    `a ${status} ${type} from ${provider} reaches the workspace bridge as ${bridge}`,
    () =>
      Effect.gen(function* failure() {
        const { error, status: answered } = yield* retried(
          provider.startsWith("peon/") ? responses : messages,
          () => providerError(status, message, type)
        );

        expect(answered).toBe(status);
        expect(error.type).toBe(type);
        expect(client).toContain(error.message);

        const failed = yield* Effect.flip(
          workspaceCompletion(
            JSON.stringify({
              message: {
                content: [],
                errorMessage: client,
                role: "assistant",
                stopReason: "error",
                usage: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
              },
              type: "message_end",
            }),
            0,
            provider
          )
        );

        expect(failed.status).toBe(bridge);
      })
  );
}

const assistantError = (errorMessage: string) => ({
  api: "openai-responses" as const,
  content: [],
  errorMessage,
  model: "gpt-6.1-sol",
  provider: "peon",
  role: "assistant" as const,
  stopReason: "error" as const,
  timestamp: 0,
  usage: {
    cacheRead: 0,
    cacheWrite: 0,
    cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
    input: 0,
    output: 0,
    totalTokens: 0,
  },
});

const piReport = {
  [messages]: ({ message }: { readonly message: string }) =>
    `API Error: Request rejected (429) · ${message}`,
  [responses]: (error: { readonly message: string }) =>
    `peon API error (429): ${JSON.stringify(error)}`,
};

for (const { error: sent, name, retries } of [
  {
    error: {
      message: "The usage limit has been reached",
      type: "usage_limit_reached",
    },
    name: "usage_limit_reached",
    retries: true,
  },
  {
    error: {
      code: "route_rate_limit_exceeded",
      message: "Route rate limit exceeded",
      type: "rate_limit_error",
    },
    name: "route_rate_limit_exceeded",
    retries: true,
  },
  {
    error: { message: "acct-fixture", type: "insufficient_quota" },
    name: "insufficient_quota as its type",
    retries: false,
  },
  {
    error: {
      code: "insufficient_quota",
      message: "acct-fixture",
      type: "rate_limit_error",
    },
    name: "insufficient_quota as its code",
    retries: false,
  },
  {
    error: { code: "insufficient_quota", message: "acct-fixture" },
    name: "insufficient_quota and no type",
    retries: false,
  },
  {
    error: {
      message:
        "acct-fixture: You exceeded your current quota, please check your plan and billing details.",
      type: "rate_limit_error",
    },
    name: "a spent quota only in its text",
    retries: false,
  },
] as const) {
  it.effect(
    `Pi ${retries ? "retries" : "does not retry"} a 429 with ${name}, on both routes of both proxies`,
    () =>
      Effect.gen(function* kinds() {
        for (const proxy of proxies) {
          for (const route of [messages, responses] as const) {
            const { error, status } = yield* retried(
              route,
              () => Response.json({ error: sent }, { status: 429 }),
              proxy
            );

            const report = piReport[route](error);
            expect(status).toBe(429);
            expect(error.message).toContain("HTTP 429");
            expect(error.message).not.toContain("acct-fixture");
            expect(
              isRetryableAssistantError(assistantError(report)),
              report
            ).toBe(retries);
          }
        }
      })
  );
}

it.effect(
  "Pi retries an overloaded provider, on both routes of both proxies",
  () =>
    Effect.gen(function* overload() {
      for (const proxy of proxies) {
        for (const route of [messages, responses] as const) {
          for (const [status, type] of [
            [529, "overloaded_error"],
            [529, undefined],
            [500, "overloaded_error"],
          ] as const) {
            const { error } = yield* retried(
              route,
              () => Response.json({ error: { type } }, { status }),
              proxy
            );

            expect(
              isRetryableAssistantError(
                assistantError(`API Error: ${status} ${error.message}`)
              ),
              error.message
            ).toBe(true);
          }
        }
      }
    })
);

it.effect("a spent quota is only read under a 429", () =>
  Effect.gen(function* otherStatus() {
    for (const proxy of proxies) {
      const { error } = yield* answer(
        responses,
        () => providerError(403, "x", "insufficient_quota"),
        proxy
      );

      expect(error.message).toContain("HTTP 403");
      expect(error.message).not.toContain("quota exceeded");
    }
  })
);

it("Pi recognises the overflow that Claude Code reports to it", () => {
  const reported = recordings.recoveries.filter(
    ({ then }) => then === recordings.overflow
  );

  expect(reported.length).toBeGreaterThan(0);
  expect(
    isContextOverflow({
      ...assistantError(recordings.overflow),
      api: "claude-bridge",
      model: "claude-opus-5-6",
      provider: "claude-bridge",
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
    name: "a max_tokens overrun as request_too_large",
    route: messages,
    status: 400,
    type: "request_too_large",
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
    proxy: Arbitrary.schema(Schema.Literals(proxies)),
    route: Arbitrary.schema(Schema.Literals([messages, responses])),
    form: Arbitrary.schema(
      Schema.Literals(["listed", "unlisted", "text", "detail"])
    ),
    status: Arbitrary.schema(
      Schema.Literals([400, 401, 402, 403, 404, 413, 500, 502, 504])
    ),
  },
  ({ listed, proxy, route, form, status }) =>
    Effect.gen(function* passthrough() {
      const text = "acct-fixture@example.invalid on internal.invalid:8080";

      const {
        error,
        headers,
        status: answered,
      } = yield* answer(
        route,
        () => {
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
        },
        proxy
      );

      expect(answered).toBe(status);
      expect(headers["content-type"]).toBe("application/json");
      expect(error.type).toBe(form === "listed" ? listed : undefined);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(error.message).toContain(advice[proxy]);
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

    for (const proxy of proxies) {
      const claude = yield* answer(
        messages,
        () => providerError(400, "x", invalid, upstream),
        proxy
      );

      expect(claude.headers).toEqual({
        "anthropic-ratelimit-unified-status": "rejected",
        "content-type": "application/json",
      });

      const pi = yield* answer(
        responses,
        () => providerError(400, "x", invalid, upstream),
        proxy
      );

      expect(pi.headers).toEqual({ "content-type": "application/json" });
    }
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

const encoded = (
  bytes: Uint8Array<ArrayBuffer>,
  encoding: string,
  status: number
) => new Response(bytes, { headers: { "content-encoding": encoding }, status });

const unreadable = {
  "cut off": (compress: (text: string) => Uint8Array) => {
    const whole = compress('{"error":{"type":"overloaded_error"}}');

    return whole.subarray(0, Math.floor(whole.length / 2));
  },
  empty: () => new Uint8Array(),
  "too large": (compress: (text: string) => Uint8Array) =>
    compress(
      JSON.stringify({
        error: { message: "x".repeat(128 * 1024), type: "overloaded_error" },
      })
    ),
} satisfies Record<
  string,
  (compress: (text: string) => Uint8Array) => Uint8Array
>;

for (const [encoding, compress] of [
  ["br", brotliCompressSync],
  ["deflate", deflateSync],
  ["gzip", gzipSync],
  ["zstd", zstdCompressSync],
] as const) {
  for (const [name, bodyOf] of Object.entries(unreadable)) {
    it.effect(
      `a ${encoding} provider error that is ${name} is retried by status and gets the fixed text`,
      () =>
        Effect.gen(function* unreadableError() {
          const bytes = Uint8Array.from(bodyOf((text) => compress(text)));

          const busy = yield* retried(messages, () =>
            encoded(bytes, encoding, 429)
          );

          expect(busy.status).toBe(429);
          expect(busy.error.type).toBeUndefined();
          expect(busy.error.message).toContain("answered HTTP 429;");

          const once = yield* answer(messages, () =>
            encoded(bytes, encoding, 400)
          );

          expect(once.status).toBe(400);
          expect(once.error.message).toContain("answered HTTP 400;");
        })
    );
  }
}
