// @effect-diagnostics asyncFunction:off -- a Durable Object's fetch and alarm handlers are Promise APIs.
import type { Storage } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import {
  CallRegistry,
  CallerThinkShare,
  ProviderUnavailable,
  EnabledStepKinds,
  WorkspacePolicy,
  workspacePolicyFrom,
  JudgeModeSchema,
  Operator,
  StepFailed,
  Thinker,
  callConcurrencyLayer,
  providerResumeLayer,
  redriveAttemptsLayer,
  stepKindsFrom,
  thinkConcurrencyLayer,
} from "@mischief/core";
import type { Callable, ThinkReceipt } from "@mischief/core";
import { makePlanRun, mailOutboxSql } from "@mischief/plan-run";
import type { PlanRun as Runtime } from "@mischief/plan-run";
import {
  fauxThinkerOptions,
  THINK_STREAM_TIMEOUT_MS,
  deepseekGoFrom,
  gatewayThinkerOptions,
  opusBridgeFrom,
  jevJudge,
  piThinker,
} from "@mischief/thinking";
import { DurableObject } from "cloudflare:workers";
import { Clock, Effect, Layer, Option, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import { abortNotices } from "./abort-notices.js";
import { withDeadline } from "./call-deadline.js";
import type { CallerThinks } from "./caller-think-object.js";
import { callerThinkPermit } from "./caller-think-permit.js";
import { capacityObserver } from "./capacity-observer.js";
import type { DeskWaker } from "./desk-waker-object.js";
import {
  escalate,
  escalationText,
  fixEscalationAtFirstSubmit,
  alarmOnFailure,
  heldText,
  holdAlarmTargets,
  alarmOnHolds,
  mailOnce,
} from "./escalation.js";
import { digestName } from "./failure-digest.js";
import type { FailureItem } from "./failure-digest.js";
import type { FleetDirectory } from "./fleet-directory-object.js";
import {
  FLEET_MAIL_HEADER,
  fleetMailPolicy,
  submissionReachReason,
} from "./fleet-mail-policy.js";
import {
  fixJudgeAtFirstSubmit,
  forgetUnlessStored,
  judgeChosenPerCall,
} from "./judge-choice.js";
import { reachableMail } from "./mail-reach.js";
import type { Peon } from "./peon-object.js";
import type { PeonTemplates } from "./peon-registry.js";
import { peonResearch } from "./peon-research.js";
import {
  OBJECT_HEADER,
  objectOf,
  postboxMail,
  rememberObject,
} from "./postbox-mail.js";
import { POSTBOX_NAME } from "./postbox-object.js";
import type { Postbox } from "./postbox-object.js";
import type { Schedule } from "./schedule-object.js";
import type { ServiceTokenLedger } from "./service-tokens.js";
import { dedupeKey, utcDay, warnText } from "./think-tally.js";
import type { WatchObject } from "./watch-object.js";

const TELEMETRY_DESK = "pi-durable/desk";

export interface Env {
  readonly FLEET_DIRECTORY?: DurableObjectNamespace<FleetDirectory>;
  readonly MISCHIEF_FLEET_ADMISSION?: string;
  readonly MISCHIEF_FLEET_DEFAULTS?: string;
  readonly MISCHIEF_FLEET_CALLER_THINKS?: string;
  readonly MISCHIEF_LISTED_SCAN?: string;
  readonly MISCHIEF_LISTED_SCAN_UNTIL?: string;
  readonly MISCHIEF_ADMISSION_RESERVED_NAMES?: string;
  readonly WATCH?: DurableObjectNamespace<WatchObject>;
  readonly MISCHIEF_WATCH_HTTP_HOSTS?: string;
  readonly DESK_WAKER?: DurableObjectNamespace<DeskWaker>;
  readonly MISCHIEF_DESK_WAKE?: string;
  readonly MISCHIEF_DESK_WAKE_SENDER?: string;
  readonly MISCHIEF_DESK_WAKE_KEY?: string;
  readonly PEON: DurableObjectNamespace<Peon>;
  readonly PEON_TEMPLATES: DurableObjectNamespace<PeonTemplates>;
  readonly MISCHIEF_PEON_BOXES?: string;
  readonly MISCHIEF_PEON_TOOLS?: string;
  readonly MISCHIEF_RESEARCH_PROXY_URL?: string;
  readonly MISCHIEF_BOX_URL?: string;
  readonly MISCHIEF_BOX_KEY?: string;
  readonly MISCHIEF_BOX_LINK?: string;
  readonly MISCHIEF_BOX_LINK_SIGNER?: string;
  readonly MISCHIEF_PEON_GRANTS?: string;
  readonly PLAN_RUN: DurableObjectNamespace<PlanRun>;
  readonly CALLER_THINKS: DurableObjectNamespace<CallerThinks>;
  readonly MISCHIEF_CALLER_THINKS?: string;
  readonly SERVICE_TOKENS: DurableObjectNamespace<ServiceTokenLedger>;
  readonly MISCHIEF_DID?: string;
  readonly MISCHIEF_CALLERS?: string;
  readonly MISCHIEF_MAIL_REACH?: string;
  readonly MISCHIEF_MODEL: string;
  readonly MISCHIEF_CLIPROXY_URL?: string;
  readonly MISCHIEF_CLIPROXY_KEY?: string;
  readonly MISCHIEF_OPENCODE_GO_URL?: string;
  readonly MISCHIEF_OPENCODE_GO_KEY?: string;
  readonly MISCHIEF_OPUS_BRIDGE_URL?: string;
  readonly MISCHIEF_OPUS_BRIDGE_KEY?: string;
  readonly MISCHIEF_WORKSPACE?: string;
  readonly MISCHIEF_WORKSPACE_REPOS?: string;
  readonly MISCHIEF_WORKSPACE_BRIDGE_URL?: string;
  readonly MISCHIEF_WORKSPACE_BRIDGE_KEY?: string;
  readonly MISCHIEF_GUARD_MS: string;
  readonly MISCHIEF_REDRIVE_ATTEMPTS?: string;
  readonly MISCHIEF_RESUME_ATTEMPTS?: string;
  readonly MISCHIEF_RESUME_BASE_MS?: string;
  readonly MISCHIEF_RESUME_CAP_MS?: string;
  readonly MISCHIEF_HOLD_ALARM_TO?: string;
  readonly MISCHIEF_JUDGE?: string;
  readonly MISCHIEF_STEP_KINDS?: string;
  readonly MISCHIEF_THINK_CONCURRENCY?: string;
  readonly MISCHIEF_CALL_CONCURRENCY?: string;
  readonly MISCHIEF_JEV_KEY?: string;
  readonly MISCHIEF_IDENTITY?: string;
  readonly MISCHIEF_MAILBOX_URL?: string;
  readonly MISCHIEF_MAILBOX_DID?: string;
  readonly POSTBOX: DurableObjectNamespace<Postbox>;
  readonly SCHEDULE: DurableObjectNamespace<Schedule>;
}

const decodeHostJudge = Schema.decodeUnknownOption(JudgeModeSchema);

const thinkerFor = (
  env: Env,
  storageFor: Parameters<typeof fauxThinkerOptions>[0],
  goFetch: typeof globalThis.fetch | undefined
) => {
  const researchFor = peonResearch(env);

  if (env.MISCHIEF_MODEL === "faux") {
    return piThinker({ ...fauxThinkerOptions(storageFor), researchFor });
  }

  const key = env.MISCHIEF_CLIPROXY_KEY ?? "";
  const baseUrl = env.MISCHIEF_CLIPROXY_URL ?? "";

  const deepseekGo = deepseekGoFrom(
    env.MISCHIEF_OPENCODE_GO_URL,
    env.MISCHIEF_OPENCODE_GO_KEY
  );

  return env.MISCHIEF_MODEL === "cliproxy" && key !== "" && baseUrl !== ""
    ? piThinker({
        ...gatewayThinkerOptions(storageFor, {
          apiKey: Redacted.make(key),
          baseUrl,
          deepseekGo:
            deepseekGo === undefined
              ? undefined
              : { ...deepseekGo, fetch: goFetch },
          opusBridge: opusBridgeFrom(
            env.MISCHIEF_OPUS_BRIDGE_URL,
            env.MISCHIEF_OPUS_BRIDGE_KEY
          ),
          workspaceBridge:
            env.MISCHIEF_WORKSPACE === "on"
              ? opusBridgeFrom(
                  env.MISCHIEF_WORKSPACE_BRIDGE_URL,
                  env.MISCHIEF_WORKSPACE_BRIDGE_KEY
                )
              : undefined,
        }),
        researchFor,
      })
    : Thinker.unwired;
};

const judgeFor = (env: Env, storage: DurableObjectStorage) => {
  const key = env.MISCHIEF_JEV_KEY ?? "";

  return judgeChosenPerCall({
    fallback: Option.getOrNull(decodeHostJudge(env.MISCHIEF_JUDGE)),
    jev:
      key === ""
        ? Option.none()
        : Option.some(
            jevJudge({ apiKey: Redacted.make(key) }).pipe(
              Layer.provide(FetchHttpClient.layer)
            )
          ),
    storage,
  });
};

export class PlanRun extends DurableObject<Env> {
  private readonly fleetMail = fleetMailPolicy(this.ctx.storage);
  private readonly runtime: Runtime;

  constructor(
    ctx: DurableObjectState,
    env: Env,
    callables: ReadonlyMap<string, Callable> = new Map()
  ) {
    super(ctx, env);

    let opened: Promise<Storage> | undefined;

    const storageFor = () =>
      Effect.tryPromise({
        catch: (cause) =>
          new StepFailed({
            key: "__thinking",
            reason: `could not open the thinking store in this run's Durable Object: ${String(cause)}. Resume the run; if it fails again, check the object's SQLite storage is enabled`,
          }),
        try: async () => {
          opened ??= openDurableObjectSqliteStorage(ctx.storage);

          return await opened;
        },
      });

    const capacity = capacityObserver(ctx, env);

    const thinker = thinkerFor(env, storageFor, capacity.goFetch);

    const shareObject = () =>
      objectOf(ctx.storage).pipe(
        Option.map((name) => {
          const caller = name.slice(0, name.lastIndexOf("/"));

          return { caller, name, share: env.CALLER_THINKS.getByName(caller) };
        })
      );

    const callerShare = Layer.succeed(
      CallerThinkShare,
      callerThinkPermit({
        acquire: (call, id) => {
          const held = (error: string) =>
            new ProviderUnavailable({
              cause: "busy",
              error,
              key: call.key,
              provider: "caller-share",
              status: 429,
            });

          const { fleetMail } = this;

          return Effect.gen(function* acquireShare() {
            const object = shareObject();

            if (Option.isNone(object)) {
              return yield* held(
                "the run has no caller identity; resubmit it through the Worker so caller sharing can be enforced"
              );
            }

            const { caller, name, share } = object.value;

            const permit = yield* Effect.tryPromise(
              async () =>
                await share.acquire(
                  caller,
                  id,
                  name,
                  call.key,
                  fleetMail.selfOnly()
                )
            ).pipe(
              withDeadline("CallerThinks.acquire"),
              Effect.mapError((error) =>
                held(
                  `caller think sharing did not answer: ${String(error)}. The run's alarm retries; inspectRun shows this hold`
                )
              )
            );

            if (permit.acquired) {
              capacity.started(caller, id, permit.expires);
            }

            return permit;
          });
        },
        durationMs: THINK_STREAM_TIMEOUT_MS,
        release: (id) =>
          Option.match(shareObject(), {
            onNone: () =>
              Effect.logWarning(
                `caller think lease ${id} has no caller object and will expire`
              ),
            onSome: ({ caller, share }) =>
              Effect.tryPromise(async () => {
                capacity.stopped(caller, id);
                await share.release(id);
              }).pipe(
                withDeadline("CallerThinks.release"),
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    `caller think lease ${id} could not be returned and will expire: ${String(cause)}`
                  )
                )
              ),
          }),
      })
    );

    const postbox = () => env.POSTBOX.get(env.POSTBOX.idFromName(POSTBOX_NAME));

    const mailPorts = {
      collect: async (did: string, item: FailureItem) => {
        await env.CALLER_THINKS.getByName(digestName(did)).collect(item);
      },
      mailReach: () => env.MISCHIEF_MAIL_REACH,
      selfOnly: this.fleetMail.selfOnly,
      objectName: () => objectOf(ctx.storage),
      postbox,
      storage: ctx.storage,
    };

    const mailWired =
      env.MISCHIEF_IDENTITY !== undefined && env.MISCHIEF_IDENTITY !== "";

    const mailEscalation = mailWired ? escalate(mailPorts) : () => Effect.void;

    const mailDesk = mailWired ? mailOnce(mailPorts) : () => Effect.void;

    const thought = (runId: string, key: string, receipt: ThinkReceipt) =>
      Effect.gen(function* tallied() {
        const today = utcDay(yield* Clock.currentTimeMillis);

        const totals = yield* Effect.tryPromise(
          async () =>
            await postbox().tallyThink(today, runId, key, receipt.tokens.total)
        ).pipe(withDeadline("Postbox.tallyThink"));

        yield* Effect.forEach(
          totals.crossed,
          (crossing) =>
            mailDesk(
              runId,
              TELEMETRY_DESK,
              dedupeKey(crossing, today, runId, key),
              warnText(crossing, runId, key, totals, today)
            ),
          { discard: true }
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `${runId} think telemetry for ${key} was not tallied: ${String(cause)}`
          )
        )
      );

    const alarmTargets = holdAlarmTargets(env.MISCHIEF_HOLD_ALARM_TO);

    const operator = Layer.succeed(
      Operator,
      Operator.of({
        aborted: mailWired
          ? abortNotices(ctx.storage, postbox)
          : () => Effect.void,
        failed: (runId, failures, notice) =>
          Effect.logWarning(
            `${runId} failed at ${failures.map(({ key }) => key).join(", ")}`
          ).pipe(
            Effect.andThen(
              mailWired
                ? alarmOnFailure(mailPorts)(runId, failures, notice)
                : Effect.void
            )
          ),
        held: (runId, held, notice) =>
          Effect.logWarning(
            `${runId} is held at ${held.key}: ${held.provider} ${held.cause}`
          ).pipe(
            Effect.andThen(
              held.provider === "caller-share"
                ? Effect.void
                : mailEscalation(runId, notice, heldText(runId, held))
            )
          ),
        holdAlarm: mailWired
          ? alarmOnHolds(mailPorts, alarmTargets)
          : () => Effect.void,
        notify: (runId, question, notice) =>
          Effect.logInfo(
            `${runId} waits on ${question.key}: ${question.question}`
          ).pipe(
            Effect.andThen(
              mailEscalation(runId, notice, escalationText(runId, question))
            )
          ),
        thought,
      })
    );

    this.runtime = makePlanRun({
      alarms: {
        clear: async () => {
          await ctx.storage.deleteAlarm();
        },
        get: async () => await ctx.storage.getAlarm(),
        set: async (at) => {
          await ctx.storage.setAlarm(at);
        },
      },
      guardMs: Number(env.MISCHIEF_GUARD_MS),
      services: Layer.mergeAll(
        thinker,
        callerShare,
        judgeFor(env, ctx.storage),
        reachableMail(
          () => objectOf(ctx.storage),
          () => env.MISCHIEF_MAIL_REACH,
          this.fleetMail.selfOnly
        ).pipe(
          Layer.provide(
            env.MISCHIEF_IDENTITY === undefined || env.MISCHIEF_IDENTITY === ""
              ? mailOutboxSql(ctx.storage)
              : postboxMail(ctx.storage, postbox)
          )
        ),
        operator,
        Layer.succeed(CallRegistry, callables),
        Layer.succeed(
          WorkspacePolicy,
          workspacePolicyFrom(
            env.MISCHIEF_WORKSPACE,
            env.MISCHIEF_WORKSPACE_REPOS
          )
        ),
        Layer.succeed(EnabledStepKinds, stepKindsFrom(env.MISCHIEF_STEP_KINDS)),
        providerResumeLayer({
          attempts: env.MISCHIEF_RESUME_ATTEMPTS,
          baseMs: env.MISCHIEF_RESUME_BASE_MS,
          capMs: env.MISCHIEF_RESUME_CAP_MS,
        }),
        redriveAttemptsLayer(env.MISCHIEF_REDRIVE_ATTEMPTS),
        thinkConcurrencyLayer(env.MISCHIEF_THINK_CONCURRENCY),
        callConcurrencyLayer(env.MISCHIEF_CALL_CONCURRENCY)
      ),
      storage: ctx.storage,
    });
  }

  override async fetch(request: Request) {
    rememberObject(this.ctx.storage, request.headers.get(OBJECT_HEADER));

    if (new URL(request.url).pathname !== "/submitPlan") {
      return await this.runtime.fetch(request);
    }

    if (request.headers.get(FLEET_MAIL_HEADER) === "self") {
      this.fleetMail.remember();
    }

    const body = await request.clone().text();
    const object = objectOf(this.ctx.storage);

    const reason = Option.match(object, {
      onNone: () =>
        "this run has no submitting caller identity. Resubmit it through the Worker so mail reach can be checked",
      onSome: (name) =>
        submissionReachReason(
          name.slice(0, name.lastIndexOf("/")),
          body,
          this.env.MISCHIEF_MAIL_REACH,
          this.fleetMail.selfOnly()
        ),
    });

    if (reason !== undefined) {
      return Response.json({ error: reason }, { status: 403 });
    }

    const forgetJudge = fixJudgeAtFirstSubmit(this.ctx.storage, body);
    const forgetEscalation = fixEscalationAtFirstSubmit(this.ctx.storage, body);

    try {
      return await this.runtime.fetch(request);
    } finally {
      forgetUnlessStored(this.ctx.storage, forgetJudge, forgetEscalation);
    }
  }

  override async alarm() {
    await this.runtime.alarm();
  }
}
