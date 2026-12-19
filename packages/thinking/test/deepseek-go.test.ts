import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { expect, it } from "@effect/vitest";
import { Thinker } from "@mischief/core";
import { Effect, Option, Predicate, Redacted, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { vi } from "vitest";

import {
  deepseekGoFrom,
  gatewayThinkerOptions,
  piThinker,
  promptCacheKeyOf,
} from "../dist/index.js";
import type { GatewayConfig } from "../dist/index.js";

const modelId = "deepseek-v4.1-flash";

const aliases = ["deepseek", modelId] as const;

const provider = "opencode-go";

const goUrl = "https://go.invalid/custom/v1";

const fakeKey = "fake-go-credential";

const gateway = {
  apiKey: Redacted.make("fake-cliproxy-credential"),
  baseUrl: "https://cliproxy.invalid/v1",
};

const optionsFor = (config: GatewayConfig) =>
  gatewayThinkerOptions(() => Effect.succeed(new MemoryStorage()), config);

const BindingState = Schema.Literals(["missing", "blank", "set"]);

const valueOf = (state: typeof BindingState.Type, value: string) =>
  ({ blank: " \t", missing: undefined, set: value })[state];

it.effect.prop(
  "OpenCode Go exists under both aliases only with both bindings, without changing existing thinking declarations",
  { key: Arbitrary.schema(BindingState), url: Arbitrary.schema(BindingState) },
  ({ key, url }) =>
    Effect.sync(() => {
      const enabled = key === "set" && url === "set";

      const deepseekGo = deepseekGoFrom(
        valueOf(url, goUrl),
        valueOf(key, fakeKey)
      );

      const baseline = optionsFor(gateway);
      const options = optionsFor({ ...gateway, deepseekGo });

      expect(deepseekGo !== undefined).toBe(enabled);
      expect(options.declared).toStrictEqual({
        ...baseline.declared,
        models: enabled
          ? {
              ...baseline.declared?.models,
              deepseek: ["low", "high", "max"],
              [modelId]: ["low", "high", "max"],
            }
          : baseline.declared?.models,
      });
      expect(options.declared?.exhaustive).toBe(true);
      expect(options.models.getModel(provider, modelId)).toEqual(
        enabled
          ? expect.objectContaining({
              api: "openai-completions",
              baseUrl: goUrl,
              contextWindow: 1_000_000,
              maxTokens: 384_000,
            })
          : undefined
      );

      for (const alias of aliases) {
        expect(options.modelRefs[alias]).toEqual(
          enabled ? { modelId, provider } : undefined
        );
      }

      if (!enabled) {
        const direct = optionsFor({
          ...gateway,
          deepseekGo: {
            apiKey: Redacted.make(valueOf(key, fakeKey) ?? ""),
            baseUrl: valueOf(url, goUrl) ?? "",
          },
        });

        expect(direct.declared).toStrictEqual(baseline.declared);
        expect(direct.models.getModel(provider, modelId)).toBeUndefined();
      }
    })
);

const chunks = [
  {
    choices: [
      {
        delta: { content: "answer", role: "assistant" },
        index: 0,
        finish_reason: null,
      },
    ],
    id: "response",
    model: modelId,
  },
  {
    choices: [{ delta: {}, index: 0, finish_reason: "stop" }],
    id: "response",
    model: modelId,
  },
];

const sse = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;

const call = {
  ceiling: "max",
  epoch: 0,
  key: "read",
  prompt: "Read the supplied notes",
  runId: "go-run",
  visit: 1,
} as const;

const optionsWithFetch = (
  fetch: NonNullable<GatewayConfig["fetch"]>,
  mode: "enabled" | "no-go" | "no-bridge" = "enabled"
) =>
  optionsFor({
    ...gateway,
    deepseekGo:
      mode === "no-go"
        ? undefined
        : { apiKey: Redacted.make(fakeKey), baseUrl: goUrl, fetch },
    fetch,
    workspaceBridge:
      mode === "no-bridge"
        ? undefined
        : {
            apiKey: Redacted.make("fake-workspace-credential"),
            baseUrl: "https://workspace.invalid/v1/responses",
            fetch,
          },
  });

const ChatPayload = Schema.fromJsonString(
  Schema.Struct({
    model: Schema.Literal(modelId),
    reasoning_effort: Schema.Literals(["low", "high", "max"]),
    thinking: Schema.Struct({ type: Schema.Literal("enabled") }),
  })
);

it.effect(
  "Go requests carry the run session, dedicated user agent and native DeepSeek thinking",
  () =>
    Effect.gen(function* goRequests() {
      const sent: {
        readonly authorized: boolean;
        readonly body: string;
        readonly session: string | null;
        readonly url: string;
        readonly userAgent: string | null;
      }[] = [];

      // @effect-diagnostics-next-line asyncFunction:off -- Injected fetch is the asynchronous provider seam.
      const fetch: NonNullable<GatewayConfig["fetch"]> = async (
        input,
        init
      ) => {
        const request = new Request(input, init);
        sent.push({
          authorized:
            request.headers.get("authorization") === `Bearer ${fakeKey}`,
          body: await request.text(),
          session: request.headers.get("x-opencode-session"),
          url: request.url,
          userAgent: request.headers.get("user-agent"),
        });

        return new Response(sse, {
          headers: { "content-type": "text/event-stream" },
        });
      };

      yield* Thinker.use(({ think }) =>
        Effect.gen(function* thinkThroughGo() {
          for (const [key, model, runId, thinking] of [
            ["first", aliases[0], call.runId, "low"],
            ["second", aliases[1], call.runId, "high"],
            ["first", aliases[1], "another-run", "max"],
          ] as const) {
            const result = yield* think({
              ...call,
              agent: { model, thinking },
              key,
              runId,
            });

            expect(result.output).toBe("answer");
          }
        })
      ).pipe(Effect.provide(piThinker(optionsWithFetch(fetch))));

      expect(sent.map(({ session }) => session)).toEqual([
        promptCacheKeyOf(call.runId),
        promptCacheKeyOf(call.runId),
        promptCacheKeyOf("another-run"),
      ]);

      const efforts: string[] = [];

      for (const request of sent) {
        expect(request).toMatchObject({
          authorized: true,
          url: `${goUrl}/chat/completions`,
          userAgent: "mischief-peons/1",
        });
        expect(request.body).not.toContain("prompt_cache_key");
        const payload = yield* Schema.decodeEffect(ChatPayload)(request.body);

        efforts.push(payload.reasoning_effort);
      }

      expect(efforts).toEqual(["low", "high", "max"]);
    })
);

it.effect(
  "an upstream error echoing the credential is scrubbed before reaching the run",
  () =>
    Effect.gen(function* echoedCredential() {
      // @effect-diagnostics-next-line asyncFunction:off -- Injected fetch is the asynchronous provider seam.
      const fetch: NonNullable<GatewayConfig["fetch"]> = async () =>
        await Promise.resolve(
          Response.json(
            { error: { message: `Rejected credential ${fakeKey}` } },
            { status: 401 }
          )
        );

      const failure = yield* Thinker.use(({ think }) =>
        think({ ...call, agent: { model: "deepseek", thinking: "high" } })
      ).pipe(Effect.provide(piThinker(optionsWithFetch(fetch))), Effect.flip);

      const error = JSON.stringify(failure);

      expect(error).toContain("Rejected credential [redacted]");
      expect(error.includes(fakeKey)).toBe(false);
    })
);

const failureStream = () => {
  const encoder = new TextEncoder();
  const event = `event: error\ndata: ${JSON.stringify({ error: { message: `Stream rejected ${fakeKey}` } })}\n\n`;
  const split = event.indexOf(fakeKey) + 4;

  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(event.slice(0, split)));
        controller.enqueue(encoder.encode(event.slice(split)));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } }
  );
};

