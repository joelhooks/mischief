// @effect-diagnostics asyncFunction:off -- pi-ai resolves provider auth and rewrites payloads through async callbacks.
import type {
  ProviderStreams,
  StreamOptions,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { withOpenCodeSessionHeader } from "@earendil-works/pi-ai/providers/opencode-headers";
import { createRegistry } from "@earendil-works/pi-durable";
import type { ModelRef } from "@earendil-works/pi-durable";
import { WORKSPACE_TOOLS } from "@mischief/core";
import { Hash, Option, Redacted, Schema } from "effect";

import { declaredThinkingOf } from "./declared.js";
import type { PiThinkerOptions } from "./pi-thinker.js";
import type { ThinkDefaults } from "./receipt.js";

export const GATEWAY_MODELS = {
  "gpt-6-luna": "gpt-6-luna",
  "gpt-6.1-sol": "gpt-6.1-sol",
  "gpt-6.2-sol": "gpt-6.2-sol",
  luna: "gpt-6-luna",
  sol: "gpt-6.2-sol",
} as const;

const WORKSPACE_BRIDGE_SOL = "gpt-6.1-sol";

type GatewayModelId = (typeof GATEWAY_MODELS)[keyof typeof GATEWAY_MODELS];

interface ModelLimits {
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly thinkingLevelMap?: ThinkingLevelMap;
}

const LIMITS: Readonly<Record<GatewayModelId, ModelLimits>> = {
  "gpt-6-luna": {
    contextWindow: 272_000,
    maxTokens: 128_000,
    thinkingLevelMap: { max: "max", xhigh: "xhigh" },
  },
  "gpt-6.1-sol": { contextWindow: 272_000, maxTokens: 32_000 },
  "gpt-6.2-sol": {
    contextWindow: 500_000,
    maxTokens: 128_000,
    thinkingLevelMap: { max: "max", minimal: null, off: null, xhigh: "xhigh" },
  },
};

export const THINK_DEFAULT: ThinkDefaults = {
  model: GATEWAY_MODELS.sol,
  thinking: "medium",
};

export const THINK_DEFAULT_REVIEW = "2027-01-11";

const PROVIDER = "cliproxy-codex";

const SOL_IDS: ReadonlySet<string> = new Set([
  GATEWAY_MODELS["gpt-6.1-sol"],
  GATEWAY_MODELS["gpt-6.2-sol"],
]);

const bridgeSolRef = (agent: { readonly model?: string }, ref: ModelRef) =>
  ref.provider === PROVIDER &&
  ref.modelId === GATEWAY_MODELS.sol &&
  (agent.model === undefined || agent.model === "sol")
    ? { modelId: WORKSPACE_BRIDGE_SOL, provider: PROVIDER }
    : ref;

const bridgeRefuses = (ref: ModelRef) =>
  ref.provider === PROVIDER &&
  SOL_IDS.has(ref.modelId) &&
  ref.modelId !== WORKSPACE_BRIDGE_SOL;

const DEEPSEEK_PROVIDER = "opencode-go";

const DEEPSEEK_MODEL = "deepseek-v4.1-flash";

const PROMPT_CACHE_KEY_MAX = 64;

const RUN_CACHE_KEY = "mischiefPromptCacheKey";

export const promptCacheKeyOf = (runId: string) => {
  const key = `mischief-${runId}`;

  return key.length <= PROMPT_CACHE_KEY_MAX
    ? key
    : `mischief-${runId.slice(0, 40)}-${Math.abs(Hash.string(runId)).toString(36)}`;
};

const isPayload = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const isKey = Schema.is(Schema.String);

const keyed = (options: StreamOptions): StreamOptions => {
  const key = options.metadata?.[RUN_CACHE_KEY];

  if (!isKey(key) || options.cacheRetention === "none") {
    return options;
  }

  const { onPayload } = options;

  return {
    ...options,
    onPayload: async (payload, model) => {
      const prior = (await onPayload?.(payload, model)) ?? payload;

      return model.api === "openai-responses" && isPayload(prior)
        ? { ...prior, prompt_cache_key: key }
        : prior;
    },
    sessionId: key,
  };
};

export const THINK_STREAM_TIMEOUT_MS = 1_440_000;

export const gatewayStreamOptions = (
  options?: StreamOptions,
  fetch?: StreamOptions["fetch"]
): StreamOptions => {
  const next: StreamOptions = {
    ...options,
    timeoutMs: options?.timeoutMs ?? THINK_STREAM_TIMEOUT_MS,
  };

  if (fetch !== undefined) {
    next.fetch = fetch;
  }

  return keyed(next);
};

const gatewayStreams = (
  api: ProviderStreams,
  fetch: StreamOptions["fetch"]
): ProviderStreams => {
  const optionsOf = (options: StreamOptions | undefined) =>
    gatewayStreamOptions(options, fetch);

  return {
    ...api,
    stream: (model, context, options) =>
      api.stream(model, context, optionsOf(options)),
    streamSimple: (model, context, options) =>
      api.streamSimple(model, context, optionsOf(options)),
  };
};

export interface GatewayEndpoint {
  readonly apiKey: Redacted.Redacted;
  readonly baseUrl: string;
  readonly fetch?: StreamOptions["fetch"];
}

export interface GatewayConfig extends GatewayEndpoint {
  readonly deepseekGo?: GatewayEndpoint | undefined;
  readonly opusBridge?: GatewayEndpoint | undefined;
  readonly workspaceBridge?: GatewayEndpoint | undefined;
}

const endpointFrom = (
  url: string | undefined,
  key: string | undefined
): GatewayEndpoint | undefined =>
  url === undefined ||
  url.trim() === "" ||
  key === undefined ||
  key.trim() === ""
    ? undefined
    : { apiKey: Redacted.make(key), baseUrl: url };

export const opusBridgeFrom = endpointFrom;

export const deepseekGoFrom = endpointFrom;

const currentOpus = "claude-opus-5-6";

const legacyOpus = "claude-opus-5-5";

const opusIds = [legacyOpus, currentOpus] as const;

const opusProvider = ({ apiKey, baseUrl, fetch }: GatewayEndpoint) =>
  createProvider({
    api: gatewayStreams(openAIResponsesApi(), fetch),
    auth: {
      apiKey: {
        name: "Mischief Opus bridge key",
        resolve: async () =>
          await Promise.resolve({
            auth: {
              apiKey: Redacted.value(apiKey),
              headers: { Authorization: `Bearer ${Redacted.value(apiKey)}` },
            },
          }),
      },
    },
    baseUrl,
    id: "claude-bridge",
    models: opusIds.map((id) => ({
      api: "openai-responses",
      baseUrl,
      contextWindow: 1_000_000,
      cost: { cacheRead: 0.2, cacheWrite: 5, input: 4, output: 20 },
      id,
      input: ["text"],
      maxTokens: 128_000,
      name: `Claude Opus ${id === currentOpus ? "5.6" : "5.5"} review bridge`,
      provider: "claude-bridge",
      reasoning: true,
      thinkingLevelMap: {
        max: "xhigh",
        minimal: null,
        off: null,
        xhigh: "xhigh",
      },
    })),
  });

const redactStream = (body: ReadableStream<Uint8Array>, secret: string) => {
  let pending = "";

  return body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(
      new TransformStream<string, string>({
        flush: (controller) => {
          controller.enqueue(pending);
        },
        transform: (chunk, controller) => {
          const text = `${pending}${chunk}`;
          const parts: string[] = [];
          let offset = 0;
          let match = text.indexOf(secret);

          while (match !== -1) {
            parts.push(text.slice(offset, match), "[redacted]");
            offset = match + secret.length;
            match = text.indexOf(secret, offset);
          }

          const tail = text.slice(offset);
          let held = Math.min(tail.length, secret.length - 1);

          while (held > 0 && !secret.startsWith(tail.slice(-held))) {
            held -= 1;
          }

          const end = tail.length - held;

          parts.push(tail.slice(0, end));
          pending = tail.slice(end);
          controller.enqueue(parts.join(""));
        },
      })
    )
    .pipeThrough(new TextEncoderStream());
};

const goFetch = (
  apiKey: Redacted.Redacted,
  fetch: StreamOptions["fetch"]
): typeof globalThis.fetch => {
  const request = fetch ?? globalThis.fetch.bind(globalThis);

  const secret = Redacted.value(apiKey);

  const redact = (text: string) => text.replaceAll(secret, "[redacted]");

  return async (input, init) => {
    try {
      const response = await request(input, init);

      const contentType = response.headers.get("content-type") ?? "";

      const isEventStream = contentType
        .toLowerCase()
        .startsWith("text/event-stream");

      if (response.ok && !isEventStream) {
        return response;
      }

      const headers = new Headers(
        [...response.headers].map(([name, value]) => [name, redact(value)])
      );

      headers.delete("content-length");
      headers.delete("content-encoding");

      let body: Response["body"] | string = null;

      if (response.body !== null) {
        body = isEventStream
          ? redactStream(response.body, secret)
          : redact(await response.text());
      }

      return new Response(body, {
        headers,
        status: response.status,
        statusText: redact(response.statusText),
      });
    } catch (error) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- The original cause can contain the authorization credential.
      throw new Error(
        redact(error instanceof Error ? error.message : String(error))
      );
    }
  };
};

