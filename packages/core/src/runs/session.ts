import {
  Clock,
  Cause,
  Exit,
  Deferred,
  Effect,
  Option,
  Result,
  Schema,
  Semaphore,
} from "effect";
import * as Digest from "effect/crypto/Digest";
import { constVoid } from "effect/Function";
import { createAsyncLogic } from "xstate";
import type { AnyEventObject, Snapshot } from "xstate";

import { amendPlan } from "../plans/amend.js";
import type { AmendPoint } from "../plans/amend.js";
import {
  AMENDED,
  compilePlan,
  planFacts,
  replyEvent,
} from "../plans/compile.js";
import type { Ask } from "../plans/compile.js";
import { docRefs, docText, interpolate, storedDoc } from "../plans/doc-refs.js";
import { decodeAmendment } from "../plans/schema.js";
import type {
  AgentConfig,
  EphemeralSource,
  Plan,
  Post,
} from "../plans/schema.js";
import { checkPlan, refuseCode } from "../plans/validate.js";
import { CallConcurrency } from "../steps/call-concurrency.js";
import { CallRegistry } from "../steps/call-registry.js";
import {
  CallerThinkShare,
  ThinkAbortUnconfirmed,
} from "../steps/caller-think-share.js";
import {
  AskInputSchema,
  CallInputSchema,
  ElaborateInputSchema,
  JudgeInputSchema,
  OutputEventSchema,
  SwitchInputSchema,
  ThinkInputSchema,
} from "../steps/inputs.js";
import type {
  AskInput,
  CallInput,
  ElaborateInput,
  JudgeInput,
  SwitchInput,
  JudgeVerdict,
  QuestionInput,
  ThinkInput,
} from "../steps/inputs.js";
import {
  Judge,
  askedDocName,
  reasonDocName,
  whyDocName,
} from "../steps/judge.js";
import { Mail, SealedSchema } from "../steps/mail.js";
import { NeedsToolRefusal, ResearchToolName } from "../steps/needs-tool.js";
import { Operator } from "../steps/operator.js";
import { ProviderUnavailable } from "../steps/provider-unavailable.js";
import { thinkLine, thinkTotals } from "../steps/receipt.js";
import type { ThinkReceipt } from "../steps/receipt.js";
import { StepFailed, StepRefusal } from "../steps/step-failed.js";
import type { StepCall } from "../steps/step-failed.js";
import { ThinkConcurrency } from "../steps/think-concurrency.js";
import { unmappedReason } from "../steps/think-model-unmapped.js";
import { Thinker } from "../steps/thinker.js";
import { VerdictDeferred } from "../steps/verdict-deferred.js";
import { withheldFailure, withheldThink } from "../steps/withheld.js";
import {
  liveEvent,
  remember,
  storedEvent,
  withoutDoneOutputs,
} from "./completions.js";
import type { JournalKeys } from "./completions.js";
import { describeValue, leaves, openExecution } from "./execution.js";
import type { Adapter, Execution, Sources } from "./execution.js";
import { fingerprintOf, stepOf } from "./fingerprint.js";
import { resumeAfter } from "./provider-resume.js";
import { attemptedThink, settleThinkAttempt } from "./redrive.js";
import { docWrites, docsRead } from "./replay.js";
import { RunStore } from "./run-store.js";
import { DirectiveKey, directiveKey, DirectiveSchema } from "./schema.js";
import type {
  Awaiting,
  Held,
  Directive,
  Docs,
  PendingDirective,
  QueuedEvent,
  RunReport,
  RunState,
  RunStatus,
} from "./schema.js";

export type StepServices =
  | Digest.Digest
  | Judge
  | Mail
  | Operator
  | RunStore
  | Thinker;

export interface RevisionWatch {
  readonly dryRun: boolean;
  readonly live: string[];
  readonly reused: string[];
}

type Choice =
  | { readonly kind: "event"; readonly event: QueuedEvent }
  | { readonly kind: "halt"; readonly status: RunStatus };

const DRAINED = { type: "mischief.drained" };

const isText = Schema.is(Schema.String);

const statusAfter = (machine: string): RunStatus => {
  switch (machine) {
    case "done": {
      return "done";
    }

    case "error": {
      return "failed";
    }

    default: {
      return "running";
    }
  }
};

const decodeFailure = Schema.decodeUnknownOption(
  Schema.Struct({
    error: Schema.String,
    reason: Schema.optionalKey(Schema.String),
    refusal: Schema.optionalKey(StepRefusal),
  })
);

const reasonOf = (failure: {
  readonly error: string;
  readonly reason?: string;
}) => failure.reason ?? failure.error;

const isStepFailed = Schema.is(StepFailed);

const decodeVerdict = Schema.decodeUnknownOption(OutputEventSchema);

const decodeSent = Schema.decodeUnknownOption(
  Schema.Struct({
    message: Schema.optionalKey(Schema.String),
    messageId: Schema.String,
  })
);

const decodeOutput = Schema.decodeUnknownEffect(Schema.Json);

const decodeIdentity = Schema.decodeUnknownOption(
  Schema.Struct({ machine: Schema.Struct({ id: Schema.String }) })
);

const failed = (key: string, reason: string) => new StepFailed({ key, reason });

const shown = (ask: Ask | undefined, docs: Docs) => {
  if (ask === undefined) {
    return null;
  }

  const asked = storedDoc(docs, askedDocName(ask.key));
  const reason = storedDoc(docs, reasonDocName(ask.key));

  const question = {
    ...ask,
    question: isText(asked) ? asked : interpolate(ask.question, docs).text,
  };

  return isText(reason) ? { ...question, reason } : question;
};

const verdictOf = (event: AnyEventObject): JudgeVerdict =>
  Option.match(decodeVerdict(event), {
    onNone: () => ({}),
    onSome: ({ output }) => output,
  });

const migrateTo = (persisted: Snapshot<unknown>, plan: Plan) => {
  const version = String(plan.version);

  const id = Option.match(decodeIdentity(persisted), {
    onNone: () => plan.machine.id,
    onSome: ({ machine }) => machine.id,
  });

  const identity = { machine: { id, version }, version };

  const migrated: Snapshot<unknown> = { ...persisted, ...identity };

  return migrated;
};

