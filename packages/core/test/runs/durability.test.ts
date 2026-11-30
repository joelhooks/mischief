import { NodeCrypto } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Predicate,
  Random,
  Schema,
} from "effect";
import * as Arbitrary from "effect/Arbitrary";

import { decodePlan } from "../../src/plans/schema.js";
import { AnswerAuditSchema } from "../../src/runs/answer-provenance.js";
import {
  bufferedRunStore,
  memoryRunBackend,
  RunStore,
} from "../../src/runs/run-store.js";
import type { RunBackend, RunReads } from "../../src/runs/run-store.js";
import { DirectiveSchema, RunStateSchema } from "../../src/runs/schema.js";
import type { PendingDirective, RunReport } from "../../src/runs/schema.js";
import { Judge } from "../../src/steps/judge.js";
import { Mail } from "../../src/steps/mail.js";
import { Operator } from "../../src/steps/operator.js";
import type { ThinkReceipt } from "../../src/steps/receipt.js";
import { shadowJudge } from "../../src/steps/shadow-judge.js";
import { StepFailed } from "../../src/steps/step-failed.js";
import { Thinker } from "../../src/steps/thinker.js";
import { InlineRunHost as RunHost } from "./inline-host.js";
import {
  launchNoteAmendment,
  launchNotePlan,
  launchNoteSeed,
} from "./launch-note.js";
import { docsSeen, simulate, toJson } from "./plan-model.js";
import type { Fixture, Fixtures, ModelCall } from "./plan-model.js";

const RUN = "prop-run";

const JEV_TOKENS = 7;

const THINK_TOKENS = 11;

const THOUGHT = "thought:";

const RAN = "ran:";

const receiptFor = (tokens: number): ThinkReceipt => ({
  effective: { model: "faux", thinking: "low" },
  latencyMs: 1,
  matched: true,
  requested: { from: "plan", model: "faux", thinking: "low" },
  tokens: {
    cacheRead: 0,
    cacheWrite: 0,
    input: tokens,
    output: 0,
    total: tokens,
  },
});

const rungTokens = (rung: string, shadow: boolean) => {
  if (rung === "jev") {
    return shadow ? 0 : JEV_TOKENS;
  }

  return rung === "think" ? THINK_TOKENS : 0;
};

const JudgedEntrySchema = Schema.Struct({
  ladder: Schema.NonEmptyArray(
    Schema.Struct({
      rung: Schema.String,
      usage: Schema.optionalKey(Schema.Struct({ tokens: Schema.Finite })),
    })
  ),
  tokens: Schema.Finite,
});

const decodeJudged = Schema.decodeUnknownOption(JudgedEntrySchema);

const WIDTH = 2;

const BRANCH_STEPS = [
  "research.product.gather",
  "research.product.summarize",
  "research.audience.gather",
] as const;

const Judgement = Schema.Struct({
  fallback: Schema.optionalKey(
    Schema.Struct({
      confidence: Schema.Literals([0.3, 0.9]),
      pickFirst: Schema.Boolean,
    })
  ),
  lean: Schema.Literals([0.05, 0.5, 0.95]),
});

const InterruptionSchema = Schema.Struct({
  at: Schema.Int.check(Schema.isBetween({ maximum: 16, minimum: 1 })),
  kind: Schema.Literals([
    "cancel",
    "crash",
    "crashAfterAnswer",
    "crashAfterAnswerPending",
    "crashAfterProvenance",
    "crashAfterProvenancePending",
    "crashAfterStep",
    "crashBeforeCommit",
    "crashInStep",
    "pause",
  ]),
});

type Interruption = typeof InterruptionSchema.Type;

const judgements = Arbitrary.array(Arbitrary.schema(Judgement), {
  maxLength: 12,
  minLength: 12,
});

