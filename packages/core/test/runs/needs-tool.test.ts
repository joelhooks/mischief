import { NodeCrypto } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { RunStore } from "../../src/runs/run-store.js";
import { RunReportSchema } from "../../src/runs/schema.js";
import { Judge } from "../../src/steps/judge.js";
import { Mail } from "../../src/steps/mail.js";
import {
  NeedsTool,
  NeedsToolRefusal,
  ResearchToolName,
} from "../../src/steps/needs-tool.js";
import { Operator } from "../../src/steps/operator.js";
import {
  BudgetExhaustedRefusal,
  StepFailed,
} from "../../src/steps/step-failed.js";
import { Thinker } from "../../src/steps/thinker.js";
import { InlineRunHost as RunHost } from "./inline-host.js";

const plan = {
  defaults: { agent: { model: "sol" } },
  envelope: {
    maxAgents: 1,
    maxDepth: 3,
    maxSteps: 10,
    maxThinking: "low",
    models: ["sol"],
    names: [],
    thresholds: { judge: 0.8 },
  },
  goal: "Research public sources",
  id: "research",
  machine: {
    id: "research",
    initial: "research",
    states: {
      done: { type: "final" },
      research: {
        meta: {
          step: {
            kind: "think",
            prompt: "Search GitHub for durable workflows",
            writes: "sources",
          },
        },
        on: { done: { target: "done" } },
      },
    },
  },
};

it.effect.prop(
  "journals the research refusal instead of a sources document and exposes it through the run report",
  { tool: ResearchToolName, exhausted: Schema.Boolean },
  ({ tool, exhausted }) =>
    Effect.gen(function* refusalReport() {
      const refusal = exhausted
        ? BudgetExhaustedRefusal.make({ limit: 20 })
        : NeedsToolRefusal.make({ tool });

      const layer = Layer.mergeAll(
        NodeCrypto.layer,
        RunStore.memory,
        Judge.unwired,
        Mail.unwired,
        Layer.succeed(Operator, Operator.of({ notify: () => Effect.void })),
        Layer.succeed(
          Thinker,
          Thinker.of({
            decide: () => Effect.die("No judge step"),
            elaborate: () => Effect.die("No elaborate step"),
            think: ({ key }) =>
              Effect.fail(
                exhausted
                  ? new StepFailed({
                      key,
                      reason: "research calls exhausted",
                      refusal,
                    })
                  : new NeedsTool({ key, tool })
              ),
          })
        )
      );

      const host = yield* RunHost.make.pipe(Effect.provide(layer));
      const submitted = yield* host.submit("research", plan);
      const read = yield* host.inspect("research");
      const encoded = yield* Schema.encodeEffect(RunReportSchema)(read);

      expect(read).toEqual(submitted);
      expect(encoded.failures).toHaveLength(1);
      expect(
        encoded.failures?.[0]?.refusal,
        JSON.stringify(encoded.failures)
      ).toEqual(refusal);
      expect(encoded.docs).not.toHaveProperty("sources");
    })
);
