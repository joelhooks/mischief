import {
  AgentDoc,
  defineDoc,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  LiveDoc,
} from "@earendil-works/pi-durable";
import type { Conversation, GenerationHooks } from "@earendil-works/pi-durable";
import { ResearchToolName } from "@mischief/core";
import type { ResearchTool } from "@mischief/core";
import { Option, Schema } from "effect";

import { ResearchRefusal } from "./research-brief.js";
import {
  admitResearchSlot,
  budgetExhausted,
  MAX_CALLS,
  ResearchDoc,
  researchBudgetStopped,
  spendResearchCall,
  takeResearchReplay,
} from "./research-budget.js";

export const DEFAULT_WEB_SEARCH_COUNT = 5;

const Query = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512)
);

const Repo = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.isPattern(/^[\da-z-]+\/(?!(?:\.|\.\.)$)[\da-z_.-]+$/iu)
);

const ShortText = Schema.String.check(Schema.isMaxLength(2048));

const inputs = {
  github_read: Schema.Struct({
    path: Schema.optionalKey(ShortText),
    ref: Schema.optionalKey(ShortText),
    repo: Repo,
  }),
  github_search: Schema.Struct({
    kind: Schema.Literals(["repos", "code", "issues"]),
    query: Query,
  }),
  web_fetch: Schema.Struct({ url: ShortText }),
  web_search: Schema.Struct({
    count: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ maximum: 10, minimum: 1 }))
    ),
    query: Query,
  }),
};

const descriptions = {
  github_read:
    "Read the README, text file or directory of a public GitHub repository. repo is owner/repo; omit path (or use README or README.md) for the root README and omit ref for HEAD.",
  github_search:
    "Search public GitHub repositories, code or issues using GitHub search syntax.",
  web_fetch: "Read a public HTTPS page as text without running scripts.",
  web_search: `Search the public web for current sources. Returns titles, URLs and snippets. Count defaults to ${DEFAULT_WEB_SEARCH_COUNT} and is at most 10.`,
};

export interface ResearchResponse {
  readonly body: Schema.Json;
  readonly isError?: true;
}

export type ResearchHandlers = {
  readonly [K in ResearchTool]: (
    input: (typeof inputs)[K]["Type"],
    signal: AbortSignal
  ) => Promise<ResearchResponse>;
};

const decodeArguments = Schema.decodeUnknownSync(Schema.JsonObject);

const isArgumentText = Schema.is(Schema.String);

const canonicalArguments = (name: ResearchTool, args: Schema.JsonObject) => {
  const normalized = Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      isArgumentText(value) ? value.trim() : value,
    ])
  );

  if (name === "web_search" && normalized.count === DEFAULT_WEB_SEARCH_COUNT) {
    delete normalized.count;
  }

  if (name === "github_read") {
    const { path, ref } = normalized;

    if (path === "" || path === "README" || path === "README.md") {
      delete normalized.path;
    }

    if (ref === "" || ref === "HEAD") {
      delete normalized.ref;
    }
  }

  return normalized;
};

const resultKey = (name: ResearchTool, args: Schema.JsonObject) =>
  `${name}:${JSON.stringify(args, Object.keys(args).toSorted())}`;

const previewKey = (
  name: string,
  args: Schema.JsonObject,
  tools: ReadonlySet<string>
) => {
  if (!isResearchTool(name) || !tools.has(name)) {
    return Option.none();
  }

  const normalized = canonicalArguments(name, args);

  const decoded = Schema.decodeUnknownOption(inputs[name], {
    onExcessProperty: "error",
  })(normalized);

  return Option.isSome(decoded)
    ? Option.some(resultKey(name, decoded.value))
    : Option.none();
};

const limitResponse: GenerationHooks["afterResponse"] =
  // @effect-diagnostics-next-line asyncFunction:off -- Pi Durable generation hooks use Promise callbacks.
  async (message, api, context) => {
    if (message.stopReason !== "toolUse") {
      return;
    }

    const saved = await api.snapshot(ResearchDoc, api.conversationId, context);
    const agent = await api.snapshot(AgentDoc, api.conversationId, context);
    const tools = new Set(Array.isArray(agent?.tools) ? agent.tools : []);

    const state = { ...(saved ?? ResearchDoc.definition.initial()) };

    if (state.redrive !== undefined) {
      state.redrive = {
        ...state.redrive,
        remaining: [...state.redrive.remaining],
      };
    }

    message.content = message.content.filter((block) => {
      if (block.type !== "toolCall") {
        return true;
      }

      if (researchBudgetStopped(state)) {
        return false;
      }

      if (
        !takeResearchReplay(
          state,
          Option.getOrUndefined(previewKey(block.name, block.arguments, tools))
        )
      ) {
        spendResearchCall(state);
      }

      return true;
    });
  };

const MAX_RESPONSE_BYTES = 144 * 1024;

interface RecordedResult {
  text: string;
  isError: boolean;
}

// oxlint-disable-next-line typescript/promise-function-async -- This delegates to the Pi Durable commit Promise.
export const prepareResearchRedrive = (
  conversation: Conversation,
  attempt: number,
  context: Parameters<Conversation["commit"]>[1]
) =>
  conversation.commit(
    // @effect-diagnostics-next-line asyncFunction:off -- Pi Durable commits use Promise callbacks.
    async (tx) => {
      const state = await tx.doc(ResearchDoc, conversation.id);

      if (state.redrive?.attempt !== attempt) {
        state.redrive = {
          attempt,
          remaining: [...(state.admitted ?? state.keys)],
        };
      }
    },
    context
  );