const WorldArbitrary = Arbitrary.all({
  assess: judgements,
  extensions: Arbitrary.array(
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 1 }))
    ),
    { maxLength: 3 }
  ),
  failures: Arbitrary.array(
    Arbitrary.array(Arbitrary.schema(Schema.Literals([0, 1, 2, 3])), {
      maxLength: 12,
      minLength: 12,
    }),
    { maxLength: 3, minLength: 3 }
  ),
  fallback: Arbitrary.schema(Schema.Literals(["none", "enough", "thin"])),
  interruptions: Arbitrary.array(Arbitrary.schema(InterruptionSchema), {
    maxLength: 4,
  }),
  join: Arbitrary.schema(Schema.Literals(["allSettled", "failFast"])),
  maxSteps: Arbitrary.schema(
    Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 2 }))
  ),
  publishAnswers: Arbitrary.array(
    Arbitrary.schema(Schema.Literals(["approve", "hold"])),
    { maxLength: 3 }
  ),
  shadow: Arbitrary.schema(Schema.Boolean),
  shipAnswers: Arbitrary.array(
    Arbitrary.schema(Schema.Literals(["ship", "revise"])),
    { maxLength: 6 }
  ),
  shipCheck: judgements,
  startAtEnd: Arbitrary.schema(Schema.Boolean),
  thinkThreshold: Arbitrary.schema(Schema.Literals(["none", 0.5, 0.95])),
});

type World =
  typeof WorldArbitrary extends Arbitrary.Arbitrary<infer A> ? A : never;

const fixturesFor = (world: World): Fixtures => {
  const fixtures: Record<string, Fixture> = {};

  const judge = (
    key: string,
    [first, second]: readonly [string, string],
    list: World["assess"]
  ) => {
    for (let visit = 1; world.shadow && visit <= 30; visit += 1) {
      fixtures[`${RUN}/${key}#${visit}`] = {
        reply: JSON.stringify({
          probabilities: { [first]: 0.5, [second]: 0.5 },
        }),
      };
    }

    for (const [index, { fallback, lean }] of list.entries()) {
      const probs = { [first]: lean, [second]: 1 - lean };

      fixtures[`${key}#${index + 1}`] = { probs };

      if (world.shadow) {
        fixtures[`${RUN}/${key}#${index + 1}`] = {
          reply: JSON.stringify({ probabilities: probs }),
        };
      }

      if (fallback !== undefined) {
        fixtures[`${key}#${index + 1}:think`] = {
          choice: fallback.pickFirst ? first : second,
          confidence: fallback.confidence,
        };
      }
    }
  };

  judge("assess", ["enough", "thin"], world.assess);
  judge("ship_check", ["ship", "revise"], world.shipCheck);

  for (const [index, answer] of world.shipAnswers.entries()) {
    fixtures[`ship_check#${index + 1}:joel`] = { answer };
  }

  for (const [index, answer] of world.publishAnswers.entries()) {
    fixtures[`publish#${index + 1}:joel`] = { answer };
  }

  for (const [index, key] of BRANCH_STEPS.entries()) {
    for (const [visit, roll] of (world.failures[index] ?? []).entries()) {
      fixtures[`${key}#${visit + 1}`] =
        roll === 0 ? { fail: true } : { output: `${key} v${visit + 1}` };
    }
  }

  for (let visit = 1; visit <= 30; visit += 1) {
    fixtures[`draft.write#${visit}`] = { output: `draft v${visit}` };
    fixtures[`draft.review#${visit}`] = { reply: `review ${visit}` };
    fixtures[`draft#${visit}`] = { amendment: launchNoteAmendment };
  }

  return fixtures;
};

const planFor = (world: World) => {
  const { assess, research } = launchNotePlan.machine.states;

  return {
    ...launchNotePlan,
    envelope: {
      ...launchNotePlan.envelope,
      maxSteps: world.maxSteps,
      thresholds:
        world.thinkThreshold === "none"
          ? launchNotePlan.envelope.thresholds
          : {
              ...launchNotePlan.envelope.thresholds,
              think: world.thinkThreshold,
            },
    },
    machine: {
      ...launchNotePlan.machine,
      initial: world.startAtEnd ? "shipped" : launchNotePlan.machine.initial,
      states: {
        ...launchNotePlan.machine.states,
        assess:
          world.fallback === "none"
            ? assess
            : {
                ...assess,
                meta: {
                  step: { ...assess.meta.step, fallback: world.fallback },
                },
              },
        research: {
          ...research,
          meta: { step: { ...research.meta.step, join: world.join } },
        },
      },
    },
  };
};

const withLimit = (plan: ReturnType<typeof planFor>, maxSteps: number) => ({
  ...plan,
  envelope: { ...plan.envelope, maxSteps },
});