export const reportOf = (runId: string, plan: Plan, state: RunState) =>
  Effect.gen(function* buildReport() {
    const store = yield* RunStore;

    const journal = [...(yield* store.readJournal(runId))];

    const thought = thinkTotals(journal.map(([, entry]) => entry));

    const failures = journal.flatMap(([key, entry]) =>
      Option.match(decodeFailure(entry), {
        onNone: () => [],
        onSome: (failure) => [
          failure.refusal === undefined
            ? { key, reason: reasonOf(failure) }
            : { key, reason: reasonOf(failure), refusal: failure.refusal },
        ],
      })
    );

    const bare: RunReport = {
      docs: yield* store.readDocs(runId),
      planId: plan.id,
      planVersion: state.planVersion,
      runId,
      status: state.status,
      transitions: state.transitions,
      value: state.value,
    };

    const counted: RunReport =
      state.callerShareWaits === undefined
        ? bare
        : { ...bare, callerShareWaits: state.callerShareWaits };

    const base: RunReport =
      thought === undefined
        ? counted
        : { ...counted, thinking: { ...thought, line: thinkLine(thought) } };

    const withFailures: RunReport =
      failures.length > 0 ? { ...base, failures } : base;

    const report: RunReport =
      state.status === "waiting-for-provider" && state.held.length > 0
        ? { ...withFailures, held: state.held }
        : withFailures;

    if (state.awaiting.length > 0 && state.status !== "waiting-for-joel") {
      return { ...report, awaiting: state.awaiting } satisfies RunReport;
    }

    if (state.status !== "waiting-for-joel" || state.asking === null) {
      return report;
    }

    return {
      ...report,
      question: {
        ...state.asking,
        answered: state.answers[state.asking.key] ?? 0,
      },
    } satisfies RunReport;
  });