const resultDocs = Array.from({ length: MAX_CALLS }, (_, slot) =>
  defineDoc<{ result: { text: string; isError: boolean } | null }>({
    checkpointWhen: () => false,
    fork: "initial",
    history: "latest",
    initial: () => ({ result: null }),
    kind: `mischief.research-result-${slot}`,
    scope: "conversation",
    version: 1,
  })
);

const toolOutput = ({ text, isError }: RecordedResult) => ({
  isError,
  output: [{ type: "text" as const, text }],
});

const toolError = (_tag: string, message: string): RecordedResult => ({
  isError: true,
  text: JSON.stringify({ _tag, message }),
});

const registration = <K extends ResearchTool>(
  name: K,
  input: Schema.Codec<Parameters<ResearchHandlers[K]>[0], unknown>,
  execute: (
    args: Parameters<ResearchHandlers[K]>[0],
    signal: AbortSignal
  ) => Promise<ResearchResponse>
) => {
  const decode = Schema.decodeUnknownOption(input, {
    onExcessProperty: "error",
  });

  return defineTool({
    callers: ["model"],
    description: descriptions[name],
    executionMode: "sequential",
    // @effect-diagnostics-next-line asyncFunction:off -- Pi Durable tool tasks and commits use Promise callbacks.
    execute: async (args, api, context) => {
      const decoded = decode(args);

      // @effect-diagnostics-next-line asyncFunction:off -- Pi Durable tool tasks and commits use Promise callbacks.
      const admission = await api.commit(async (tx) => {
        const state = await tx.doc(ResearchDoc, api.conversationId);
        const live = await tx.doc(LiveDoc, api.conversationId);

        if (admitResearchSlot(state, live, api.taskId) !== "fresh") {
          return budgetExhausted;
        }

        const refusal = await tx.doc(ResearchRefusal, api.conversationId);

        if (refusal.tool !== undefined) {
          return toolError(
            "ResearchStopped",
            "The think already recorded an ungranted tool it needs."
          );
        }

        const key = Option.isSome(decoded)
          ? resultKey(name, decoded.value)
          : undefined;

        const existing = key === undefined ? -1 : state.keys.indexOf(key);
        const resultDoc = resultDocs[existing];

        const saved =
          resultDoc === undefined
            ? null
            : await tx.doc(resultDoc, api.conversationId);

        const recorded = saved?.result;

        const result =
          recorded === null || recorded === undefined
            ? toolError(
                "Interrupted",
                "The earlier attempt ended before recording a result. Use another public source."
              )
            : { isError: recorded.isError, text: recorded.text };

        if (existing !== -1 && takeResearchReplay(state, key)) {
          return result;
        }

        if (!spendResearchCall(state)) {
          return budgetExhausted;
        }

        if (key === undefined) {
          return toolError(
            "InvalidInput",
            `Invalid ${name} arguments. Send only the fields in the tool schema and retry.`
          );
        }

        state.admitted ??= [...state.keys];
        state.admitted.push(key);

        if (existing !== -1) {
          return result;
        }

        state.keys.push(key);

        return { slot: state.keys.length - 1 };
      }, context);

      if (!("slot" in admission)) {
        return toolOutput(admission);
      }

      const resultDoc = resultDocs[admission.slot];

      if (resultDoc === undefined || Option.isNone(decoded)) {
        return toolOutput(budgetExhausted);
      }

      const deadline = AbortSignal.timeout(10_000);

      const signal =
        context.abortSignal === undefined
          ? deadline
          : AbortSignal.any([deadline, context.abortSignal]);

      const result = await execute(decoded.value, signal)
        .then(({ body, isError }): RecordedResult => ({
          isError: isError === true,
          text: JSON.stringify(body),
        }))
        .catch(() =>
          signal.aborted
            ? toolError(
                "TimedOut",
                "The research call stopped before it could finish. Use existing sources or a different request."
              )
            : toolError(
                "ResearchFailed",
                "The research request failed without a usable response. Try another public source."
              )
        );

      // @effect-diagnostics-next-line asyncFunction:off -- Pi Durable tool tasks and commits use Promise callbacks.
      await api.commit(async (tx) => {
        const saved = await tx.doc(resultDoc, api.conversationId);
        saved.result = result;
      }, context);

      return toolOutput(result);
    },
    name,
    outputLimits: { maxBytes: MAX_RESPONSE_BYTES },
    parameters: {
      ...Schema.toJsonSchemaDocument(input).schema,
      additionalProperties: false,
    },
    prepareArguments: (args) =>
      Option.getOrThrowWith(
        decode(canonicalArguments(name, decodeArguments(args))),
        () =>
          new Error(
            `Invalid ${name} arguments. Send only the fields in the tool schema and retry.`
          )
      ),
    replay: "unsafe",
  });
};

export const researchExtension = (
  handlers: ResearchHandlers,
  afterTools: GenerationHooks["afterTools"]
) =>
  defineExtension({
    hooks: [hook(GenerationTask, { afterResponse: limitResponse, afterTools })],
    name: "mischief.research",
    tools: [
      registration("web_search", inputs.web_search, handlers.web_search),
      registration("web_fetch", inputs.web_fetch, handlers.web_fetch),
      registration(
        "github_search",
        inputs.github_search,
        handlers.github_search
      ),
      registration("github_read", inputs.github_read, handlers.github_read),
    ],
  });

export const isResearchTool = Schema.is(ResearchToolName);