const deepseekProvider = ({ apiKey, baseUrl, fetch }: GatewayEndpoint) =>
  createProvider({
    api: gatewayStreams(
      withOpenCodeSessionHeader(openAICompletionsApi()),
      goFetch(apiKey, fetch)
    ),
    auth: {
      apiKey: {
        name: "Mischief OpenCode Go key",
        resolve: async () =>
          await Promise.resolve({ auth: { apiKey: Redacted.value(apiKey) } }),
      },
    },
    baseUrl,
    id: DEEPSEEK_PROVIDER,
    models: [
      {
        api: "openai-completions",
        baseUrl,
        compat: {
          maxTokensField: "max_tokens",
          requiresReasoningContentOnAssistantMessages: true,
          supportsDeveloperRole: false,
          supportsStore: false,
          supportsStrictMode: true,
          thinkingFormat: "deepseek",
        },
        contextWindow: 1_000_000,
        cost: { cacheRead: 0.003, cacheWrite: 0, input: 0.15, output: 0.6 },
        headers: { "User-Agent": "mischief-peons/1" },
        id: DEEPSEEK_MODEL,
        input: ["text"],
        maxTokens: 384_000,
        name: "DeepSeek V4.1 Flash",
        provider: DEEPSEEK_PROVIDER,
        reasoning: true,
        thinkingLevelMap: {
          high: "high",
          low: "low",
          max: "max",
          medium: null,
          minimal: null,
          off: null,
          xhigh: null,
        },
      },
    ],
  });