it.effect(
  "thrown fetch errors and HTTP 200 error events never persist the credential in a failed think",
  () =>
    Effect.gen(function* confidentialFailure() {
      for (const fault of ["throw", "event"] as const) {
        const storage = new MemoryStorage();
        const commits = vi.spyOn(storage, "commit");

        // @effect-diagnostics-next-line asyncFunction:off -- Injected fetch is the asynchronous provider seam.
        const fetch: NonNullable<GatewayConfig["fetch"]> = async () => {
          if (fault === "throw") {
            throw new Error(`Transport rejected ${fakeKey}`);
          }

          return await Promise.resolve(failureStream());
        };

        const options = {
          ...optionsWithFetch(fetch),
          storageFor: () => Effect.succeed(storage),
        };

        const failure = yield* Thinker.use(({ think }) =>
          think({ ...call, agent: { model: "deepseek", thinking: "high" } })
        ).pipe(Effect.provide(piThinker(options)), Effect.flip);

        const stepReason = Predicate.isTagged(failure, "StepFailed")
          ? failure.reason
          : failure.message;

        const reason = Predicate.isTagged(failure, "ProviderUnavailable")
          ? (failure.error ?? failure.message)
          : stepReason;

        const receipt = JSON.stringify(commits.mock.calls);

        expect(reason.length > 0).toBe(true);
        expect(reason.includes(fakeKey)).toBe(false);
        expect(JSON.stringify(failure).includes(fakeKey)).toBe(false);
        expect(receipt.includes(fakeKey)).toBe(false);

        if (fault === "event") {
          expect(reason.includes("Stream rejected [redacted]")).toBe(true);
          expect(receipt.includes("Stream rejected [redacted]")).toBe(true);
        } else {
          expect(receipt.includes("Connection error")).toBe(true);
        }
      }
    }),
  20_000
);

it.effect(
  "neither DeepSeek alias can dispatch workspace requests to any gateway",
  () =>
    Effect.gen(function* workspaceRefusal() {
      const sent: string[] = [];

      // @effect-diagnostics-next-line asyncFunction:off -- Injected fetch is the asynchronous provider seam.
      const fetch: NonNullable<GatewayConfig["fetch"]> = async (input) => {
        sent.push(new Request(input).url);

        return await Promise.resolve(new Response(null, { status: 401 }));
      };

      for (const [mode, reason] of [
        ["enabled", "cannot route agent.model"],
        ["no-go", "has no pi-durable mapping on this host"],
        ["no-bridge", "agent.workspace has no enabled bridge route"],
      ] as const) {
        const options = optionsWithFetch(fetch, mode);

        for (const model of aliases) {
          const agent = {
            model,
            thinking: "high" as const,
            tools: ["read"],
            workspace: { repo: "example/project", sha: "a".repeat(40) },
          };

          if (options.workspaceModelRef !== undefined) {
            expect(
              options.workspaceModelRef(agent, { modelId, provider })
            ).toEqual(Option.none());
          }

          const failure = yield* Thinker.use(({ think }) =>
            think({ ...call, agent })
          ).pipe(Effect.provide(piThinker(options)), Effect.flip);

          expect(failure._tag).toBe("StepFailed");
          expect(
            Predicate.isTagged(failure, "StepFailed") ? failure.reason : ""
          ).toContain(reason);
        }
      }

      expect(sent).toEqual([]);
    })
);