export const driveSession = (
  runId: string,
  opened: { readonly plan: Plan; readonly state: RunState },
  watch?: RevisionWatch,
  automatic = false
) =>
  Effect.gen(function* runSession() {
    const store = yield* RunStore;
    const thinker = yield* Thinker;
    const judge = yield* Judge;
    const mail = yield* Mail;
    const operator = yield* Operator;
    const crypto = yield* Digest.Digest;
    const registry = yield* CallRegistry;

    const saving = yield* Semaphore.make(1);

    const thinkPermits = yield* Semaphore.make(yield* ThinkConcurrency);

    const permitted = thinkPermits.withPermits(1);
    const callerShare = yield* CallerThinkShare;

    const callPermits = yield* Semaphore.make(yield* CallConcurrency);

    const controller = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (active) =>
        Effect.sync(() => {
          active.abort();
        })
    );

    const runPromiseWith = Effect.runPromiseWith(
      yield* Effect.context<StepServices>()
    );

    // oxlint-disable-next-line typescript/promise-function-async -- XState tracks the original scoped Promise, not an additional async wrapper.
    const runPromise: typeof runPromiseWith = (effect, options) =>
      runPromiseWith(effect, { ...options, signal: controller.signal });

    const journal = new Map(yield* store.readJournal(runId));
    const prints = new Map(yield* store.readFingerprints(runId));
    const mailbox: QueuedEvent[] = [];
    const journalKeys: JournalKeys = new WeakMap();
    const pending = new Map<symbol, Promise<Schema.Json>>();

    const wakers = new Set<Deferred.Deferred<boolean>>();

    const parked = new Map<string, Awaiting>();

    const holds = new Map<string, Held>(
      automatic ? opened.state.held.map((held) => [held.key, held]) : []
    );

    const visits = new Map<string, number>();

    const starts = new Map(
      Object.entries(opened.state.checkpoint?.starts ?? {})
    );

    const answers = new Map(Object.entries(opened.state.answers));

    const run = {
      facts: planFacts(opened.plan),
      plan: opened.plan,
      state: opened.state,
    };

    const strictFor = (key: string) =>
      run.state.revision !== null &&
      (key.startsWith("logic:") || key.startsWith("seal:"));

    const diverge = (key: string) => {
      const { revision } = run.state;

      if (revision !== null && !revision.diverged && key.startsWith("logic:")) {
        run.state = { ...run.state, revision: { ...revision, diverged: true } };
      }
    };

    const journaled = <E extends StepFailed | ProviderUnavailable>(
      key: string,
      exec: Effect.Effect<Schema.Json, E>,
      fingerprint: Effect.Effect<string> = Effect.succeed(""),
      reuse: (entry: Schema.Json) => Effect.Effect<void> = () => Effect.void
    ) =>
      Effect.gen(function* replayOrRun() {
        const hit = journal.get(key);
        const strict = strictFor(key);

        if (hit !== undefined && !strict) {
          const failure = decodeFailure(hit);

          return Option.isSome(failure)
            ? yield* failed(key, failure.value.error)
            : hit;
        }

        const print = yield* fingerprint;

        if (
          hit !== undefined &&
          print !== "" &&
          prints.get(key) === print &&
          Option.isNone(decodeFailure(hit))
        ) {
          if (key.startsWith("logic:")) {
            watch?.reused.push(key);
          }

          yield* reuse(hit);

          return hit;
        }

        if (strict && key.startsWith("logic:")) {
          watch?.live.push(key);

          if (watch?.dryRun === true) {
            return yield* failed(key, "a dry run stops where live work starts");
          }
        }

        diverge(key);

        if (print !== "") {
          prints.set(key, print);
          yield* store.writeFingerprint(runId, key, print);
        }

        const outcome = yield* Effect.result(exec);

        if (Result.isSuccess(outcome)) {
          journal.set(key, outcome.success);
          yield* store.writeJournal(runId, key, outcome.success);

          return outcome.success;
        }

        const { failure } = outcome;

        if (isStepFailed(failure)) {
          const base = { error: `${key} failed`, reason: failure.reason };

          const entry =
            failure.refusal === undefined
              ? base
              : { ...base, refusal: failure.refusal };

          journal.set(key, entry);
          yield* store.writeJournal(runId, key, entry);
        }

        return yield* Effect.fail(failure);
      });

    const printOf = (step: Schema.Json) =>
      store.readDocs(runId).pipe(
        Effect.flatMap((docs) =>
          fingerprintOf(crypto, {
            docs: Object.fromEntries(
              docsRead(step).map((name) => [
                name,
                storedDoc(docs, name) ?? null,
              ])
            ),
            step,
          })
        )
      );

    const recordJournal = (key: string, value: Schema.Json) =>
      Effect.suspend(() => {
        journal.set(key, value);

        return store.writeJournal(runId, key, value);
      });

    const recordInput = (key: string, value: string) =>
      recordJournal(key, value);

    const PRODUCED = "directive:";

    const produce = (key: string, directive: Directive) =>
      Effect.suspend(() =>
        journal.has(`${PRODUCED}${key}`)
          ? Effect.void
          : recordJournal(`${PRODUCED}${key}`, directive)
      );

    const deliveryKey = (stepKey: string, cause: string) =>
      Effect.suspend(() => {
        const known = Schema.decodeUnknownOption(DirectiveKey)(
          journal.get(cause)
        );

        if (Option.isSome(known)) {
          return Effect.succeed(known.value);
        }

        const key = directiveKey({
          index: 0,
          runId,
          step: stepKey,
          visit:
            [...journal.keys()].filter((entry) =>
              entry.startsWith(`${PRODUCED}${runId}:${stepKey}:`)
            ).length + 1,
        });

        return recordJournal(cause, key).pipe(Effect.as(key));
      });

    const pendingNow = Effect.suspend(() =>
      Effect.forEach(
        [...journal.keys()].flatMap((entry) =>
          entry.startsWith(PRODUCED) &&
          !journal.has(`done:${entry.slice(PRODUCED.length)}`)
            ? [entry.slice(PRODUCED.length)]
            : []
        ),
        (key) =>
          Schema.decodeUnknownEffect(DirectiveSchema)(
            journal.get(`${PRODUCED}${key}`)
          ).pipe(
            Effect.map((directive): PendingDirective => ({ directive, key })),
            Effect.orDie
          )
      )
    );

    const visitOf = (key: string) => visits.get(key) ?? 1;

    const epochOf = () => (run.state.revision === null ? 0 : run.plan.version);

    const step = <A, E>(key: string, effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.tapError((failure) =>
          isStepFailed(failure)
            ? store.writeDoc(runId, `failed:${key}`, true)
            : Effect.void
        )
      );

    const writeDoc = (name: string | undefined, doc: Schema.Json) =>
      name === undefined ? Effect.void : store.writeDoc(runId, name, doc);

    const withDocs = (key: string, text: string) =>
      docRefs(text).length === 0
        ? Effect.succeed(text)
        : store.readDocs(runId).pipe(
            Effect.flatMap((docs) => {
              const filled = interpolate(text, docs);

              return filled.missing.length === 0
                ? Effect.succeed(filled.text)
                : Effect.fail(
                    new StepFailed({
                      key,
                      reason: `it reads ${filled.missing.map((name) => `{{docs.${name}}}`).join(", ")}, which no step has written on this run's path yet. Make the writing step run before this one, or seed the doc at submit`,
                    })
                  );
            })
          );

    const observed = (key: string, receipt: ThinkReceipt | undefined) =>
      receipt === undefined
        ? Effect.void
        : (operator.thought?.(runId, key, receipt) ?? Effect.void).pipe(
            Effect.ignoreCause
          );

    const attempt = <A, E>(
      key: string,
      agent: AgentConfig,
      effect: Effect.Effect<A, E>
    ) =>
      permitted(
        Effect.acquireUseRelease(
          callerShare.acquire(
            {
              epoch: epochOf(),
              key,
              runId,
              visit: visitOf(key),
            },
            `${runId}/${key}#${visitOf(key)}@${epochOf()}`
          ),
          ({ durationMs }) =>
            attemptedThink(
              {
                agent: {
                  model: run.plan.envelope.models[0],
                  ...run.plan.defaults.agent,
                  ...agent,
                },
                ceiling: run.plan.envelope.maxThinking,
                epoch: epochOf(),
                key,
                runId,
                visit: visitOf(key),
              },
              journal,
              effect,
              (reason) =>
                deliveryKey(
                  key,
                  `redrive-exhausted:${key}#${visitOf(key)}@${epochOf()}`
                ).pipe(
                  Effect.flatMap((notice) =>
                    produce(
                      notice,
                      DirectiveSchema.cases.Emit.make({
                        question: {
                          key,
                          options: ["reviseRun"],
                          question: reason,
                        },
                      })
                    )
                  )
                )
            ).pipe(
              Effect.provideService(RunStore, store),
              Effect.timeoutOrElse({
                duration: durationMs,
                orElse: () =>
                  (
                    thinker.abort?.({
                      epoch: epochOf(),
                      key,
                      runId,
                      visit: visitOf(key),
                    }) ?? Effect.void
                  ).pipe(
                    Effect.mapError(
                      (failure) =>
                        new ThinkAbortUnconfirmed({
                          key,
                          reason: failure.message,
                        })
                    ),
                    Effect.andThen(
                      Effect.fail(
                        new ProviderUnavailable({
                          cause: "timeout",
                          error:
                            "the caller think lease's work deadline elapsed; the run's alarm retries with a fresh lease",
                          key,
                          provider: "caller-share",
                          status: 408,
                        })
                      )
                    )
                  ),
              })
            ),
          ({ release }, outcome) =>
            Exit.isFailure(outcome) &&
            (Cause.hasInterrupts(outcome.cause) ||
              Option.exists(
                Cause.findErrorOption(outcome.cause),
                Schema.is(ThinkAbortUnconfirmed)
              ))
              ? Effect.void
              : release
        ).pipe(
          Effect.catchIf(
            Schema.is(ThinkAbortUnconfirmed),
            ({ reason }) =>
              new ProviderUnavailable({
                cause: "timeout",
                error: `the leased think could not confirm its conversation stopped (${reason}); its lease remains held until expiry, and the run's alarm retries`,
                key,
                provider: "caller-share",
                status: 408,
              })
          )
        )
      );

    const recordedThink = (input: ThinkInput) =>
      Effect.gen(function* thinkStep() {
        const thought = yield* step(
          input.key,
          withDocs(input.key, input.prompt).pipe(
            Effect.flatMap((prompt) =>
              attempt(
                input.key,
                input.agent ?? {},
                thinker.think({
                  agent: input.agent ?? {},
                  ceiling: run.plan.envelope.maxThinking,
                  epoch: epochOf(),
                  key: input.key,
                  prompt,
                  runId,
                  visit: visitOf(input.key),
                })
              )
            ),
            Effect.catchTag(
              "NeedsTool",
              (refusal) =>
                new StepFailed({
                  key: input.key,
                  reason: refusal.message,
                  refusal: NeedsToolRefusal.make({ tool: refusal.tool }),
                })
            ),
            Effect.tap(({ receipt }) => observed(input.key, receipt))
          )
        );

        yield* writeDoc(input.writes, thought.output);

        const base = {
          cacheRead: thought.cacheRead ?? 0,
          cacheWrite: thought.cacheWrite ?? 0,
          output: thought.output,
          tokens: thought.tokens,
        };

        return thought.receipt === undefined
          ? base
          : { ...base, receipt: thought.receipt };
      });

    const ask = (input: AskInput) =>
      Effect.gen(function* askStep() {
        const call = {
          epoch: epochOf(),
          key: input.key,
          runId,
          visit: visitOf(input.key),
        };

        const sealed = yield* journaled(
          `seal:${input.key}#${call.visit}`,
          step(
            input.key,
            withDocs(input.key, input.message).pipe(
              Effect.flatMap((message) =>
                mail.seal({ ...call, message, to: input.to })
              )
            )
          ),
          printOf({ input, src: "ask" })
        ).pipe(
          Effect.catchTag("StepFailed", () =>
            Effect.fail(failed(input.key, "sealed envelope refused"))
          ),
          Effect.flatMap((entry) =>
            Schema.decodeUnknownEffect(SealedSchema)(entry).pipe(
              Effect.mapError(() =>
                failed(input.key, "sealed envelope refused")
              )
            )
          )
        );

        const message = yield* step(
          input.key,
          withDocs(input.key, input.message)
        );

        yield* store.writeMessage(sealed.messageId, runId);
        yield* store.writeDoc(runId, `__sent:${input.key}`, {
          message,
          messageId: sealed.messageId,
          to: input.to,
        });
        const key = yield* deliveryKey(input.key, `asked:${sealed.messageId}`);

        yield* produce(
          key,
          DirectiveSchema.cases.Ask.make({
            envelope: sealed.envelope,
            epoch: call.epoch,
            messageId: sealed.messageId,
            to: input.to,
            visit: call.visit,
          })
        );

        if (!journal.has(`done:${key}`)) {
          // oxlint-disable-next-line eslint/no-use-before-define -- an ask checkpoints its own directive before delivering it; save is defined with the drive loop.
          yield* save("running");
          yield* store.commit(runId);

          const sent = yield* Effect.result(mail.send(call, sealed));

          if (Result.isFailure(sent)) {
            const { failure } = sent;

            if (!isStepFailed(failure)) {
              return yield* failure;
            }

            yield* recordJournal(`done:${key}`, {
              error: `${key} failed`,
              reason: failure.reason,
            });

            return yield* step(input.key, Effect.fail(failure));
          }

          yield* recordJournal(`done:${key}`, true);
        }

        return { messageId: sealed.messageId, tokens: 0 };
      });

    const branchOn = (input: SwitchInput) =>
      Effect.gen(function* switchStep() {
        const docs = yield* store.readDocs(runId);
        const value = storedDoc(docs, input.reads);

        if (value === undefined) {
          return yield* step(
            input.key,
            Effect.fail(
              failed(
                input.key,
                `it switches on doc "${input.reads}", which no step has written on this run's path yet. Make the writing step run before this switch, or seed the doc at submit`
              )
            )
          );
        }

        const text = docText(value).trim();
        const matched = Object.hasOwn(input.cases, text);

        return {
          choice: matched
            ? (input.cases[text] ?? input.default)
            : input.default,
          defaulted: !matched,
          tokens: 0,
          value: text.slice(0, 200),
        };
      });

    const capabilityInput = (
      key: string,
      source: {
        readonly input?: Schema.Json;
        readonly reads?: readonly string[];
      }
    ) =>
      Effect.gen(function* gatherCapabilityInput() {
        if (source.reads === undefined) {
          return source.input ?? null;
        }

        const docs = yield* store.readDocs(runId);

        const missing = source.reads.filter(
          (name) => storedDoc(docs, name) === undefined
        );

        if (missing.length > 0) {
          return yield* failed(
            key,
            `it reads ${missing.map((name) => `doc "${name}"`).join(", ")}, which no step has written on this run's path yet. Make the writing step run before this one, or seed the doc at submit`
          );
        }

        return Object.fromEntries(
          source.reads.map((name) => [name, storedDoc(docs, name) ?? null])
        );
      });

    const capabilityNamed = (key: string, capability: string) =>
      Effect.suspend(() => {
        const found = registry.get(capability);

        return found === undefined
          ? Effect.fail(
              failed(
                key,
                `capability "${capability}" is not registered on this host. Registered: ${[...registry.keys()].toSorted().join(", ") || "none"}`
              )
            )
          : Effect.succeed(found);
      });

    const fetchEphemeral = (
      key: string,
      source: EphemeralSource,
      call: StepCall
    ) =>
      Effect.gen(function* fetchEphemeralText() {
        const fetcher = yield* capabilityNamed(key, source.capability);
        const given = yield* capabilityInput(key, source);

        return yield* callPermits
          .withPermits(1)(fetcher.invoke(given, call))
          .pipe(
            Effect.mapError(
              withheldFailure(key, "ephemeral", source.capability)
            )
          );
      });

    const unrecordedThink = (input: ThinkInput, post: Post) =>
      step(
        input.key,
        Effect.gen(function* unrecordedThinkStep() {
          const { thinkUnrecorded } = thinker;

          if (thinkUnrecorded === undefined) {
            return yield* failed(
              input.key,
              "this host's Thinker cannot think without recording the conversation, so a think with ephemeral or post cannot run here. Run the plan on a host whose Thinker provides thinkUnrecorded"
            );
          }

          const call = {
            epoch: epochOf(),
            key: input.key,
            runId,
            visit: visitOf(input.key),
          };

          const finisher = yield* capabilityNamed(input.key, post.capability);
          const prompt = yield* withDocs(input.key, input.prompt);

          yield* store.commit(runId);

          const ephemeral =
            input.ephemeral === undefined
              ? Option.none<Schema.Json>()
              : Option.some(
                  yield* fetchEphemeral(input.key, input.ephemeral, call)
                );

          const thought = yield* attempt(
            input.key,
            input.agent ?? {},
            thinkUnrecorded({
              ...call,
              agent: input.agent ?? {},
              ceiling: run.plan.envelope.maxThinking,
              prompt: Option.match(ephemeral, {
                onNone: () => prompt,
                onSome: (text) => `${prompt}\n\n${docText(text)}`,
              }),
            })
          ).pipe(Effect.mapError(withheldThink(input.key)));

          yield* observed(input.key, thought.receipt);

          const output = yield* callPermits
            .withPermits(1)(
              finisher.invoke(
                Option.match(ephemeral, {
                  onNone: () => ({ answer: thought.output }),
                  onSome: (text) => ({
                    answer: thought.output,
                    ephemeral: text,
                  }),
                }),
                call
              )
            )
            .pipe(
              Effect.mapError(
                withheldFailure(input.key, "post", post.capability)
              )
            );

          yield* writeDoc(input.writes, output);

          const base = {
            cacheRead: thought.cacheRead ?? 0,
            cacheWrite: thought.cacheWrite ?? 0,
            output,
            tokens: thought.tokens,
          };

          return thought.receipt === undefined
            ? base
            : { ...base, receipt: thought.receipt };
        })
      );

    const isResearchTool = Schema.is(ResearchToolName);

    const invokeThink = (input: ThinkInput) =>
      input.post === undefined
        ? recordedThink(input)
        : unrecordedThink(input, input.post);

    const think = (input: ThinkInput) =>
      Effect.gen(function* admitResearch() {
        const { seeded } = run.state;

        if (seeded?.length === 0) {
          return yield* invokeThink(input);
        }

        const tools = input.agent?.tools ?? run.plan.defaults.agent.tools ?? [];

        const admittedTools = tools.filter(
          (tool) => !isResearchTool(tool) && tool !== "needs_tool"
        );

        if (admittedTools.length === tools.length) {
          return yield* invokeThink(input);
        }

        const researchWithheld =
          seeded === null ? "attachment-state-unknown" : "attached-docs";

        const key = `research:${input.key}#${visitOf(input.key)}@${epochOf()}`;

        yield* recordJournal(key, { researchWithheld });

        return yield* invokeThink({
          ...input,
          agent: { ...input.agent, tools: admittedTools },
        });
      });

    const callOut = (input: CallInput) =>
      Effect.gen(function* callStep() {
        const found = yield* step(
          input.key,
          capabilityNamed(input.key, input.capability)
        );

        const given = yield* step(input.key, capabilityInput(input.key, input));

        yield* store.commit(runId);

        const output = yield* step(
          input.key,
          callPermits.withPermits(1)(
            found.invoke(given, {
              epoch: epochOf(),
              key: input.key,
              runId,
              visit: visitOf(input.key),
            })
          )
        );

        yield* writeDoc(input.writes, output);

        return { output, tokens: 0 };
      });

    const elaborate = (input: ElaborateInput) =>
      Effect.gen(function* elaborateStep() {
        const result = yield* step(
          input.key,
          attempt(
            input.key,
            run.plan.defaults.agent,
            thinker.elaborate({
              epoch: epochOf(),
              goal: input.goal,
              key: input.key,
              runId,
              visit: visitOf(input.key),
            })
          )
        );

        yield* writeDoc(`__amendment:${input.key}`, result.amendment);

        return { amendment: result.amendment, tokens: result.tokens };
      });

    const decide = (input: JudgeInput) =>
      Effect.gen(function* decideStep() {
        const stored = yield* store.readDocs(runId);

        const asked = interpolate(input.question, stored).text;

        const call = {
          agent: input.thinkAgent ?? {},
          ceiling: run.plan.envelope.maxThinking,
          epoch: epochOf(),
          key: input.key,
          options: input.options,
          question: asked,
          runId,
          visit: visitOf(input.key),
        };

        const reply = Option.fromNullishOr(
          run.state.replies.find(({ key }) => key === input.key)
        );

        const docs = Object.fromEntries(
          (input.reads ?? []).flatMap((name) => {
            const doc = storedDoc(stored, name);

            return doc === undefined ? [] : [[name, doc]];
          })
        );

        const { probabilities, usage, why } = yield* step(
          input.key,
          judge.choose({
            ...call,
            criteria: input.criteria,
            docs,
            reply: reply.pipe(Option.map(({ body }) => body)),
          })
        );

        const [top] = Object.entries(probabilities).toSorted(
          (left, right) => right[1] - left[1]
        );

        const jev = { probs: probabilities, rung: "jev", usage: { ...usage } };

        if (why !== undefined) {
          yield* writeDoc(whyDocName(input.key), [...why]);
        }

        const withWhy = <A extends object>(verdict: A) =>
          why === undefined ? verdict : { ...verdict, why: [...why] };

        const escalated = (
          ladder: readonly Schema.Json[],
          tokens: number,
          reason?: string
        ) =>
          writeDoc(askedDocName(input.key), asked).pipe(
            Effect.andThen(
              reason === undefined
                ? Effect.void
                : writeDoc(reasonDocName(input.key), reason)
            ),
            Effect.as(
              withWhy(
                reason === undefined
                  ? { asked, escalate: true, ladder, tokens }
                  : { asked, escalate: true, ladder, reason, tokens }
              )
            )
          );

        if (top !== undefined && top[1] >= (input.threshold ?? 1)) {
          return withWhy({
            choice: top[0],
            ladder: [jev],
            tokens: usage.tokens,
          });
        }

        const { fallback, thinkThreshold } = input;

        if (fallback !== undefined) {
          return withWhy({
            choice: fallback,
            ladder: [jev, { rung: "fallback" }],
            tokens: usage.tokens,
          });
        }

        if (thinkThreshold === undefined) {
          return yield* escalated([jev], usage.tokens);
        }

        const deliberated = yield* step(
          input.key,
          attempt(input.key, call.agent, thinker.decide(call)).pipe(
            Effect.tap((done) => observed(input.key, done.usage.receipt)),
            Effect.map((done) => Result.succeed(done)),
            Effect.catchTag("ThinkModelUnmapped", (unmapped) =>
              Effect.succeed(Result.fail(unmapped))
            )
          )
        );

        if (Result.isFailure(deliberated)) {
          return yield* escalated(
            [jev, { rung: "think", unmapped: deliberated.failure.model }],
            usage.tokens,
            unmappedReason(deliberated.failure)
          );
        }

        const deliberation = deliberated.success;

        const tokens = usage.tokens + deliberation.usage.tokens;

        const rung = Option.match(deliberation.decision, {
          onNone: () => ({ rung: "think", usage: { ...deliberation.usage } }),
          onSome: ({ choice, confidence }) => ({
            choice,
            confidence,
            rung: "think",
            usage: { ...deliberation.usage },
          }),
        });

        const confident = deliberation.decision.pipe(
          Option.filter(
            ({ choice, confidence }) =>
              confidence >= thinkThreshold && input.options.includes(choice)
          )
        );

        if (Option.isNone(confident)) {
          return yield* escalated([jev, rung], tokens);
        }

        return withWhy({
          choice: confident.value.choice,
          ladder: [jev, rung],
          tokens,
        });
      });

    const logic = <I>(
      schema: Schema.Decoder<I>,
      body: (
        input: I
      ) => Effect.Effect<
        Schema.Json,
        StepFailed | VerdictDeferred | ProviderUnavailable
      >
    ) =>
      createAsyncLogic({
        // oxlint-disable-next-line typescript/promise-function-async -- xstate async logic consumes a Promise factory.
        run: ({ input }: { readonly input: Schema.Json }) =>
          runPromise(
            Schema.decodeEffect(schema)(input).pipe(
              Effect.mapError(() => failed("input", "step input refused")),
              Effect.flatMap(body)
            )
          ),
      });

    const sources: Sources = {
      actions: {
        askJoel: constVoid,
      },
      actors: {
        ask: logic(AskInputSchema, ask),
        call: logic(CallInputSchema, callOut),
        elaborate: logic(ElaborateInputSchema, elaborate),
        judge: logic(JudgeInputSchema, decide),
        switch: logic(SwitchInputSchema, branchOn),
        think: logic(ThinkInputSchema, think),
      },
      guards: {
        escalated: ({ event }: { readonly event: AnyEventObject }) =>
          verdictOf(event).escalate === true,
        picked: (
          { event }: { readonly event: AnyEventObject },
          { option }: { readonly option: string }
        ) => verdictOf(event).choice === option,
      },
    };

    const stepKeyOf = (address: string) => {
      const marker = `.${run.plan.machine.id}.`;
      const at = address.indexOf(marker);

      return at === -1 ? address : address.slice(at + marker.length);
    };

    const consumeReply = (stepKey: string) =>
      Effect.sync(() => {
        run.state = {
          ...run.state,
          replies: run.state.replies.filter(({ key }) => key !== stepKey),
        };
      });

    // oxlint-disable-next-line typescript/promise-function-async -- runLogic must hand xstate the tracked Promise.
    const track = (
      key: string,
      build: (
        release: Effect.Effect<void>
      ) => Effect.Effect<Schema.Json, StepFailed>
    ) => {
      const token = Symbol(key);
      const settled = { done: false };

      const release = Effect.suspend(() => {
        settled.done = true;
        pending.delete(token);

        return Effect.forEach(wakers, (wake) => Deferred.succeed(wake, true), {
          discard: true,
        });
      });

      const promise = runPromise(
        build(release).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              settled.done = true;
              pending.delete(token);
            })
          )
        )
      );

      if (!settled.done) {
        pending.set(token, promise);
      }

      return promise;
    };

    const adapter: Adapter = {
      enqueueRootEvent: (_source, event) => {
        mailbox.push(event);
      },
      // oxlint-disable-next-line typescript/promise-function-async -- the durable adapter awaits a Promise for each custom action.
      executeAction: (action, metadata) => {
        const key = `effect:${metadata.id}:${action.type}`;

        const exec = Effect.try({
          catch: (cause) => failed(key, String(cause)),
          try: () => action.exec?.(),
        }).pipe(Effect.as(true));

        return runPromise(journaled(key, exec).pipe(Effect.asVoid));
      },
      executionId: `${run.plan.id}:${runId}`,
      // oxlint-disable-next-line typescript/promise-function-async -- the durable adapter owns logic execution as a Promise.
      runLogic: (actor, exec) => {
        const visit = starts.get(actor.address) ?? 1;
        const key = `logic:${actor.address}#${visit}`;

        const stepKey = stepKeyOf(actor.address);

        const work = Effect.tryPromise({
          catch: (cause) => {
            if (
              cause instanceof VerdictDeferred ||
              Schema.is(ProviderUnavailable)(cause)
            ) {
              return cause;
            }

            if (!isStepFailed(cause)) {
              return failed(key, `${key} failed`);
            }

            const base = { key, reason: cause.reason };

            return new StepFailed(
              cause.refusal === undefined
                ? base
                : { ...base, refusal: cause.refusal }
            );
          },
          // oxlint-disable-next-line typescript/promise-function-async -- xstate hands the step body over as a Promise factory.
          try: () => {
            visits.set(stepKeyOf(actor.address), visit);

            return Promise.resolve(exec());
          },
        }).pipe(
          Effect.flatMap((output) =>
            decodeOutput(output).pipe(
              Effect.mapError(() => failed(key, "step output is not JSON"))
            )
          )
        );

        const park =
          (release: Effect.Effect<void>) => (deferred: VerdictDeferred) =>
            Effect.gen(function* parkStep() {
              const messageId = `${runId}/${stepKey}#${visit}`;

              yield* store.writeMessage(messageId, runId);
              parked.set(stepKey, {
                key: stepKey,
                message: null,
                messageId,
                to: deferred.to,
                writes: null,
              });
              yield* release;

              return yield* Effect.never;
            });

        const hold =
          (release: Effect.Effect<void>) => (outage: ProviderUnavailable) =>
            Effect.gen(function* holdStep() {
              const held: Held = {
                cause: outage.cause,
                error: outage.error ?? outage.message,
                key: stepKey,
                provider: outage.provider,
                resumeAfter: null,
                retryAfter: outage.retryAfter ?? null,
                since: yield* Clock.currentTimeMillis,
                status: outage.status,
              };

              const scheduled = {
                ...held,
                resumeAfter: yield* resumeAfter(held, run.state.resumeAttempts),
              };

              const notice = `${outage.provider === "caller-share" ? "caller-share-held" : "held"}:${stepKey}#${visit}`;

              if (outage.provider === "caller-share") {
                run.state = {
                  ...run.state,
                  callerShareWaits: (run.state.callerShareWaits ?? 0) + 1,
                };
              }

              holds.set(stepKey, scheduled);
              yield* release;

              if (!journal.has(`done:${notice}`)) {
                const sent = yield* Effect.result(
                  operator.held?.(runId, scheduled, notice) ?? Effect.void
                );

                yield* recordJournal(
                  `done:${notice}`,
                  Result.isSuccess(sent)
                    ? true
                    : { error: `${notice} not announced` }
                );
              }

              return yield* Effect.never;
            });

        if (holds.has(stepKey)) {
          return track(key, (release) =>
            release.pipe(Effect.andThen(Effect.never))
          );
        }

        return track(key, (release) =>
          journaled(
            key,
            work.pipe(
              Effect.catchTag("VerdictDeferred", park(release)),
              Effect.catchTag("ProviderUnavailable", hold(release))
            ),
            printOf(stepOf(actor)),
            (entry) =>
              Effect.forEach(
                docWrites(stepOf(actor), entry),
                ([name, doc]) => store.writeDoc(runId, name, doc),
                { discard: true }
              )
          ).pipe(
            Effect.tapError(() =>
              settleThinkAttempt(
                { epoch: epochOf(), key: stepKey, runId, visit },
                journal
              ).pipe(Effect.provideService(RunStore, store))
            ),
            Effect.tap(() =>
              settleThinkAttempt(
                { epoch: epochOf(), key: stepKey, runId, visit },
                journal
              ).pipe(Effect.provideService(RunStore, store))
            ),
            Effect.tap((entry) =>
              Effect.sync(() => {
                remember(journalKeys, key, entry);
              })
            ),
            Effect.ensuring(consumeReply(stepKey))
          )
        );
      },
      waitForEvent: () => DRAINED,
    };

    const countStarts = (started: readonly string[]) => {
      for (const address of started) {
        starts.set(address, (starts.get(address) ?? 0) + 1);
      }
    };

    const { checkpoint } = opened.state;

    let execution: Execution = openExecution(
      compilePlan(run.plan),
      sources,
      adapter,
      {
        persisted: Option.fromNullOr(checkpoint).pipe(
          Option.map(({ snapshot }) =>
            migrateTo(
              // SAFETY: the checkpoint snapshot was written by getPersistedSnapshot for this run's plan.
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion
              snapshot as Snapshot<unknown>,
              run.plan
            )
          )
        ),
        transitionIndex: checkpoint?.transitionIndex ?? 0,
      }
    );

    const factsHere = () =>
      leaves(execution.view().value).flatMap((path) => {
        const fact = run.facts.get(path.join("."));

        return fact === undefined ? [] : [fact];
      });

    const loggedReply = (sent: readonly Awaiting[]) =>
      sent.flatMap(({ key, messageId }) => {
        const body = journal.get(`reply:${messageId}`);

        return isText(body) ? [{ body, key }] : [];
      })[0];

    const loggedAnswer = (question: Ask) => {
      const pendingAnswer = journal.get(
        `answer-pending:${question.key}#${(answers.get(question.key) ?? 0) + 1}@v${run.state.planVersion}`
      );

      if (isText(pendingAnswer)) {
        return pendingAnswer;
      }

      const answer = journal.get(
        `answer:${question.key}#${(answers.get(question.key) ?? 0) + 1}`
      );

      return (run.state.revision === null || !run.state.revision.diverged) &&
        isText(answer)
        ? answer
        : undefined;
    };

    const awaitsHere = () =>
      factsHere().flatMap((fact) => (fact.kind === "await" ? [fact] : []));

    const awaitingOf = (
      docs: Readonly<Record<string, Schema.Json>>
    ): Awaiting[] =>
      awaitsHere().flatMap((fact) =>
        Option.toArray(decodeSent(storedDoc(docs, `__sent:${fact.key}`))).map(
          ({ message, messageId }) => ({
            key: fact.key,
            message: message ?? null,
            messageId,
            to: fact.to,
            writes: fact.writes,
          })
        )
      );

    const askHere = (): Ask | undefined =>
      factsHere().flatMap((fact) => (fact.kind === "ask" ? [fact.ask] : []))[0];

    const amendHere = (): AmendPoint | undefined =>
      factsHere().flatMap((fact) => (fact.kind === "amend" ? [fact] : []))[0];

    const fanoutOf = (path: readonly string[]) =>
      path
        .map((_, index) => path.slice(0, index + 1).join("."))
        .flatMap((key) => {
          const fact = run.facts.get(key);

          return fact?.kind === "fanout" ? [{ cost: fact.cost, key }] : [];
        })[0];

    const overBy = (cost: number) =>
      run.state.transitions + cost > run.plan.envelope.maxSteps;

    const cappedFanout = (before: readonly (readonly string[])[]) => {
      const entered = leaves(execution.view().value)
        .map((path) => fanoutOf(path))
        .find((fanout) => fanout !== undefined);

      return entered === undefined ||
        before.some((path) => fanoutOf(path)?.key === entered.key) ||
        !overBy(entered.cost)
        ? undefined
        : entered.key;
    };

    const announceEnvelope = Effect.suspend(() => {
      const { maxSteps } = run.plan.envelope;

      return journal.has(`announce:__envelope#${maxSteps}`)
        ? Effect.void
        : produce(
            directiveKey({
              index: 0,
              runId,
              step: "__envelope",
              visit: maxSteps,
            }),
            DirectiveSchema.cases.Emit.make({
              question: {
                key: "__envelope",
                options: ["extendRun", "abortRun"],
                question: `used ${run.state.transitions} of its ${maxSteps} steps and paused. Raise the limit with extendRun({ runId: "${runId}", maxSteps }) or stop it with abortRun({ runId: "${runId}" })`,
              },
            })
          );
    });

    const report = Effect.suspend(() => reportOf(runId, run.plan, run.state));

    const save = (status: RunStatus) =>
      saving.withPermits(1)(
        Effect.gen(function* saveRun() {
          const docs = yield* store.readDocs(runId);

          run.state = {
            ...run.state,
            answers: Object.fromEntries(answers),
            asking: shown(askHere(), docs),
            awaiting: awaitingOf(docs),
            checkpoint: {
              mailbox: mailbox.map(storedEvent(journalKeys)),
              pending: yield* pendingNow,
              snapshot: withoutDoneOutputs(execution.persist()),
              starts: Object.fromEntries(starts),
              transitionIndex: execution.nextTransitionIndex(),
            },
            held: [...holds.values()],
            status,
            value: describeValue(execution.view().value),
          };

          yield* store.writeRun(runId, run.state);
          yield* store.commit(runId);
        })
      );

    const announce = (key: string, question: QuestionInput) =>
      Effect.gen(function* announceNotice() {
        yield* store.commit(runId);

        const sent = yield* Effect.result(
          operator.notify(runId, question, key)
        );

        yield* recordJournal(
          `done:${key}`,
          Result.isSuccess(sent) ? true : { error: `${key} not announced` }
        );
      });

    const deliverPending = Effect.gen(function* deliverStored() {
      if (watch?.dryRun === true) {
        return;
      }

      for (const { directive, key } of run.state.checkpoint?.pending ?? []) {
        if (
          DirectiveSchema.guards.Emit(directive) &&
          !journal.has(`done:${key}`)
        ) {
          yield* announce(key, directive.question);
        }
      }
    });

    const mark = (status: RunStatus) =>
      Effect.gen(function* markRun() {
        yield* saving.withPermits(1)(
          Effect.gen(function* storeStatus() {
            const { checkpoint: stored } = run.state;
            const docs = yield* store.readDocs(runId);

            run.state = {
              ...run.state,
              awaiting: [...awaitingOf(docs), ...parked.values()],
              checkpoint:
                stored === null
                  ? null
                  : { ...stored, pending: yield* pendingNow },
              held: [...holds.values()],
              status,
            };

            yield* store.writeRun(runId, run.state);
            yield* store.commit(runId);
          })
        );

        yield* deliverPending;

        return yield* report;
      });

    const saved = (status: RunStatus) =>
      save(status).pipe(Effect.andThen(deliverPending));

    const drain = Effect.gen(function* drainCaptured() {
      for (;;) {
        const event = yield* execution.next;

        if (event === DRAINED) {
          return;
        }

        mailbox.push(event);
      }
    });

    const dropStale = () => {
      const { children } = execution.view();

      const kept = mailbox.filter(
        ({ actorId }) =>
          actorId === undefined || children[actorId] !== undefined
      );

      mailbox.splice(0, mailbox.length, ...kept);
    };

    const nextEvent = Effect.gen(function* takeNextEvent() {
      for (;;) {
        yield* drain;
        yield* Effect.yieldNow;
        dropStale();

        const event = mailbox.shift();

        if (event !== undefined) {
          return Option.some(event);
        }

        const wake = yield* Deferred.make<boolean>();

        wakers.add(wake);

        if (pending.size === 0) {
          wakers.delete(wake);

          return Option.none<QueuedEvent>();
        }

        const inFlight = [...pending.values()];

        yield* Effect.raceFirst(
          // oxlint-disable-next-line typescript/promise-function-async -- Effect.promise consumes a Promise factory directly.
          Effect.promise(() => Promise.allSettled(inFlight)).pipe(
            Effect.asVoid
          ),
          Deferred.await(wake).pipe(Effect.asVoid)
        );

        wakers.delete(wake);
      }
    });

    const choose = Effect.gen(function* chooseEvent() {
      const next = yield* nextEvent;

      if (Option.isSome(next)) {
        return { event: next.value, kind: "event" } satisfies Choice;
      }

      const awaiting = awaitsHere();

      const sentNow = awaitingOf(yield* store.readDocs(runId));

      const replied =
        run.state.replies.find(({ key }) =>
          awaiting.some((fact) => fact.key === key)
        ) ?? loggedReply(sentNow);

      const fact = awaiting.find(({ key }) => key === replied?.key);

      if (replied !== undefined && fact !== undefined) {
        const sent = sentNow.find(({ key }) => key === replied.key);

        yield* recordInput(
          `reply:${sent?.messageId ?? replied.key}`,
          replied.body
        );

        if (fact.writes !== null) {
          yield* store.writeDoc(runId, fact.writes, replied.body);
        }

        run.state = {
          ...run.state,
          replies: run.state.replies.filter(({ key }) => key !== replied.key),
        };

        return {
          event: { type: replyEvent(replied.key) },
          kind: "event",
        } satisfies Choice;
      }

      if (holds.size > 0) {
        return {
          kind: "halt",
          status: "waiting-for-provider",
        } satisfies Choice;
      }

      if (awaiting.length > 0 || parked.size > 0) {
        return { kind: "halt", status: "waiting-for-reply" } satisfies Choice;
      }

      const question = askHere();

      if (question === undefined) {
        return { kind: "halt", status: "stuck" } satisfies Choice;
      }

      const chosen = loggedAnswer(question);

      if (chosen === undefined || !question.options.includes(chosen)) {
        const asked = (answers.get(question.key) ?? 0) + 1;

        const notice = `announce:${question.key}#${asked}${run.state.revision === null ? "" : `@v${run.plan.version}`}`;

        if (!journal.has(notice)) {
          const docs = yield* store.readDocs(runId);

          yield* produce(
            yield* deliveryKey(question.key, notice),
            DirectiveSchema.cases.Emit.make({
              question: shown(question, docs) ?? question,
            })
          );
        }

        return { kind: "halt", status: "waiting-for-joel" } satisfies Choice;
      }

      const answered = (answers.get(question.key) ?? 0) + 1;

      const pendingAudit = journal.get(
        `answer-provenance-pending:${question.key}#${answered}@v${run.state.planVersion}`
      );

      if (pendingAudit !== undefined) {
        yield* recordJournal(
          `answer-provenance:${question.key}#${answered}`,
          pendingAudit
        );
      }

      yield* recordInput(`answer:${question.key}#${answered}`, chosen);

      answers.set(question.key, answered);

      return { event: { type: chosen }, kind: "event" } satisfies Choice;
    });

    const elaborated = (point: AmendPoint) =>
      Effect.gen(function* applyAmendment() {
        const docs = yield* store.readDocs(runId);

        const raw =
          storedDoc(docs, `__amendment:${point.path.join(".")}`) ?? null;

        const amendment = yield* refuseCode(raw).pipe(
          Effect.andThen(decodeAmendment(raw)),
          Effect.option
        );

        if (Option.isNone(amendment)) {
          return false;
        }

        const next = yield* checkPlan(
          amendPlan(run.plan, point, amendment.value),
          Object.keys(yield* store.readDocs(runId))
        ).pipe(Effect.option);

        if (Option.isNone(next)) {
          return false;
        }

        run.plan = next.value;
        run.facts = planFacts(run.plan);
        yield* store.writePlan(runId, run.plan);

        execution = openExecution(compilePlan(run.plan), sources, adapter, {
          persisted: Option.some(migrateTo(execution.persist(), run.plan)),
          transitionIndex: execution.nextTransitionIndex(),
        });

        run.state = { ...run.state, planVersion: run.plan.version };

        yield* saved("running");

        yield* execution.flush();

        return true;
      });

    const advance = (event: QueuedEvent) =>
      Effect.gen(function* advanceRun() {
        const before = leaves(execution.view().value);

        countStarts(execution.send(event));
        run.state = { ...run.state, transitions: run.state.transitions + 1 };

        const { status } = execution.view();
        const capped = status === "active" ? cappedFanout(before) : undefined;

        if (
          status === "active" &&
          (run.state.transitions >= run.plan.envelope.maxSteps ||
            capped !== undefined)
        ) {
          run.state = { ...run.state, capped: capped ?? null };
          yield* announceEnvelope;
          yield* saved("envelope-exceeded");

          return false;
        }

        yield* saved(statusAfter(status));

        yield* execution.flush();

        return true;
      });

    const begin = Effect.gen(function* beginSession() {
      if (checkpoint === null && run.state.revision !== null) {
        const docs = yield* store.readDocs(runId);
        const seeded = new Set(run.state.seeded);

        yield* store.replaceDocs(
          runId,
          Object.fromEntries(
            Object.entries(docs).filter(([name]) => seeded.has(name))
          )
        );
      }

      if (checkpoint === null) {
        countStarts(execution.started);
        run.state = { ...run.state, transitions: run.state.transitions + 1 };

        const capped = cappedFanout([]);

        if (capped !== undefined) {
          run.state = { ...run.state, capped };
          yield* announceEnvelope;
          yield* saved("envelope-exceeded");

          return false;
        }

        yield* saved(statusAfter(execution.view().status));

        yield* execution.flush();

        return true;
      }

      const { capped } = run.state;
      const fact = capped === null ? undefined : run.facts.get(capped);

      if (
        run.state.transitions >= run.plan.envelope.maxSteps ||
        (fact?.kind === "fanout" && overBy(fact.cost))
      ) {
        yield* announceEnvelope;
        yield* mark("envelope-exceeded");

        return false;
      }

      run.state = { ...run.state, capped: null };

      const { children } = execution.view();

      const live = liveEvent(runId, journal, journalKeys);

      const restored = yield* Effect.all(
        checkpoint.mailbox.map((event) => live(event))
      );

      for (const event of restored) {
        const child =
          event.actorId === undefined ? undefined : children[event.actorId];

        mailbox.push(
          child === undefined ? event : { ...event, sessionId: child.sessionId }
        );
      }

      yield* deliverPending;
      yield* execution.flush();

      return true;
    });

    const loop = Effect.gen(function* driveLoop() {
      while (execution.view().status === "active") {
        if (yield* store.readPaused(runId)) {
          return yield* mark("paused");
        }

        if (run.state.transitions >= run.plan.envelope.maxSteps) {
          yield* announceEnvelope;

          return yield* mark("envelope-exceeded");
        }

        const point = amendHere();

        if (point !== undefined) {
          if (!(yield* elaborated(point))) {
            return yield* mark("amendment-refused");
          }

          continue;
        }

        if (
          factsHere().some((fact) => fact.kind === "migrate") &&
          !mailbox.some(({ type }) => type === AMENDED)
        ) {
          mailbox.push({ type: AMENDED });
        }

        const choice = yield* choose;

        if (choice.kind === "halt") {
          return yield* mark(choice.status);
        }

        if (!(yield* advance(choice.event))) {
          return yield* report;
        }
      }

      return yield* report;
    });

    return (yield* begin) ? yield* loop : yield* report;
  }).pipe(Effect.scoped);
