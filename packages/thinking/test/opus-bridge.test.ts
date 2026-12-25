import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { expect, it } from "@effect/vitest";
import {
  DeclaredThinking,
  Thinker,
  thinkingLevels,
  validatePlan,
} from "@mischief/core";
import { Effect, Exit, Redacted, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import {
  gatewayThinkerOptions,
  opusBridgeFrom,
  piThinker,
} from "../dist/index.js";
import type { GatewayConfig } from "../dist/index.js";
import { nodeSqliteStorageFor } from "../dist/node-storage.js";
import { temporaryWorld } from "./faux-world.js";

const configured = Schema.Literals(["absent", "empty", "set"]);

const valueOf = (state: typeof configured.Type, value: string) =>
  ({ absent: undefined, empty: "", set: value })[state];

const SSE = [
  {
    item: { content: [], id: "m", type: "message" },
    output_index: 0,
    type: "response.output_item.added",
  },
  { delta: "verdict", output_index: 0, type: "response.output_text.delta" },
  {
    item: {
      content: [{ text: "verdict", type: "output_text" }],
      id: "m",
      type: "message",
    },
    output_index: 0,
    type: "response.output_item.done",
  },
  {
    response: {
      id: "r",
      status: "completed",
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
    },
    type: "response.completed",
  },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join("");

it.effect(
  "a parked exact 5.5 review resumes on 5.5 after the gateway is rebuilt with a newer default",
  () =>
    Effect.gen(function* resumeReview() {
      const storageFor = nodeSqliteStorageFor(temporaryWorld());
      const seen: string[] = [];

      const review = () => {
        const options = gatewayThinkerOptions(storageFor, {
          apiKey: Redacted.make("gateway-key"),
          baseUrl: "https://gateway.invalid/v1",
          opusBridge: {
            apiKey: Redacted.make("opus-key"),
            baseUrl: "https://opus.invalid/v1",
            // @effect-diagnostics-next-line asyncFunction:off -- The provider calls fetch asynchronously across the restart.
            fetch: async (_input, init) => {
              const body = Schema.decodeUnknownSync(
                Schema.fromJsonString(Schema.Struct({ model: Schema.String }))
              )(init?.body);

              seen.push(body.model);

              return await Promise.resolve(
                seen.length === 1
                  ? Response.json(
                      { error: { message: "busy" } },
                      {
                        status: 503,
                        headers: { "content-type": "application/json" },
                      }
                    )
                  : new Response(SSE, {
                      headers: { "content-type": "text/event-stream" },
                    })
              );
            },
          },
        });

        expect(options.modelRefs.opus?.modelId).toBe("claude-opus-5-6");
        expect(options.modelRefs["claude-opus-5-7"]).toBeUndefined();

        return Thinker.use(({ think }) =>
          think({
            agent: { model: "claude-opus-5-5", thinking: "high" },
            ceiling: "high",
            epoch: 0,
            key: "review",
            prompt: "fixed diff",
            runId: "frozen-review",
            visit: 1,
          })
        ).pipe(Effect.provide(piThinker(options)));
      };

      expect((yield* Effect.flip(review()))._tag).toBe("ProviderUnavailable");
      expect((yield* review()).output).toBe("verdict");
      expect(seen).toEqual(["claude-opus-5-5", "claude-opus-5-5"]);
    })
);

it.effect.prop(
  "Opus exists only with both bridge settings; submit refuses undeclared levels and accepted thinks reach only the Opus provider",
  {
    key: Arbitrary.schema(configured),
    level: Arbitrary.schema(Schema.Literals(thinkingLevels)),
    name: Arbitrary.schema(
      Schema.Literals(["opus", "claude-opus-5-5", "claude-opus-5-6"])
    ),
    url: Arbitrary.schema(configured),
  },
  ({ key, level, name, url }) =>
    Effect.gen(function* opusRouting() {
      const sent: { readonly body: string; readonly url: string }[] = [];

      // @effect-diagnostics-next-line asyncFunction:off -- A fake fetch implements the actual asynchronous provider boundary.
      const fetch: NonNullable<GatewayConfig["fetch"]> = async (
        input,
        init
      ) => {
        sent.push({
          body: Schema.decodeUnknownSync(Schema.String)(init?.body),
          url: new Request(input).url,
        });

        return await Promise.resolve(
          new Response(SSE, {
            headers: { "content-type": "text/event-stream" },
          })
        );
      };

      const bridge = opusBridgeFrom(
        valueOf(url, "https://opus.invalid/v1"),
        valueOf(key, "opus-key")
      );

      const options = gatewayThinkerOptions(
        () => Effect.succeed(new MemoryStorage()),
        {
          apiKey: Redacted.make("codex-key"),
          baseUrl: "https://codex.invalid/v1",
          fetch,
          opusBridge: bridge === undefined ? undefined : { ...bridge, fetch },
        }
      );

      const enabled = key === "set" && url === "set";
      const supported = enabled && level !== "off" && level !== "minimal";
      expect(options.modelRefs[name] !== undefined).toBe(enabled);

      const plan = {
        defaults: { agent: {} },
        envelope: {
          maxAgents: 1,
          maxDepth: 2,
          maxSteps: 5,
          maxThinking: "max",
          models: [name],
          names: [],
          thresholds: { judge: 0.8 },
        },
        id: "opus-review",
        machine: {
          id: "opus-review",
          initial: "review",
          states: {
            done: { type: "final" },
            review: {
              meta: {
                step: {
                  agent: { model: name, thinking: level },
                  kind: "think",
                  prompt: "fixed diff",
                },
              },
              on: { done: { target: "done" } },
            },
          },
        },
        version: 1,
      };

      const validated = yield* Effect.exit(
        validatePlan(plan).pipe(
          Effect.provideService(
            DeclaredThinking,
            options.declared ?? { fallback: "medium", models: {} }
          )
        )
      );

      expect(Exit.isSuccess(validated), JSON.stringify(validated)).toBe(
        supported
      );

      if (!supported) {
        expect(sent).toHaveLength(0);

        return;
      }

      const thought = yield* Thinker.use(({ think }) =>
        think({
          agent: { model: name, thinking: level },
          ceiling: "max",
          epoch: 0,
          key: "review",
          prompt: "fixed diff",
          runId: "opus-review",
          visit: 1,
        })
      ).pipe(Effect.provide(piThinker(options)));

      expect(thought.output).toBe("verdict");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe("https://opus.invalid/v1/responses");

      const body = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            model: Schema.String,
            reasoning: Schema.Struct({ effort: Schema.String }),
          })
        )
      )(sent[0]?.body ?? "");

      expect(body.model).toBe(name === "opus" ? "claude-opus-5-6" : name);
      expect(body.reasoning.effort).toBe(level === "max" ? "xhigh" : level);
      expect(thought.receipt?.effective.thinking).toBe(body.reasoning.effort);
    }),
  { arbitrary: { runs: 150 } }
);
