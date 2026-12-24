import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { expect, it } from "@effect/vitest";
import { BudgetExhaustedRefusal, Thinker } from "@mischief/core";
import { Effect, Predicate } from "effect";
import { TestClock } from "effect/testing";
import { assert, vi } from "vitest";

import { piThinker } from "../dist/index.js";
import type { PiThinkerOptions, ResearchHandlers } from "../dist/index.js";
import { nodeSqliteStorageFor } from "../dist/node-storage.js";
import { temporaryWorld } from "./faux-world.js";

const tools = ["github_read", "github_search", "web_fetch", "web_search"];

const list = (context: TranscriptContext) =>
  context.messages
    .flatMap((message) =>
      message.role === "system"
        ? (message.toolsAdded?.map(({ name }) => name) ?? [])
        : []
    )
    .toSorted();

const results = (context: TranscriptContext) =>
  context.messages.flatMap((message) =>
    message.role === "toolResult"
      ? message.content.flatMap((block) =>
          block.type === "text" ? [block.text] : []
        )
      : []
  );

const optionsFor = (
  storage: MemoryStorage,
  responses: FauxResponseStep[],
  research?: ResearchHandlers
): PiThinkerOptions => {
  const fake = fauxProvider({ api: "faux" });
  const models = createModels();
  models.setProvider(fake.provider);
  fake.setResponses(responses);

  return {
    modelRefs: {
      deepseek: { modelId: fake.getModel().id, provider: fake.provider.id },
    },
    models,
    registry: createRegistry(),
    researchFor: research === undefined ? undefined : () => research,
    storageFor: () => Effect.succeed(storage),
  };
};

const call = {
  agent: { model: "deepseek", tools },
  ceiling: "high",
  epoch: 0,
  key: "research",
  prompt: "Collect primary sources on durable workflows",
  runId: "research-fixture",
  visit: 1,
} satisfies Parameters<Thinker["Service"]["think"]>[0];

const ask = (options: PiThinkerOptions, input = call) =>
  Thinker.use(({ think }) => think(input)).pipe(
    Effect.provide(piThinker(options))
  );

const handlersFor = (called: string[]): ResearchHandlers => {
  const handler =
    (name: string) =>
    // @effect-diagnostics-next-line asyncFunction:off -- Mock tool handlers implement Pi Durable's Promise callbacks.
    async () => {
      called.push(name);

      return await Promise.resolve({ body: { source: name } });
    };

  return {
    github_read: handler("github_read"),
    github_search: handler("github_search"),
    web_fetch: handler("web_fetch"),
    web_search: handler("web_search"),
  };
};

it.effect(
  "redrive reuses the recorded search when the next call spells out the default count",
  () =>
    Effect.gen(function* defaultCountRedrive() {
      const storage = new MemoryStorage();
      const storageFor = nodeSqliteStorageFor(temporaryWorld());
      const called: string[] = [];
      const handlers = handlersFor(called);
      const query = "durable workflows";

      const first = optionsFor(
        storage,
        [
          () =>
            fauxAssistantMessage([fauxToolCall("web_search", { query })], {
              stopReason: "toolUse",
            }),
          () =>
            fauxAssistantMessage("", {
              errorMessage: "429 Too Many Requests; retry-after: 120",
              stopReason: "error",
            }),
        ],
        handlers
      );

      const failure = yield* ask({ ...first, storageFor }).pipe(Effect.flip);

      expect(failure._tag, failure.message).toBe("ProviderUnavailable");
      expect(called).toEqual(["web_search"]);

      const redrive = optionsFor(
        storage,
        [
          () =>
            fauxAssistantMessage(
              [fauxToolCall("web_search", { query, count: 5 })],
              { stopReason: "toolUse" }
            ),
          (context) => {
            expect(results(context)).toEqual(['{"source":"web_search"}']);

            return fauxAssistantMessage("used the recorded source");
          },
        ],
        handlers
      );

      expect((yield* ask({ ...redrive, storageFor })).output).toBe(
        "used the recorded source"
      );
      expect(called).toEqual(["web_search"]);
    }).pipe(TestClock.withLive)
);

const readGitHub =
  (args: { repo: string; path?: string; ref?: string }) => () =>
    fauxAssistantMessage([fauxToolCall("github_read", args)], {
      stopReason: "toolUse",
    });

