import { NodeCrypto } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import * as Digest from "effect/crypto/Digest";

import {
  reviseRunContract,
  submitPlanContract,
} from "../../src/runs/contracts.js";
import { canonical, fingerprintOf } from "../../src/runs/fingerprint.js";
import { RunStore } from "../../src/runs/run-store.js";
import { Judge } from "../../src/steps/judge.js";
import { Mail } from "../../src/steps/mail.js";
import { Operator } from "../../src/steps/operator.js";
import { Thinker } from "../../src/steps/thinker.js";
import { InlineRunHost as RunHost } from "./inline-host.js";

const PromptsSchema = Schema.Array(Schema.Literals(["a", "b", "c"])).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(5)
);

const planOf = (prompts: readonly string[]) => ({
  defaults: { agent: {} },
  envelope: {
    maxAgents: 10,
    maxDepth: 3,
    maxSteps: 100,
    maxThinking: "low",
    models: ["sol"],
    names: [],
    thresholds: { judge: 0.8 },
  },
  goal: "a line of thoughts",
  id: "line",
  machine: {
    id: "line",
    initial: "s0",
    states: {
      end: { type: "final" },
      ...Object.fromEntries(
        prompts.map((prompt, index) => [
          `s${index}`,
          {
            meta: { step: { kind: "think", prompt } },
            on: {
              done: {
                target: index === prompts.length - 1 ? "end" : `s${index + 1}`,
              },
            },
          },
        ])
      ),
    },
  },
});

const services = Layer.mergeAll(
  Layer.succeed(
    Thinker,
    Thinker.of({
      decide: () => Effect.die("unused"),
      elaborate: () => Effect.die("unused"),
      think: () => Effect.succeed({ output: "thought", tokens: 1 }),
    })
  ),
  Layer.succeed(Judge, Judge.of({ choose: () => Effect.die("unused") })),
  Layer.succeed(
    Mail,
    Mail.of({
      seal: () => Effect.die("unused"),
      send: () => Effect.die("unused"),
    })
  ),
  Layer.succeed(Operator, Operator.of({ notify: () => Effect.void }))
);

const writes: string[] = [];

const recorded = Layer.effect(
  RunStore,
  Effect.gen(function* recording() {
    const store = yield* RunStore;

    return RunStore.of({
      ...store,
      writeFingerprint: (runId, key, fingerprint) =>
        Effect.sync(() => writes.push(`fingerprint ${runId} ${key}`)).pipe(
          Effect.andThen(store.writeFingerprint(runId, key, fingerprint))
        ),
      writeJournal: (runId, key, entry) =>
        Effect.sync(() => writes.push(`journal ${runId} ${key}`)).pipe(
          Effect.andThen(store.writeJournal(runId, key, entry))
        ),
    });
  })
).pipe(Layer.provide(RunStore.memory));

it.effect.prop(
  "each step's fingerprint is written before its result, and changes exactly when the step does",
  {
    edit: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 0 }))
    ),
    prompts: Arbitrary.schema(PromptsSchema),
  },
  ({ edit, prompts }) =>
    Effect.gen(function* property() {
      const at = edit % prompts.length;

      const edited = prompts.map((prompt, index) =>
        index === at ? `${prompt} again` : prompt
      );

      writes.length = 0;
      const host = yield* RunHost.make.pipe(Effect.provide(NodeCrypto.layer));
      const store = yield* RunStore;

      expect((yield* host.submit("one", planOf(prompts))).status).toBe("done");
      expect((yield* host.submit("two", planOf(edited))).status).toBe("done");

      const one = yield* store.readFingerprints("one");
      const two = yield* store.readFingerprints("two");
      const journal = yield* store.readJournal("one");

      expect([...one.keys()].toSorted()).toEqual(
        [...journal.keys()].filter((key) => key.startsWith("logic:")).toSorted()
      );
      expect([...two.keys()].toSorted()).toEqual([...one.keys()].toSorted());
      expect(one.size).toBe(prompts.length);

      for (const key of one.keys()) {
        expect(writes.indexOf(`fingerprint one ${key}`)).toBeLessThan(
          writes.indexOf(`journal one ${key}`)
        );
        expect(one.get(key)).toMatch(/^[0-9a-f]{64}$/u);
        expect({ key, same: one.get(key) === two.get(key) }).toEqual({
          key,
          same: !key.includes(`.s${at}#`),
        });
      }
    }).pipe(Effect.provide(Layer.merge(services, recorded))),
  { arbitrary: { runs: 60 } }
);

const byKey = (
  [left]: readonly [string, unknown],
  [right]: readonly [string, unknown]
) => (left < right ? -1 : 1);

const Leaf = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
]);

const ValueSchema = Schema.Record(
  Schema.Literals(["a", "b", "c", "d"]),
  Schema.Union([Leaf, Schema.Array(Leaf)])
);

