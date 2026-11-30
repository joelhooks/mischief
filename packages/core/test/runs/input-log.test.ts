import { NodeCrypto } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, Option, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import { ReplyRefused } from "../../src/runs/reply-refused.js";
import { RunStore } from "../../src/runs/run-store.js";
import { Judge } from "../../src/steps/judge.js";
import { Mail } from "../../src/steps/mail.js";
import { Operator } from "../../src/steps/operator.js";
import { Thinker } from "../../src/steps/thinker.js";
import { InlineRunHost as RunHost } from "./inline-host.js";

const SEEDS = ["brief", "notes", "style"] as const;

const plan = {
  defaults: { agent: {} },
  envelope: {
    maxAgents: 10,
    maxDepth: 3,
    maxSteps: 200,
    maxThinking: "low",
    models: ["sol"],
    names: ["desk"],
    thresholds: { judge: 0.8 },
  },
  goal: "ask the desk until Joel is happy",
  id: "loop",
  machine: {
    id: "loop",
    initial: "ask",
    states: {
      ask: {
        meta: {
          step: {
            kind: "ask",
            message: "how is it?",
            to: "desk",
            writes: "reply",
          },
        },
        on: { replied: { target: "gate" } },
      },
      end: { type: "final" },
      gate: {
        meta: { step: { kind: "ask-joel", question: "again?" } },
        on: { again: { target: "ask" }, done: { target: "end" } },
      },
    },
  },
};

const services = Layer.mergeAll(
  NodeCrypto.layer,
  RunStore.memory,
  Layer.succeed(
    Thinker,
    Thinker.of({
      decide: () => Effect.die("unused"),
      elaborate: () => Effect.die("unused"),
      think: () => Effect.die("unused"),
    })
  ),
  Layer.succeed(Judge, Judge.of({ choose: () => Effect.die("unused") })),
  Layer.succeed(
    Mail,
    Mail.of({
      seal: ({ key, message, runId, visit }) =>
        Effect.succeed({
          envelope: message,
          messageId: `${runId}/${key}#${visit}`,
        }),
      send: () => Effect.void,
    })
  ),
  Layer.succeed(Operator, Operator.of({ notify: () => Effect.void }))
);

const sources = {
  chat: { at: "2026-11-29T15:00:00-08:00", kind: "chat", session: "session-7" },
  "desk-ruling": { id: "ruling-8", kind: "desk-ruling" },
  message: { id: "message-9", kind: "message" },
} as const;

const RoundSchema = Schema.Struct({
  body: Schema.String.check(Schema.isMaxLength(20)),
  from: Schema.Literals([
    "desk",
    "DESK/",
    "did:web:desk.pi.ratking-fleet.invalid",
  ]),
  source: Schema.Literals(["chat", "desk-ruling", "message"]),
  stray: Schema.Boolean,
});

it.effect.prop(
  "every reply and answer the run consumes is logged once, in order, beside the seeded doc names",
  {
    rounds: Arbitrary.schema(
      Schema.Array(RoundSchema).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(4)
      )
    ),
    seeds: Arbitrary.schema(Schema.Array(Schema.Literals(SEEDS))),
  },
  ({ rounds, seeds }) =>
    Effect.gen(function* property() {
      const host = yield* RunHost.make;
      const store = yield* RunStore;
      const docs = Object.fromEntries(seeds.map((name) => [name, name]));

      let report = yield* host.submit("run", plan, docs);

      for (const [index, { body, from, source, stray }] of rounds.entries()) {
        const [open] = report.awaiting ?? [];
        const replyTo = open?.messageId ?? "";

        expect(report.status).toBe("waiting-for-reply");
        expect(
          yield* Effect.flip(
            host.deliver({
              body,
              from: "did:web:other.pi.ratking-fleet.invalid",
              replyTo,
            })
          )
        ).toBeInstanceOf(ReplyRefused);

        report = yield* host.deliver({ body, from, replyTo });

        if (stray) {
          yield* Effect.exit(host.answer("run", "maybe"));
        }

        report = yield* host.answer(
          "run",
          index === rounds.length - 1 ? "done" : "again",
          sources[source]
        );
      }

      expect(report.status).toBe("done");

      const journal = yield* store.readJournal("run");

      const logged = [...journal].filter(
        ([key]) => key.startsWith("reply:") || key.startsWith("answer:")
      );

      expect(
        [...journal].filter(([key]) => key.startsWith("answer-provenance:"))
      ).toEqual(
        rounds.map(({ source }, index) => [
          `answer-provenance:gate#${index + 1}@v1`,
          { provenance: sources[source] },
        ])
      );

      expect(Object.fromEntries(logged)).toEqual(
        Object.fromEntries(
          rounds.flatMap(({ body }, index) => [
            [`reply:run/ask#${index + 1}`, body],
            [
              `answer:gate#${index + 1}`,
              index === rounds.length - 1 ? "done" : "again",
            ],
          ])
        )
      );
      expect(logged).toHaveLength(rounds.length * 2);

      const state = Option.getOrThrow(yield* store.readRun("run"));

      expect(state.seeded).toEqual([...new Set(seeds)].toSorted());
    }).pipe(Effect.provide(services)),
  { arbitrary: { runs: 60 } }
);

it.effect(
  "a missing source warns once without blocking a valid operator answer",
  () => {
    const logs: ReturnType<typeof Logger.formatStructured.log>[] = [];

    const logger = Logger.layer([
      Logger.formatStructured.pipe(Logger.map((entry) => logs.push(entry))),
    ]);

    return Effect.gen(function* missingProvenance() {
      const host = yield* RunHost.make;
      const submitted = yield* host.submit("run", plan);
      yield* host.deliver({
        body: "ready",
        from: "desk",
        replyTo: submitted.awaiting?.[0]?.messageId ?? "",
      });

      yield* Effect.flip(host.answer("run", "not an option"));
      expect((yield* host.answer("run", "done")).status).toBe("done");

      const warnings = logs.filter(({ level }) => level === "WARN");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        annotations: { provenance: "missing", runId: "run" },
        message: "answerRun accepted without provenance",
      });

      const store = yield* RunStore;
      const journal = yield* store.readJournal("run");
      expect(journal.get("answer-provenance:gate#1@v1")).toEqual({
        provenance: "missing",
      });
      expect(journal.get("answer:gate#1")).toBe("done");
    }).pipe(Effect.provide(Layer.merge(services, logger)));
  }
);