it.effect(
  "redrive reuses the recorded root README across omitted, blank and named paths",
  () =>
    Effect.gen(function* readmeRedrive() {
      const storage = new MemoryStorage();
      const storageFor = nodeSqliteStorageFor(temporaryWorld());
      const called: string[] = [];
      const handlers = handlersFor(called);
      const repo = "effect-ts/effect";

      const first = optionsFor(
        storage,
        [
          readGitHub({ repo }),
          readGitHub({ repo, path: "", ref: "" }),
          () =>
            fauxAssistantMessage("", {
              errorMessage: "429 Too Many Requests; retry-after: 120",
              stopReason: "error",
            }),
        ],
        handlers
      );

      const failure = yield* ask({ ...first, storageFor }).pipe(Effect.flip);

      expect(failure._tag, failure.message).toBe("ProviderUnavailable");
      expect(called).toEqual(["github_read"]);

      const redrive = optionsFor(
        storage,
        [
          readGitHub({ repo: ` ${repo} `, path: " README ", ref: "HEAD" }),
          readGitHub({ repo, path: "README.md" }),
          (context) => {
            expect(results(context)).toEqual([
              '{"source":"github_read"}',
              '{"source":"github_read"}',
            ]);

            return fauxAssistantMessage("used the recorded README");
          },
        ],
        handlers
      );

      expect((yield* ask({ ...redrive, storageFor })).output).toBe(
        "used the recorded README"
      );
      expect(called).toEqual(["github_read"]);
    }).pipe(TestClock.withLive)
);

const toolRound = () =>
  fauxAssistantMessage(
    Array.from({ length: 5 }, () => [
      fauxToolCall("github_read", { repo: "effect-ts/effect" }),
      fauxToolCall("github_search", { kind: "repos", query: "durable effect" }),
      fauxToolCall("web_fetch", { url: "https://example.com" }),
      fauxToolCall("web_search", { count: 2, query: "durable effects" }),
    ]).flat(),
    { stopReason: "toolUse" }
  );

it.effect(
  "redrives all twenty calls after an outage without spending the budget again or refetching",
  () =>
    Effect.gen(function* durableResearch() {
      const storage = new MemoryStorage();
      const storageFor = nodeSqliteStorageFor(temporaryWorld());
      const called: string[] = [];
      const handlers = handlersFor(called);

      const expectResult = (context: TranscriptContext) => {
        expect(results(context)).toEqual(
          Array.from({ length: 5 }, () =>
            tools.map((name) => JSON.stringify({ source: name }))
          ).flat()
        );
      };

      const first = optionsFor(
        storage,
        [
          (context) => {
            expect(list(context)).toEqual(tools);

            return toolRound();
          },
          (context) => {
            expectResult(context);

            return fauxAssistantMessage("", {
              errorMessage: "429 Too Many Requests; retry-after: 120",
              stopReason: "error",
            });
          },
        ],
        handlers
      );

      const failure = yield* ask({ ...first, storageFor }).pipe(Effect.flip);
      expect(failure._tag, failure.message).toBe("ProviderUnavailable");
      expect(called.toSorted()).toEqual(tools);

      const redrive = optionsFor(
        storage,
        [
          () => toolRound(),
          (context) => {
            expectResult(context);

            return fauxAssistantMessage(
              [fauxToolCall("web_search", { query: "new source over budget" })],
              { stopReason: "toolUse" }
            );
          },
          (context) => {
            expect(results(context)).toHaveLength(21);
            expect(results(context).at(-1)).toContain("BudgetExhausted");

            return fauxAssistantMessage("four recorded sources");
          },
        ],
        handlers
      );

      expect((yield* ask({ ...redrive, storageFor })).output).toBe(
        "four recorded sources"
      );
      const replay = optionsFor(storage, [], handlers);
      expect((yield* ask({ ...replay, storageFor })).output).toBe(
        "four recorded sources"
      );
      expect(called.toSorted()).toEqual(tools);
    }).pipe(TestClock.withLive)
);

const askForMissingTool: FauxResponseStep = (context) => {
  expect(list(context)).toEqual(["needs_tool", "web_fetch"]);

  const definitions = context.messages.flatMap((message) =>
    message.role === "system" ? (message.toolsAdded ?? []) : []
  );

  const refusal = definitions.find(({ name }) => name === "needs_tool");
  expect(refusal?.parameters).toMatchObject({
    properties: {
      tool: { enum: ["web_search", "github_search", "github_read"] },
      why: { type: "string" },
    },
  });

  return fauxAssistantMessage(
    [
      fauxToolCall("needs_tool", {
        tool: "github_search",
        why: "The brief needs live repository results.",
      }),
      fauxToolCall("web_fetch", { url: "https://example.com" }),
    ],
    { stopReason: "toolUse" }
  );
};