it.effect.prop(
  "a fingerprint ignores key order at any depth, and tells different values apart",
  {
    left: Arbitrary.schema(ValueSchema),
    right: Arbitrary.schema(ValueSchema),
  },
  ({ left, right }) =>
    Effect.gen(function* property() {
      const reordered = Object.fromEntries(Object.entries(left).toReversed());
      const crypto = yield* Digest.Digest;
      const print = yield* fingerprintOf(crypto, left);

      expect(yield* fingerprintOf(crypto, reordered)).toBe(print);
      expect(yield* fingerprintOf(crypto, { nested: reordered })).toBe(
        yield* fingerprintOf(crypto, { nested: left })
      );
      expect(yield* fingerprintOf(crypto, [reordered, left])).toBe(
        yield* fingerprintOf(crypto, [left, left])
      );
      expect((yield* fingerprintOf(crypto, right)) === print).toBe(
        JSON.stringify(Object.entries(right).toSorted(byKey)) ===
          JSON.stringify(Object.entries(left).toSorted(byKey))
      );
    }).pipe(Effect.provide(NodeCrypto.layer)),
  { arbitrary: { runs: 200 } }
);

const canonicalBySchema = (value: Schema.Json): string => {
  if (Schema.is(Schema.Array(Schema.Json))(value)) {
    return `[${value.map((item) => canonicalBySchema(item)).join(",")}]`;
  }

  if (Schema.is(Schema.Record(Schema.String, Schema.Json))(value)) {
    const fields = Object.entries(value)
      .toSorted(([left], [right]) => (left < right ? -1 : 1))
      .map(
        ([name, field]) => `${JSON.stringify(name)}:${canonicalBySchema(field)}`
      );

    return `{${fields.join(",")}}`;
  }

  return JSON.stringify(value);
};

const OddName = Schema.Union([
  Schema.Literals([
    "",
    "10",
    "9",
    "B",
    "a",
    "b",
    "__proto__",
    "constructor",
    "toJSON",
    "\uD800",
    "\uDFFF",
    "\u00E9",
    "e\u0301",
    "\u2028",
    '"',
    "\\",
  ]),
  Schema.String,
]);

const OddLeaf = Schema.Union([
  Leaf,
  Schema.Literals([-0, 5e-324, 1e21, Number.MAX_VALUE, 9_007_199_254_740_992]),
  OddName,
]);

const OddFields = Schema.Array(Schema.Tuple([OddName, OddLeaf])).check(
  Schema.isMaxLength(4)
);

const OddLayers = Schema.Array(
  Schema.Struct({
    beside: OddFields,
    list: Schema.Boolean,
    name: OddName,
  })
).check(Schema.isMaxLength(40));

it.prop(
  "the text of any JSON value is what the schema-checked version wrote",
  { layers: Arbitrary.schema(OddLayers), leaf: Arbitrary.schema(OddLeaf) },
  ({ layers, leaf }) => {
    let value: Schema.Json = leaf;

    for (const { beside, list, name } of layers) {
      const fields = Object.fromEntries(beside);

      value = list
        ? [fields, value, {}, []]
        : Object.fromEntries([...beside, [name, value]]);
    }

    expect(canonical(value)).toBe(canonicalBySchema(value));
  },
  { arbitrary: { runs: 1000 } }
);

it.effect.each<[text: string, print: string]>([
  [
    '{"docs":{"brief":"Read this"},"plan":{"id":"q","version":1,"goal":"Wait"}}',
    "1eef50c18190196d0b3b4c1ba4c81711a85ad5ab7285d2bb62f938eb6c13a70b",
  ],
  [
    String.raw`{"10":1,"9":2,"a":{"__proto__":{"z":[],"":{}},"B":-0,"b":1e21},"\ud800":"\udfff","\u00e9":"\u00e9","\n":5e-324}`,
    "7ca89ab15d39c296dcf35ed80748cc25bbafc8c7c7a2c1ff4bd379a5137d8a4b",
  ],
  [
    String.raw`[[],{},[null,true,false,0.1,1.7976931348623157e308],"\u2028\"\\"]`,
    "d1e45503ed3628f5d762ddefa22bb283669f6d1acac61d948104a89286e230f3",
  ],
])("the fingerprint of %s never changes", ([text, print]) =>
  Effect.gen(function* fixed() {
    const value = yield* Schema.decodeEffect(
      Schema.fromJsonString(Schema.Json)
    )(text);

    expect(yield* fingerprintOf(yield* Digest.Digest, value)).toBe(print);
  }).pipe(Effect.provide(NodeCrypto.layer))
);

it.each([
  ["an undefined field", { a: undefined }],
  ["an undefined item", [undefined]],
  ["NaN", { a: Number.NaN }],
  ["an infinite number", Number.POSITIVE_INFINITY],
  ["a bigint", { a: 1n }],
  ["a class instance", /a/u],
  ["a map", new Map()],
])("no submission or revision can carry %s", (_name, value) => {
  const submits = Schema.is(submitPlanContract.input);

  expect(submits({ plan: {}, runId: "run" })).toBe(true);
  expect(submits({ plan: value, runId: "run" })).toBe(false);
  expect(submits({ docs: { a: value }, plan: {}, runId: "run" })).toBe(false);
  expect(
    Schema.is(reviseRunContract.input)({ plan: value, runId: "run" })
  ).toBe(false);
});
