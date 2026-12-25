import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import * as Digest from "effect/crypto/Digest";

import { interpolate, storedDoc } from "../../src/plans/doc-refs.js";
import { EnabledStepKinds } from "../../src/plans/step-kinds.js";
import { RunStore } from "../../src/runs/run-store.js";
import type { Docs } from "../../src/runs/schema.js";
import { CallRegistry, callable } from "../../src/steps/call-registry.js";
import { Judge } from "../../src/steps/judge.js";
import { Mail } from "../../src/steps/mail.js";
import { Operator } from "../../src/steps/operator.js";
import { Thinker } from "../../src/steps/thinker.js";
import { InlineRunHost as RunHost } from "./inline-host.js";

const INHERITED = "constructor";

const ORDINARY = "constructos";

const DESK = "desk/x";

const RUN = "named";

const readers = {
  "a call's reads": (name: string) => ({
    on: ["done"],
    step: { capability: "echo", kind: "call", reads: [name], writes: "got" },
  }),
  "a judge's question": (name: string) => ({
    on: ["passed", "failed"],
    step: { kind: "judge", question: `Is {{docs.${name}}} fine?` },
  }),
  "a judge's reads": (name: string) => ({
    on: ["passed", "failed"],
    step: { kind: "judge", question: "Is it fine?", reads: [name] },
  }),
  "a switch": (name: string) => ({
    on: ["made", "other"],
    step: {
      cases: { text: "made" },
      default: "other",
      kind: "switch",
      reads: name,
    },
  }),
  "a think's ephemeral reads": (name: string) => ({
    on: ["done"],
    step: {
      ephemeral: { capability: "echo", reads: [name] },
      kind: "think",
      post: { capability: "echo" },
      prompt: "use it",
      writes: "got",
    },
  }),
  "a think's prompt": (name: string) => ({
    on: ["done"],
    step: { kind: "think", prompt: `use {{docs.${name}}}`, writes: "got" },
  }),
  mail: (name: string) => ({
    on: ["replied"],
    step: { kind: "ask", message: `see {{docs.${name}}}`, to: DESK },
  }),
} as const;

type Reader = keyof typeof readers;

const readerNames = Object.keys(readers).filter((name): name is Reader =>
  Object.hasOwn(readers, name)
);

const planOf = (reader: Reader, name: string, order: "read" | "write") => {
  const { on, step } = readers[reader](name);
  const reads = order === "read" ? "write" : "end";
  const writes = order === "read" ? "end" : "read";

  return {
    defaults: { agent: {} },
    envelope: {
      maxAgents: 10,
      maxDepth: 3,
      maxSteps: 30,
      maxThinking: "low",
      models: ["sol"],
      names: [DESK],
      thresholds: { judge: 0.8 },
    },
    goal: "read a doc by name",
    id: "names",
    machine: {
      id: "names",
      initial: order,
      states: {
        end: { type: "final" },
        read: {
          meta: { step },
          on: Object.fromEntries(on.map((event) => [event, { target: reads }])),
        },
        write: {
          meta: { step: { kind: "think", prompt: "text", writes: name } },
          on: { done: { target: writes } },
        },
      },
    },
  };
};

const outcomeOf = (
  reader: Reader,
  name: string,
  order: "read" | "write",
  seed: Docs
) =>
  Effect.gen(function* runUnderName() {
    const seen: Schema.Json[] = [];
    const hashed: string[] = [];
    const crypto = yield* Digest.Digest;

    const recording = Digest.Digest.of({
      ...crypto,
      digest: (algorithm, data) => {
        hashed.push(new TextDecoder().decode(data));

        return crypto.digest(algorithm, data);
      },
    });

    const echo = callable({
      input: Schema.Json,
      output: Schema.Json,
      run: (input) =>
        Effect.sync(() => {
          seen.push({ input });

          return "echoed";
        }),
    });

    const host = yield* RunHost.make.pipe(
      Effect.provideService(Digest.Digest, recording),
      Effect.provideService(CallRegistry, new Map([["echo", echo]])),
      Effect.provideService(EnabledStepKinds, new Set(["call"] as const)),
      Effect.provideService(
        Judge,
        Judge.of({
          choose: ({ docs, question }) =>
            Effect.sync(() => {
              seen.push({ docs: Object.entries(docs), question });

              return {
                probabilities: { failed: 0.05, passed: 0.95 },
                usage: { tokens: 1 },
                why: ["fine"],
              };
            }),
        })
      ),
      Effect.provideService(
        Thinker,
        Thinker.of({
          decide: () => Effect.die("unused"),
          elaborate: () => Effect.die("unused"),
          think: ({ prompt }) =>
            Effect.sync(() => {
              seen.push({ prompt });

              return { output: prompt, tokens: 1 };
            }),
        })
      ),
      Effect.provideService(
        Mail,
        Mail.of({
          seal: ({ key, message, runId, visit }) =>
            Effect.sync(() => {
              seen.push({ message });

              return {
                envelope: message,
                messageId: `${runId}/${key}#${visit}`,
              };
            }),
          send: () => Effect.void,
        })
      ),
      Effect.provideService(
        Operator,
        Operator.of({ notify: () => Effect.void })
      )
    );

    const report = yield* host.submit(RUN, planOf(reader, name, order), seed);
    const store = yield* RunStore;

    return {
      docs: yield* store.readDocs(RUN),
      failures: report.failures ?? [],
      fingerprinted: hashed.filter((text) => text.startsWith('{"docs":{')),
      journal: Object.fromEntries(yield* store.readJournal(RUN)),
      seen,
      status: report.status,
    };
  }).pipe(
    Effect.provide(Layer.merge(Layer.fresh(RunStore.memory), NodeCrypto.layer))
  );

type Outcome = Effect.Success<ReturnType<typeof outcomeOf>>;

const renamed = (outcome: Outcome) =>
  JSON.stringify(outcome).replaceAll(INHERITED, ORDINARY);

describe.each(readerNames)("%s", (reader) => {
  it.effect.each([
    ["read before it is written", "read", false],
    ["read after it is written", "write", false],
    ["seeded at submit", "read", true],
  ] as const)(
    "treats a doc named constructor like any other when %s",
    ([, order, seeded]) =>
      Effect.gen(function* sameAsOrdinary() {
        const under = (name: string) =>
          outcomeOf(reader, name, order, seeded ? { [name]: "text" } : {});

        const inherited = yield* under(INHERITED);
        const ordinary = yield* under(ORDINARY);

        expect(JSON.parse(renamed(inherited))).toEqual(
          JSON.parse(renamed(ordinary))
        );

        const present = seeded || order === "write";

        expect(inherited.fingerprinted.join("\n")).toContain(
          `"docs":{"${INHERITED}":${present ? '"text"' : "null"}}`
        );
      })
  );
});

it("reports {{docs.constructor}} as missing until there is such a doc", () => {
  const text = "see {{docs.constructor}}";

  expect(interpolate(text, {})).toEqual({ missing: [INHERITED], text });
  expect(interpolate(text, { [INHERITED]: "it" })).toEqual({
    missing: [],
    text: "see it",
  });
  expect(storedDoc({}, INHERITED)).toBeUndefined();
});