it.effect(
  "ends a granted think via needs_tool without another model request or a later fetch",
  () =>
    Effect.gen(function* declaredRefusal() {
      const called: string[] = [];
      const handlers = handlersFor(called);

      const input = {
        ...call,
        agent: { model: "deepseek", tools: ["web_fetch"] },
      };

      const storage = new MemoryStorage();
      const storageFor = nodeSqliteStorageFor(temporaryWorld());

      const unexpectedModelTurn = vi.fn(() =>
        fauxAssistantMessage("unexpected model turn")
      );

      const refused = yield* ask(
        {
          ...optionsFor(
            storage,
            [askForMissingTool, unexpectedModelTurn],
            handlers
          ),
          storageFor,
        },
        input
      ).pipe(Effect.flip);

      expect(refused._tag).toBe("NeedsTool");
      expect(refused).toMatchObject({ tool: "github_search" });

      const repeated = yield* ask(
        { ...optionsFor(storage, [unexpectedModelTurn], handlers), storageFor },
        input
      ).pipe(Effect.flip);

      expect(unexpectedModelTurn).not.toHaveBeenCalled();
      expect(repeated._tag, repeated.message).toBe("NeedsTool");
      expect(repeated).toMatchObject({ tool: "github_search" });
      expect(called).toEqual([]);
    }).pipe(TestClock.withLive)
);

const promptOf = (context: TranscriptContext) =>
  context.messages.flatMap((message) => {
    if (message.role !== "system" && message.role !== "user") {
      return [];
    }

    return [
      {
        role: message.role,
        content: message.content,
        sections: message.role === "system" ? message.sections : undefined,
      },
    ];
  });

it.effect(
  "advertises no research tools when unconfigured and keeps the no-grant prompt unchanged",
  () =>
    Effect.gen(function* promptParity() {
      const prompts: unknown[] = [];

      const capture: FauxResponseStep = (context) => {
        prompts.push(promptOf(context));
        expect(list(context)).toEqual([]);

        return fauxAssistantMessage("ordinary result");
      };

      const input = {
        ...call,
        agent: { model: "deepseek", tools: [] },
        prompt: "Search GitHub for durable workflows",
      };

      yield* ask(optionsFor(new MemoryStorage(), [capture]), input);
      yield* ask(
        optionsFor(new MemoryStorage(), [capture], handlersFor([])),
        input
      );

      yield* ask(optionsFor(new MemoryStorage(), [capture]), {
        ...input,
        agent: { model: "deepseek", tools: ["web_search"] },
      });

      expect(prompts).toHaveLength(3);
      expect(prompts[1]).toEqual(prompts[0]);
      expect(prompts[2]).toEqual(prompts[0]);
    }).pipe(TestClock.withLive)
);

const webAlternativesReply: FauxResponseStep = (context) => {
  expect(list(context)).toEqual(["needs_tool", "web_search"]);

  return fauxAssistantMessage('{"_tag":"NeedsTool","tool":"github_search"}');
};

it.effect("does not interpret ordinary answer text as a refusal", () =>
  Effect.gen(function* webAlternatives() {
    const prompt = "Search the web for alternatives to GitHub";
    const handlers = handlersFor([]);

    const options = optionsFor(
      new MemoryStorage(),
      [webAlternativesReply],
      handlers
    );

    expect(
      (yield* ask(options, {
        ...call,
        prompt,
        agent: { model: "deepseek", tools: ["web_search"] },
      })).output
    ).toBe('{"_tag":"NeedsTool","tool":"github_search"}');
  }).pipe(TestClock.withLive)
);

it.effect(
  "counts cached calls toward the budget and returns a successful stop signal",
  () =>
    Effect.gen(function* limitedRound() {
      const calls: string[] = [];
      const storage = new MemoryStorage();

      const round = Array.from({ length: 21 }, () =>
        fauxToolCall("web_search", { query: "source 0" })
      );

      const options = optionsFor(
        storage,
        [
          () => fauxAssistantMessage(round, { stopReason: "toolUse" }),
          (context) => {
            const recorded = results(context);
            expect(recorded).toHaveLength(21);
            expect(recorded.slice(0, 20)).toEqual(
              Array.from({ length: 20 }, () => '{"source":"web_search"}')
            );
            expect(recorded.at(-1)).toContain("BudgetExhausted");

            const final = context.messages.findLast(
              (message) => message.role === "toolResult"
            );

            expect(final?.isError).toBe(false);

            return fauxAssistantMessage("enough sources");
          },
        ],
        handlersFor(calls)
      );

      expect((yield* ask(options)).output).toBe("enough sources");
      expect(calls).toHaveLength(1);
    }).pipe(TestClock.withLive)
);

