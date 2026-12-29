import { expect, it } from "@effect/vitest";
import { Effect, Ref, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import { capturedBody } from "./messages-fixture.js";
import { messages, modelProxy, responses } from "./sealed-proxy-fixture.js";

const Effort = Schema.Literals(["low", "medium", "high", "xhigh", "max"]);

const MaybeEffort = Schema.UndefinedOr(Effort);

const cap = (effort: typeof MaybeEffort.Type) =>
  effort === "max" ? "xhigh" : effort;

const configOf = (effort: typeof MaybeEffort.Type) =>
  effort === undefined ? undefined : { effort };

const bodyOf = (
  top: typeof MaybeEffort.Type,
  turns: readonly (typeof MaybeEffort.Type)[]
) => ({
  ...capturedBody,
  messages: [
    ...capturedBody.messages,
    ...turns.map((effort) => ({
      content: [{ text: "max", type: "text" }],
      output_config: configOf(effort),
      role: "system",
    })),
  ],
  output_config: configOf(top),
});

it.effect.prop(
  "both proxies send Opus no effort above xhigh, at the top or in a turn, and change nothing else",
  {
    top: Arbitrary.schema(MaybeEffort),
    turns: Arbitrary.schema(Schema.Array(MaybeEffort)),
  },
  ({ top, turns }) =>
    Effect.gen(function* capped() {
      for (const proxy of ["sealed", "full"] as const) {
        const { post, sent } = yield* modelProxy(proxy);
        const reply = yield* post(messages, JSON.stringify(bodyOf(top, turns)));

        expect(reply.status, reply.text).toBe(200);
        expect(yield* Ref.get(sent)).toEqual([
          JSON.stringify(bodyOf(cap(top), turns.map(cap))),
        ]);
      }
    }).pipe(Effect.scoped)
);

const fullWire = Effect.fnUntraced(function* fullWire(
  route: typeof messages | typeof responses,
  body: Schema.Json
) {
  const { post, sent } = yield* modelProxy("full");
  const reply = yield* post(route, JSON.stringify(body));
  expect(reply.status, reply.text).toBe(200);

  return yield* Ref.get(sent);
}, Effect.scoped);

const bodyWith = (effort: string) => ({
  fallbacks: [
    { model: "claude-opus-5" },
    {
      max_tokens: 16,
      model: "claude-opus-5-6",
      output_config: { effort, format: null },
    },
  ],
  messages: [
    { content: "x", role: "user" },
    { content: [], output_config: { effort }, role: "system" },
  ],
  model: "claude-opus-5-5",
  output_config: { effort, task_budget: null },
});

it.effect(
  "the full proxy caps a fallback's effort and the spellings the provider reads as max",
  () =>
    Effect.gen(function* carriers() {
      for (const effort of ["max", "MAX", " Max\n"]) {
        expect(yield* fullWire(messages, bodyWith(effort))).toEqual([
          JSON.stringify(bodyWith("xhigh")),
        ]);
      }

      for (const effort of ["high", "maximum", "maxi"]) {
        expect(yield* fullWire(messages, bodyWith(effort))).toEqual([
          JSON.stringify(bodyWith(effort)),
        ]);
      }
    })
);

it.effect("the full proxy leaves the effort of other models alone", () =>
  Effect.gen(function* others() {
    const body = {
      input: [],
      messages: [{ output_config: { effort: "max" }, role: "system" }],
      model: "gpt-6.1-sol",
      output_config: { effort: "max" },
      reasoning: { effort: "max" },
    };

    expect(yield* fullWire(responses, body)).toEqual([JSON.stringify(body)]);
  })
);