const limitsFor = (world: World) => {
  const limits: number[] = [];
  let limit = world.maxSteps;

  for (const extra of world.extensions) {
    limit += extra;
    limits.push(limit);
  }

  return limits;
};

const outcome = <A>(key: string, found: Fixture, value: A) =>
  found.fail === true
    ? Effect.fail(new StepFailed({ key, reason: "fixture failure" }))
    : Effect.succeed(value);

interface Deliveries {
  readonly admitted: Map<string, string>;
  readonly atCrash: Set<string>;
  conflicts: number;
  readonly delivered: string[];
  readonly outside: string[];
}

const storedPending = (committed: RunReads) =>
  committed.readRun(RUN).pipe(
    Effect.map((state) =>
      Option.match(state, {
        onNone: () => [],
        onSome: (found) =>
          Option.match(Schema.decodeUnknownOption(RunStateSchema)(found), {
            onNone: () => [],
            onSome: ({ checkpoint }) => checkpoint?.pending ?? [],
          }),
      })
    )
  );

const deliveredFrom = (
  base: RunReads,
  deliveries: Deliveries,
  matches: (pending: PendingDirective) => boolean,
  label: string
) =>
  storedPending(base).pipe(
    Effect.flatMap((pending) =>
      Effect.sync(() => {
        const found = pending.find(matches);

        if (found === undefined) {
          deliveries.outside.push(label);
        } else {
          deliveries.delivered.push(found.key);
        }
      })
    )
  );

type Choose = (typeof Judge)["Service"]["choose"];

const NOTICE = "notice:";

const fakes = (
  fixtures: Fixtures,
  calls: ModelCall[],
  announced: string[],
  base: RunReads,
  deliveries: Deliveries,
  parks: string[] | null
) => {
  const fixture = (key: string, visit: number, suffix = "") =>
    fixtures[`${key}#${visit}${suffix}`] ?? {};

  const judged = ({ docs, key, visit }: Parameters<Choose>[0]) =>
    Effect.sync(() => {
      calls.push({ docs: docsSeen(docs), key, kind: "jev", visit });
    });

  const jevChoose = (call: Parameters<Choose>[0]) =>
    judged(call).pipe(
      Effect.as({
        probabilities:
          fixture(call.key, call.visit).probs ??
          Object.fromEntries(
            call.options.map((option) => [option, 1 / call.options.length])
          ),
        usage: { tokens: JEV_TOKENS },
      })
    );

  const shadowChoose = (call: Parameters<Choose>[0], parked: string[]) =>
    Judge.use((shadow) => shadow.choose(call)).pipe(
      Effect.provide(shadowJudge),
      Effect.tap(() => judged(call)),
      Effect.tapError((failure) =>
        Effect.sync(() => {
          if (Predicate.isTagged(failure, "VerdictDeferred")) {
            parked.push(`${call.key}#${call.visit}`);
          }
        })
      )
    );

  const ran = (key: string, visit: number) =>
    Effect.sync(() => {
      announced.push(`${RAN}${key}#${visit}`);
    });

  const record = (key: string, kind: string, visit: number) =>
    Effect.sync(() => {
      calls.push({ key, kind, visit });
    });

  return {
    judge: Judge.of({
      choose: (call) =>
        parks === null ? jevChoose(call) : shadowChoose(call, parks),
    }),
    mail: Mail.of({
      seal: ({ key, visit }) =>
        Random.next.pipe(
          Effect.map((nonce) => ({
            envelope: `${key}#${visit} ${nonce}`,
            messageId: `${key}#${visit}`,
          }))
        ),
      send: ({ key, visit }, { envelope, messageId }) =>
        Effect.sync(() => {
          const known = deliveries.admitted.get(messageId);

          if (known !== undefined && known !== envelope) {
            deliveries.conflicts += 1;
          }

          deliveries.admitted.set(messageId, envelope);
        }).pipe(
          Effect.andThen(
            deliveredFrom(
              base,
              deliveries,
              ({ directive }) =>
                DirectiveSchema.guards.Ask(directive) &&
                directive.messageId === messageId,
              `ask ${messageId}`
            ).pipe(
              Effect.andThen(record(key, "ask", visit)),
              Effect.andThen(() =>
                outcome(key, fixture(key, visit), null).pipe(Effect.asVoid)
              )
            )
          )
        ),
    }),
    operator: Operator.of({
      notify: (_runId, { key }, notice) =>
        deliveredFrom(
          base,
          deliveries,
          ({ directive }) =>
            DirectiveSchema.guards.Emit(directive) &&
            directive.question.key === key,
          `notice ${key}`
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              announced.push(key, `${NOTICE}${notice}`);
            })
          )
        ),
      thought: (_runId, key) =>
        Effect.sync(() => {
          announced.push(`${THOUGHT}${key}`);
        }),
    }),
    thinker: Thinker.of({
      decide: ({ key, visit }) =>
        record(key, "think-fallback", visit).pipe(
          Effect.as({
            decision: Option.flatMap(
              Option.fromUndefinedOr(fixtures[`${key}#${visit}:think`]),
              ({ choice, confidence }) =>
                choice === undefined
                  ? Option.none()
                  : Option.some({ choice, confidence: confidence ?? 0 })
            ),
            usage: { receipt: receiptFor(THINK_TOKENS), tokens: THINK_TOKENS },
          }),
          Effect.tap(() => ran(key, visit))
        ),
      elaborate: ({ key, visit }) =>
        record(key, "elaborate", visit).pipe(
          Effect.as({
            amendment: toJson(fixture(key, visit).amendment ?? null),
            tokens: 0,
          })
        ),
      think: ({ key, prompt, visit }) =>
        record(key, "think", visit).pipe(
          Effect.andThen(() => {
            const found = fixture(key, visit);

            return outcome(key, found, {
              output: found.output ?? `(${prompt})`,
              receipt: receiptFor(THINK_TOKENS),
              tokens: 0,
            });
          }),
          Effect.tap(() => ran(key, visit))
        ),
    }),
  };
};