export const gatewayThinkerOptions = (
  storageFor: PiThinkerOptions["storageFor"],
  {
    apiKey,
    baseUrl,
    deepseekGo,
    fetch,
    opusBridge,
    workspaceBridge,
  }: GatewayConfig
): PiThinkerOptions => {
  const models = createModels();

  models.setProvider(
    createProvider({
      api: gatewayStreams(openAIResponsesApi(), fetch),
      auth: {
        apiKey: {
          name: "Mischief cliproxy key (mischief-celld)",
          resolve: async () =>
            await Promise.resolve({
              auth: {
                apiKey: Redacted.value(apiKey),
                headers: {
                  Authorization: `Bearer ${Redacted.value(apiKey)}`,
                },
              },
            }),
        },
      },
      baseUrl,
      id: PROVIDER,
      models: [...new Set(Object.values(GATEWAY_MODELS))].map((id) => ({
        api: "openai-responses" as const,
        baseUrl,
        cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
        id,
        input: Array.of<"text">("text"),
        name: id,
        provider: PROVIDER,
        reasoning: true,
        ...LIMITS[id],
      })),
    })
  );

  if (
    opusBridge !== undefined &&
    opusBridge.baseUrl.trim() !== "" &&
    Redacted.value(opusBridge.apiKey).trim() !== ""
  ) {
    models.setProvider(opusProvider(opusBridge));
  }

  const modelRefs: Record<string, ModelRef> = Object.fromEntries(
    Object.entries(GATEWAY_MODELS).map(([name, modelId]) => [
      name,
      { modelId, provider: PROVIDER },
    ])
  );

  if (models.getModel("claude-bridge", currentOpus) !== undefined) {
    modelRefs.opus = { modelId: currentOpus, provider: "claude-bridge" };

    for (const modelId of opusIds) {
      modelRefs[modelId] = { modelId, provider: "claude-bridge" };
    }
  }

  if (
    deepseekGo !== undefined &&
    deepseekGo.baseUrl.trim() !== "" &&
    Redacted.value(deepseekGo.apiKey).trim() !== ""
  ) {
    models.setProvider(deepseekProvider(deepseekGo));
    const ref = { modelId: DEEPSEEK_MODEL, provider: DEEPSEEK_PROVIDER };
    modelRefs.deepseek = ref;
    modelRefs[DEEPSEEK_MODEL] = ref;
  }

  return {
    declared: {
      ...declaredThinkingOf(models, modelRefs, THINK_DEFAULT.thinking),
      exhaustive: true,
    },
    defaults: THINK_DEFAULT,
    modelRefs,
    models,
    registry: createRegistry(),
    storageFor,
    streamFor: (runId) => ({
      metadata: { [RUN_CACHE_KEY]: promptCacheKeyOf(runId) },
    }),
    workspaceModelRef:
      workspaceBridge === undefined
        ? undefined
        : (agent, ref) => {
            if (ref.provider === DEEPSEEK_PROVIDER) {
              return Option.none();
            }

            if (ref.modelId === currentOpus && agent.model !== "opus") {
              return Option.none();
            }

            const bridged =
              agent.model === "opus"
                ? { modelId: legacyOpus, provider: "claude-bridge" }
                : bridgeSolRef(agent, ref);

            const source = models.getModel(bridged.provider, bridged.modelId);
            const { workspace } = agent;

            if (bridgeRefuses(bridged)) {
              return Option.none();
            }

            if (source === undefined || workspace === undefined) {
              return Option.none();
            }

            const tools = (agent.tools ?? []).filter((tool) =>
              WORKSPACE_TOOLS.some((name) => name === tool)
            );

            const provider = `workspace-${encodeURIComponent(JSON.stringify([bridged, workspace, tools]))}`;

            const bridgeUrl = workspaceBridge.baseUrl.replace(
              /\/responses\/?$/u,
              ""
            );

            const api = gatewayStreams(
              openAIResponsesApi(),
              workspaceBridge.fetch
            );

            const withWorkspace = (
              options: StreamOptions | undefined
            ): StreamOptions => ({
              ...options,
              onPayload: async (payload, model) => {
                const prior =
                  (await options?.onPayload?.(payload, model)) ?? payload;

                return isPayload(prior)
                  ? { ...prior, tools, workspace }
                  : prior;
              },
            });

            models.setProvider(
              createProvider({
                api: {
                  ...api,
                  stream: (model, context, options) =>
                    api.stream(model, context, withWorkspace(options)),
                  streamSimple: (model, context, options) =>
                    api.streamSimple(model, context, withWorkspace(options)),
                },
                auth: {
                  apiKey: {
                    name: "Mischief workspace bridge key",
                    resolve: async () =>
                      await Promise.resolve({
                        auth: {
                          apiKey: Redacted.value(workspaceBridge.apiKey),
                          headers: {
                            Authorization: `Bearer ${Redacted.value(workspaceBridge.apiKey)}`,
                          },
                        },
                      }),
                  },
                },
                baseUrl: bridgeUrl,
                id: provider,
                models: [{ ...source, baseUrl: bridgeUrl, provider }],
              })
            );

            return Option.some({ modelId: bridged.modelId, provider });
          },
  };
};