const refusalBudgetRound = () =>
  fauxAssistantMessage(
    [
      ...Array.from({ length: 19 }, () =>
        fauxToolCall("needs_tool", {
          tool: "web_fetch",
          why: "This tool is already granted.",
        })
      ),
      fauxToolCall("web_fetch", { url: "https://example.com" }),
      fauxToolCall("needs_tool", { tool: "github_search" }),
      fauxToolCall("web_fetch", { url: "https://example.org" }),
    ],
    { stopReason: "toolUse" }
  );

const refuseAtLimit: FauxResponseStep = (context) => {
  const replies = results(context);
  expect(replies).toHaveLength(22);
  expect(
    replies
      .slice(0, 19)
      .every((text) => text.includes("Choose an ungranted research tool"))
  ).toBe(true);
  expect(replies[19]).toBe('{"source":"web_fetch"}');
  expect(replies[20]).toContain("BudgetExhausted");
  expect(replies[21]).toContain("BudgetExhausted");

  return fauxAssistantMessage(
    [
      fauxToolCall("needs_tool", {
        tool: "github_search",
        why: "The step needs live repository search.",
      }),
    ],
    { stopReason: "toolUse" }
  );
};

it.effect(
  "charges invalid needs_tool calls and still accepts a valid refusal at the cap",
  () =>
    Effect.gen(function* refusalBudget() {
      const called: string[] = [];

      const options = optionsFor(
        new MemoryStorage(),
        [refusalBudgetRound, refuseAtLimit],
        handlersFor(called)
      );

      const refused = yield* ask(options, {
        ...call,
        agent: { model: "deepseek", tools: ["web_fetch"] },
      }).pipe(Effect.flip);

      expect(refused._tag, refused.message).toBe("NeedsTool");
      expect(refused).toMatchObject({ tool: "github_search" });
      expect(called).toEqual(["web_fetch"]);
    }).pipe(TestClock.withLive)
);

const nineteenFetches: FauxResponseStep = () =>
  fauxAssistantMessage(
    Array.from({ length: 19 }, () =>
      fauxToolCall("web_fetch", { url: "https://example.com" })
    ),
    { stopReason: "toolUse" }
  );

it.effect(
  "charges an unavailable call before the next offered call in the same batch",
  () =>
    Effect.gen(function* budgetOrder() {
      const called: string[] = [];

      const options = optionsFor(
        new MemoryStorage(),
        [
          nineteenFetches,
          () =>
            fauxAssistantMessage(
              [
                fauxToolCall("not_offered", {}),
                fauxToolCall("web_fetch", { url: "https://example.org" }),
              ],
              { stopReason: "toolUse" }
            ),
          (context) => {
            const tail = results(context).slice(19);

            expect(tail).toHaveLength(2);
            expect(tail[0]).toContain("Tool not_offered is not available");
            expect(tail[1]).toContain("BudgetExhausted");

            return fauxAssistantMessage("finished with the first source");
          },
        ],
        handlersFor(called)
      );

      expect((yield* ask(options)).output).toBe(
        "finished with the first source"
      );
      expect(called).toEqual(["web_fetch"]);
    }).pipe(TestClock.withLive)
);

const excessRound =
  (mode: "fresh" | "redrive"): FauxResponseStep =>
  () =>
    fauxAssistantMessage(
      Array.from({ length: 8 }, (_, index) => {
        if (mode === "redrive" && index > 0) {
          return fauxToolCall("github_read", { repo: "effect-ts/effect" });
        }

        return fauxToolCall(index % 2 === 0 ? "web_fetch" : "not_offered", {
          url: `https://example.org/${index}`,
        });
      }),
      { stopReason: "toolUse" }
    );