const expectAnnounced = (
  announced: readonly string[],
  question: { readonly answered: number; readonly key: string },
  crashes: number
) => {
  const times = announced.filter((key) => key === question.key).length;

  expect(times).toBeGreaterThanOrEqual(question.answered + 1);
  expect(times).toBeLessThanOrEqual(question.answered + 1 + crashes);
};

const incarnation = (
  backend: RunBackend,
  fixtures: Fixtures,
  calls: ModelCall[],
  announced: string[],
  deliveries: Deliveries,
  script: {
    readonly limits: readonly number[];
    readonly parks: string[] | null;
    readonly plan: Schema.Json;
  },
  first: boolean,
  interruption?: Interruption
) =>
  Effect.gen(function* oneProcess() {
    const { limits, plan } = script;
    const victim = yield* Deferred.make<Fiber.Fiber<RunReport, unknown>>();

    const answerTally = new Map<string, number>();

    const counters = {
      dead: false,
      lastTransition: Option.match(yield* backend.readRun(RUN), {
        onNone: () => -1,
        onSome: ({ transitions }) => transitions,
      }),
      pausedWhileRunning: false,
      saves: 0,
      steps: 0,
    };

    const stop = (dead: boolean) =>
      Effect.gen(function* stopProcess() {
        counters.dead = dead;
        const fiber = yield* Deferred.await(victim);
        yield* Effect.forkDetach(Fiber.interrupt(fiber));

        return yield* Effect.never;
      });

    const base = bufferedRunStore(backend);

    const die = storedPending(backend).pipe(
      Effect.tap((pending) =>
        Effect.sync(() => {
          for (const { key } of pending) {
            deliveries.atCrash.add(key);
          }
        })
      ),
      Effect.andThen(stop(true))
    );

    const store = RunStore.of({
      ...base,
      commit: (runId) => (counters.dead ? Effect.never : base.commit(runId)),
      writeDoc: (runId, name, value) =>
        counters.dead ? Effect.never : base.writeDoc(runId, name, value),
      writeJournal: (runId, key, entry) =>
        Effect.suspend(() => {
          if (counters.dead) {
            return Effect.never;
          }

          if (key.startsWith("logic:")) {
            counters.steps += 1;
          }

          const here =
            key.startsWith("logic:") && counters.steps === interruption?.at;

          if (here && interruption.kind === "crashInStep") {
            return die;
          }

          const written = base.writeJournal(runId, key, entry);

          const answerPrefix = ANSWER_PREFIXES.find((prefix) =>
            key.startsWith(prefix)
          );

          if (answerPrefix !== undefined) {
            answerTally.set(
              answerPrefix,
              (answerTally.get(answerPrefix) ?? 0) + 1
            );
          }

          if (
            interruption !== undefined &&
            answerPrefix !== undefined &&
            Object.entries(ANSWER_CRASHES).some(
              ([kind, prefix]) =>
                kind === interruption.kind && prefix === answerPrefix
            ) &&
            answerTally.get(answerPrefix) === interruption.at
          ) {
            return written.pipe(
              Effect.andThen(base.commit(runId)),
              Effect.andThen(die)
            );
          }

          return here && interruption.kind === "crashAfterStep"
            ? written.pipe(Effect.andThen(die))
            : written;
        }),
      writePlan: (runId, next) =>
        counters.dead ? Effect.never : base.writePlan(runId, next),
      writeRun: (runId, state) =>
        Effect.suspend(() => {
          if (counters.dead) {
            return Effect.never;
          }

          counters.saves += 1;
          const transitioned = counters.lastTransition !== state.transitions;
          counters.lastTransition = state.transitions;
          const written = base.writeRun(runId, state);

          if (counters.saves !== interruption?.at) {
            return written;
          }

          if (interruption.kind === "crashBeforeCommit") {
            return written.pipe(Effect.andThen(die));
          }

          const durable = written.pipe(Effect.andThen(base.commit(runId)));

          if (interruption.kind === "crash") {
            return durable.pipe(Effect.andThen(die));
          }

          if (interruption.kind === "cancel") {
            return durable.pipe(Effect.andThen(stop(false)));
          }

          if (interruption.kind === "pause") {
            counters.pausedWhileRunning =
              state.status === "running" &&
              state.checkpoint !== null &&
              transitioned;

            return durable.pipe(
              Effect.andThen(base.writePaused(runId, true)),
              Effect.andThen(base.commit(runId))
            );
          }

          return written;
        }),
    });

    const { judge, mail, operator, thinker } = fakes(
      fixtures,
      calls,
      announced,
      backend,
      deliveries,
      script.parks
    );

    const host = yield* RunHost.make.pipe(
      Effect.provide(NodeCrypto.layer),
      Effect.provideService(RunStore, store),
      Effect.provideService(Thinker, thinker),
      Effect.provideService(Judge, judge),
      Effect.provideService(Mail, mail),
      Effect.provideService(Operator, operator)
    );

    const pastEnvelope = (report: RunReport) =>
      Effect.gen(function* holdThenExtend() {
        expect(
          (report.awaiting ?? []).map(({ key }) => `${key}__reply`)
        ).toEqual(
          report.value?.endsWith("__reply") === true ? [report.value] : []
        );

        const [pending] = report.awaiting ?? [];

        const early =
          pending === undefined
            ? undefined
            : fixtures[pending.messageId]?.reply;

        if (pending !== undefined && early !== undefined) {
          const held = yield* host.deliver({
            body: early,
            from: pending.to,
            replyTo: pending.messageId,
          });

          expect(held.status).toBe("envelope-exceeded");
          expect(held.awaiting).toEqual(report.awaiting);
        }

        const current = yield* store.readPlan(RUN, report.planVersion);

        const limit = Option.match(current, {
          onNone: () => Number.POSITIVE_INFINITY,
          onSome: ({ envelope }) => envelope.maxSteps,
        });

        const next = limits.find((candidate) => candidate > limit);

        return next === undefined
          ? Option.none<RunReport>()
          : Option.some(yield* host.extend(RUN, next));
      });

    const work = Effect.gen(function* work() {
      const submitted = Option.isSome(yield* backend.readRun(RUN));

      let report =
        first || !submitted
          ? yield* host.submit(RUN, plan, launchNoteSeed)
          : yield* host.resume(RUN);

      for (;;) {
        if (report.status === "envelope-exceeded") {
          const extended = yield* pastEnvelope(report);

          if (Option.isNone(extended)) {
            break;
          }

          report = extended.value;

          continue;
        }

        const [open] = report.awaiting ?? [];

        if (report.status === "waiting-for-reply" && open !== undefined) {
          const body = fixtures[open.messageId]?.reply;

          if (body === undefined) {
            break;
          }

          report = yield* host.deliver({
            acceptedAt: "2026-10-11T00:00:00Z",
            body,
            from: open.to,
            messageId: `reply:${open.messageId}`,
            replyTo: open.messageId,
          });

          continue;
        }

        if (report.status !== "waiting-for-joel" || !report.question) {
          break;
        }

        expectAnnounced(announced, report.question, Number.POSITIVE_INFINITY);

        const { answered, key, options } = report.question;
        const reply = fixtures[`${key}#${answered + 1}:joel`]?.answer;

        if (reply === undefined || !options.includes(reply)) {
          break;
        }

        report = yield* host.answer(
          RUN,
          reply,
          givesProvenance(`${key}#${answered + 1}`)
            ? {
                id: `answer-${key}-${answered + 1}`,
                kind: "message",
              }
            : undefined
        );
      }

      return report;
    });

    const fiber = yield* Effect.forkChild(work);
    yield* Deferred.succeed(victim, fiber);
    const exit = yield* Effect.exit(Fiber.join(fiber));

    return { exit, pausedWhileRunning: counters.pausedWhileRunning };
  });

const callId = ({ docs, key, kind, visit }: ModelCall) =>
  `${key} ${kind} ${visit} ${docs ?? ""}`;

const firstOccurrences = (calls: readonly ModelCall[]) => [
  ...new Set(calls.map(callId)),
];

const stepStarts = (calls: readonly ModelCall[]) =>
  calls.filter((call) => call.kind !== "think-fallback").length;

const ANSWER_CRASHES = {
  crashAfterAnswer: "answer:",
  crashAfterAnswerPending: "answer-pending:",
  crashAfterProvenance: "answer-provenance:",
  crashAfterProvenancePending: "answer-provenance-pending:",
} satisfies Record<string, string>;

const ANSWER_PREFIXES = Object.values(ANSWER_CRASHES);

const givesProvenance = (address: string) => address.length % 2 === 0;

it.effect.prop(
  "any schedule of crashes and pauses ends where the plan model ends, and only steps running at a crash repeat",
  { world: WorldArbitrary },
  ({ world }) =>
    Effect.gen(function* property() {
      const plan = planFor(world);
      const fixtures = fixturesFor(world);
      const limits = limitsFor(world);
      let expected = simulate(plan, fixtures, launchNoteSeed);

      for (const limit of limits) {
        if (expected.status !== "envelope-exceeded") {
          break;
        }

        expected = simulate(withLimit(plan, limit), fixtures, launchNoteSeed);
      }

      const base = memoryRunBackend();

      const calls: ModelCall[] = [];
      const announced: string[] = [];
      const parks: string[] | null = world.shadow ? [] : null;

      const deliveries: Deliveries = {
        admitted: new Map(),
        atCrash: new Set(),
        conflicts: 0,
        delivered: [],
        outside: [],
      };

      let first = true;

      for (const interruption of world.interruptions) {
        const { exit, pausedWhileRunning } = yield* incarnation(
          base,
          fixtures,
          calls,
          announced,
          deliveries,
          { limits, parks, plan },
          first,
          interruption
        );

        first = false;

        if (pausedWhileRunning) {
          expect(Exit.isSuccess(exit), JSON.stringify(exit)).toBe(true);
          expect(Exit.isSuccess(exit) && exit.value.status).toBe("paused");
        }
      }

      const final = yield* incarnation(
        base,
        fixtures,
        calls,
        announced,
        deliveries,
        { limits, parks, plan },
        first
      );

      const actual = yield* final.exit;

      if (actual.status === "envelope-exceeded") {
        expect(announced).toContain("__envelope");
      }

      if (actual.question !== undefined) {
        expectAnnounced(
          announced,
          actual.question,
          world.interruptions.filter(({ kind }) => kind !== "pause").length
        );
      }

      const state = yield* base.readRun(RUN);

      const storedState = yield* Schema.decodeEffect(RunStateSchema)(
        Option.getOrThrow(state)
      );

      if (storedState.status === "done") {
        expect(storedState.replies).toStrictEqual([]);
      }

      if (parks !== null) {
        const decided = calls.flatMap(({ key, kind, visit }) =>
          kind === "jev" ? [`${key}#${visit}`] : []
        );

        expect(decided.filter((id) => !parks.includes(id))).toStrictEqual([]);
        expect(parks.length > 0).toBe(decided.length > 0);
      }

      const stored = yield* base.readPlan(RUN, actual.planVersion);
      yield* decodePlan(Option.getOrThrow(stored));

      expect({
        docs: actual.docs,
        status: actual.status,
        transitions: actual.transitions,
        value: actual.value,
      }).toEqual({
        docs: expected.docs,
        status: expected.status,
        transitions: expected.transitions,
        value: expected.value,
      });
      expect(firstOccurrences(calls)).toEqual(expected.calls.map(callId));

      expect(deliveries.outside).toStrictEqual([]);

      expect(
        deliveries.delivered.filter(
          (key, at) =>
            deliveries.delivered.indexOf(key) !== at &&
            !deliveries.atCrash.has(key)
        )
      ).toStrictEqual([]);

      const journal = yield* base.readJournal(RUN);

      const consumed = [...journal.keys()].filter((key) =>
        key.startsWith("answer:")
      );

      for (const key of consumed) {
        const audit = journal.get(
          `answer-provenance:${key.slice("answer:".length)}`
        );

        expect(
          Schema.decodeUnknownOption(AnswerAuditSchema)(audit).pipe(
            Option.map(({ provenance }) =>
              provenance === "missing" ? provenance : provenance.kind
            )
          ),
          `${key} was consumed without its provenance audit`
        ).toStrictEqual(
          Option.some(
            givesProvenance(key.slice("answer:".length)) ? "message" : "missing"
          )
        );
      }

      expect(
        deliveries.conflicts,
        "a retried ask must resend its journaled envelope byte for byte; a re-seal under the same id is a 409 at the mailbox"
      ).toBe(0);

      const undelivered = [...journal].flatMap(([entry, directive]) => {
        const key = entry.slice("directive:".length);

        return entry.startsWith("directive:") &&
          Schema.is(DirectiveSchema.cases.Ask)(directive) &&
          journal.get(`done:${key}`) === true &&
          !deliveries.delivered.includes(key)
          ? [key]
          : [];
      });

      expect(
        undelivered,
        `asks settled as sent that never reached the mailbox: ${undelivered.join(", ")}`
      ).toStrictEqual([]);

      const unsettled = announced.flatMap((entry) => {
        const notice = entry.slice(NOTICE.length);

        return entry.startsWith(NOTICE) && !journal.has(`done:${notice}`)
          ? [notice]
          : [];
      });

      expect(
        unsettled,
        `notices announced under a key the run never marked done, so a re-announce after a crash carried a new notice: ${unsettled.join(", ")}`
      ).toStrictEqual([]);

      const thoughts = announced.filter((entry) => entry.startsWith(THOUGHT));
      const returned = announced.filter((entry) => entry.startsWith(RAN));

      expect(
        thoughts.length,
        "think telemetry must fire once per model call that returned: never again on replay, never skipped"
      ).toBe(returned.length);

      const answered = expected.calls.filter(
        ({ key, kind, visit }) =>
          kind === "think-fallback" ||
          (kind === "think" && fixtures[`${key}#${visit}`]?.fail !== true)
      );

      expect(actual.thinking?.calls ?? 0).toBe(answered.length);
      expect(actual.thinking?.tokens.total ?? 0).toBe(
        answered.length * THINK_TOKENS
      );

      const judged = [...journal.values()].flatMap((entry) =>
        Option.toArray(decodeJudged(entry))
      );

      expect(judged.length > 0).toBe(
        expected.calls.some(({ kind }) => kind === "jev")
      );

      for (const { ladder, tokens } of judged) {
        const spent = ladder.map(({ rung }) => rungTokens(rung, world.shadow));

        expect(ladder.map(({ usage }) => usage?.tokens ?? 0)).toEqual(spent);
        expect(tokens).toBe(spent.reduce<number>((sum, used) => sum + used, 0));
      }

      const crashesInStep = world.interruptions.filter(
        ({ kind }) =>
          kind === "crashInStep" ||
          kind === "crashAfterStep" ||
          kind === "crashBeforeCommit" ||
          kind === "cancel"
      ).length;

      expect(
        stepStarts(calls) - stepStarts(expected.calls)
      ).toBeLessThanOrEqual(crashesInStep * WIDTH);
    }),
  { arbitrary: { runs: 600 }, timeout: 120_000 }
);