it.effect.each(["fresh", "redrive"] as const)(
  "keeps only the first refusal and two grace calls in one %s response",
  (mode) =>
    Effect.gen(function* batchBudget() {
      const storageFor = nodeSqliteStorageFor(temporaryWorld());
      const called: string[] = [];

      const handlers = handlersFor(called);

      if (mode === "redrive") {
        const outage = optionsFor(
          new MemoryStorage(),
          [
            toolRound,
            () =>
              fauxAssistantMessage("", {
                errorMessage: "429 Too Many Requests; retry-after: 120",
                stopReason: "error",
              }),
          ],
          handlers
        );

        const failure = yield* ask({ ...outage, storageFor }).pipe(Effect.flip);
        expect(failure._tag, failure.message).toBe("ProviderUnavailable");
      }

      const responses =
        mode === "redrive"
          ? [excessRound(mode)]
          : [toolRound, excessRound(mode)];

      const options = optionsFor(new MemoryStorage(), responses, handlers);

      const failure = yield* ask({ ...options, storageFor }).pipe(Effect.flip);

      expect(
        Predicate.isTagged(failure, "StepFailed") && failure.refusal
      ).toEqual(BudgetExhaustedRefusal.make({ limit: 20 }));
      expect(called).toEqual(tools);

      const storage = yield* Effect.acquireRelease(
        storageFor(call.runId),
        (opened) =>
          Effect.promise(opened.close.bind(opened, BACKGROUND_CONTEXT))
      );

      const conversations = yield* Effect.promise(
        storage.scanConversations.bind(
          storage,
          {},
          10,
          undefined,
          BACKGROUND_CONTEXT
        )
      );

      const conversation = conversations.items.find(
        ({ id }) => id !== ROOT_CONVERSATION_ID
      );

      assert.isDefined(conversation);

      const entries = yield* Effect.promise(
        storage.scanEntries.bind(
          storage,
          { conversationId: conversation.id },
          100,
          undefined,
          BACKGROUND_CONTEXT
        )
      );

      const toolResults = entries.items
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === "toolResult");

      expect(toolResults).toHaveLength(23);
    }).pipe(TestClock.withLive)
);

it.effect.each(["web_fetch", "not_offered"])(
  "stops repeated %s calls at the budget boundary and does not redrive the model",
  (tool) =>
    Effect.gen(function* budgetStop() {
      const storageFor = nodeSqliteStorageFor(temporaryWorld());
      const called: string[] = [];
      const turns: number[] = [];

      const repeat: FauxResponseStep = () => {
        turns.push(1);

        return fauxAssistantMessage(
          [fauxToolCall(tool, { url: "https://example.org" })],
          { stopReason: "toolUse" }
        );
      };

      const options = {
        ...optionsFor(
          new MemoryStorage(),
          [toolRound, ...Array.from({ length: 8 }, () => repeat)],
          handlersFor(called)
        ),
        storageFor,
      };

      const failure = yield* ask(options).pipe(Effect.flip);

      const initialSources = [
        "github_read",
        "github_search",
        "web_fetch",
        "web_search",
      ];

      expect(
        Predicate.isTagged(failure, "StepFailed") && failure.refusal
      ).toEqual(BudgetExhaustedRefusal.make({ limit: 20 }));
      expect(turns).toHaveLength(3);
      expect(called).toEqual(initialSources);

      const redriven = yield* ask(options).pipe(Effect.flip);

      expect(redriven).toEqual(failure);
      expect(turns).toHaveLength(3);
      expect(called).toEqual(initialSources);
    }).pipe(TestClock.withLive)
);

it.effect("aborts a pending web fetch at its own ten-second deadline", () =>
  Effect.gen(function* deadline() {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);

    const timeout = yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi
          .spyOn(AbortSignal, "timeout")
          .mockImplementation((ms) => nativeTimeout(ms === 10_000 ? 5 : ms))
      ),
      (spy) =>
        Effect.sync(() => {
          spy.mockRestore();
        })
    );

    const handlers: ResearchHandlers = {
      ...handlersFor([]),
      // @effect-diagnostics-next-line asyncFunction:off -- Wait for an AbortSignal like a pending provider request.
      web_fetch: async (_input, signal) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const abort = () => {
              controller.error(new Error("private provider error"));
            };

            if (signal.aborted) {
              abort();
            } else {
              signal.addEventListener("abort", abort, { once: true });
            }
          },
        });

        return { body: await new Response(body).text() };
      },
    };

    const options = optionsFor(
      new MemoryStorage(),
      [
        () =>
          fauxAssistantMessage(
            [fauxToolCall("web_fetch", { url: "https://example.com/slow" })],
            { stopReason: "toolUse" }
          ),
        (context) => {
          const messages = results(context);
          expect(messages).toHaveLength(1);
          expect(messages[0]).toContain("TimedOut");
          expect(messages[0]).not.toContain("private provider error");

          return fauxAssistantMessage("continued without that source");
        },
      ],
      handlers
    );

    expect((yield* ask(options)).output).toBe("continued without that source");
    expect(timeout).toHaveBeenCalledWith(10_000);
  }).pipe(Effect.scoped, TestClock.withLive)
);
