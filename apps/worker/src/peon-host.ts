import {
  emptyPeonUsage,
  PeonIndexEntry,
  PeonExportReceipt,
  PeonRefused,
  PeonTemplate,
  peonIdleAlarm,
  peonTransition,
} from "@mischief/core";
import type {
  PeonEvent,
  PeonPromptLog,
  PeonReport,
  PeonTurn,
} from "@mischief/core";
import { Clock, Console, Effect, Equal, Schema, Struct } from "effect";

import { isBoxLinkFault } from "./box-link.js";
import type { BoxLinkFault } from "./box-link.js";
import { isLegacyStaleResume } from "./peon-box.js";
import type { PeonBox } from "./peon-box.js";
import { hashPeonText as hashText } from "./peon-crypto.js";
import {
  BoxLinkWaiting,
  BoxLinkReconcile,
  PeonBoxCloned,
  PeonBoxCreated,
  PeonBoxState,
  PeonBoxTurn,
} from "./peon-state.js";
import type {
  PeonPending,
  PeonRequestReceipt,
  PeonStoredValue,
} from "./peon-state.js";

interface StoredReceipt {
  readonly requestId: string;
  readonly value: typeof PeonRequestReceipt.Type;
  readonly log?: typeof PeonPromptLog.Type | undefined;
}

export interface PeonPersistence {
  readonly load: Effect.Effect<PeonStoredValue | undefined>;
  readonly commit: (
    stored: PeonStoredValue,
    alarm: number | null,
    receipt?: StoredReceipt
  ) => Effect.Effect<void>;
  readonly receipt: (
    requestId: string
  ) => Effect.Effect<typeof PeonRequestReceipt.Type | undefined>;
}

export interface PeonHostOptions {
  readonly storage: PeonPersistence;
  readonly box: PeonBox;
  readonly guardMs: number;
  readonly publish: (
    entry: typeof PeonIndexEntry.Type
  ) => Effect.Effect<void, PeonRefused>;
  readonly reply: (
    to: string,
    messageId: string,
    peonId: string,
    text: string
  ) => Effect.Effect<void, PeonRefused>;
  readonly reserveClone: (
    id: string,
    source: typeof PeonReport.Type,
    requestId: string
  ) => Effect.Effect<void, PeonRefused>;
  readonly clone: (
    id: string,
    source: typeof PeonReport.Type,
    requestId: string
  ) => Effect.Effect<typeof PeonReport.Type, PeonRefused>;
}

interface CommandOptions {
  readonly landedHead?: string | undefined;
  readonly discardWorkspace?: true | undefined;
  readonly text?: string | undefined;
  readonly newPeonId?: string | undefined;
  readonly sender?: string | undefined;
  readonly mail?: boolean;
  readonly defer?: boolean;
}

type DriveSource = "alarm" | "foreground";

const maxFailedDrives = 6;

const retryGuardMultiples = 4;

const linkAlarmMs = 10 * 60_000;

const linkMaxDelayMs = 60_000;

const failure = (reason: string) => new PeonRefused({ reason });

const idleSuspendId = (idleAt: number) => `idle/${idleAt}/suspend`;

const concurrentCall = () =>
  failure(
    "This peon is already handling a call; a concurrent turn would race its workspace. Use inspectPeon and retry the same requestId when it finishes."
  );

const httpFailureDetails = ({ httpStatus, managerCode }: PeonRefused) => {
  if (httpStatus === undefined) {
    return {};
  }

  return managerCode === undefined
    ? { httpStatus }
    : { httpStatus, managerCode };
};

const loggedRefusalCode = (refusal: PeonRefused | undefined) => {
  if (refusal === undefined) {
    return null;
  }

  return refusal.code === "BoxSpawnRejected"
    ? "uncoded"
    : (refusal.managerCode ?? refusal.code ?? "uncoded");
};

const redriveOutcome = (refusal?: PeonRefused) => {
  if (refusal === undefined) {
    return "succeeded";
  }

  return isBoxLinkFault(refusal) && refusal.linkFailure !== "rejected"
    ? refusal.linkFailure
    : "refused";
};

const signedState = (
  signed: boolean | undefined,
  state: (typeof PeonReport.Type)["state"]
) => (signed === true ? { previousState: state } : {});

const logRedrive = (
  peonId: string,
  pending: typeof PeonPending.Type,
  refusal?: PeonRefused
) =>
  Console.log(
    JSON.stringify({
      attempt:
        (pending.linkWait?._tag === "lost"
          ? pending.linkWait.attempts
          : (pending.failures ?? 0)) + 1,
      code: loggedRefusalCode(refusal),
      event: "peon_alarm_redrive",
      httpStatus: refusal?.httpStatus ?? null,
      op: pending.kind,
      outcome: redriveOutcome(refusal),
      peonId,
      requestId: pending.requestId,
    })
  );

const replayReceipt = (
  receipt: typeof PeonRequestReceipt.Type | undefined,
  inputHash: string,
  requestId: string
) => {
  if (receipt === undefined) {
    return Effect.succeed(undefined);
  }

  if (receipt.hash !== inputHash) {
    return Effect.fail(
      failure(
        `requestId ${requestId} already recorded different input; reusing it would conceal changed work. Use a new requestId for a new operation.`
      )
    );
  }

  if ("retryable" in receipt) {
    return Effect.succeed(undefined);
  }

  return receipt.refusal === undefined
    ? Effect.succeed(receipt.report)
    : Effect.fail(new PeonRefused(receipt.refusal));
};

const reportWithPending = (
  stored: PeonStoredValue
): typeof PeonReport.Type => ({
  ...stored.report,
  pending:
    stored.pending === null
      ? null
      : { kind: stored.pending.kind, requestId: stored.pending.requestId },
});

const deferredRetryReport = (stored: PeonStoredValue) =>
  stored.pending?.linkWait?._tag === "held"
    ? reportWithPending(stored)
    : stored.report;

const reportWithMeasurements = (
  report: typeof PeonReport.Type,
  measured: typeof PeonBoxState.Type
): typeof PeonReport.Type => {
  const measuredReport = { ...report, bytes: measured.bytes };

  if (measured.processes === undefined) {
    delete measuredReport.processes;
  } else {
    measuredReport.processes = measured.processes;
  }

  return measuredReport;
};

const idleAlarm = (stored: PeonStoredValue) => {
  const terminalKind = stored.report.terminalFault?.kind;

  if (
    terminalKind === "spawn" ||
    terminalKind === "suspend" ||
    terminalKind === "hibernate"
  ) {
    return null;
  }

  return peonIdleAlarm(
    stored.report.state,
    stored.idleAt,
    stored.report.resolvedTemplate
  );
};

const indexOf = Schema.decodeUnknownSync(PeonIndexEntry);

const freezeSpawnModel = (template: typeof PeonTemplate.Type) => {
  switch (template.model) {
    case "opus": {
      return { ...template, model: "claude-opus-5-6" };
    }

    case "sol": {
      return { ...template, model: "gpt-6.2-sol" };
    }

    case "astra": {
      return { ...template, model: "gpt-6.3-astra" };
    }

    default: {
      return template;
    }
  }
};

const changedSpawnFields = (
  stored: typeof PeonTemplate.Type,
  requested: typeof PeonTemplate.Type
) => {
  if (stored.model === "opus" || stored.model === "sol") {
    const legacy = stored.model === "opus" ? "claude-opus-5-5" : "gpt-6.1-sol";

    return requested.model === stored.model || requested.model === legacy
      ? []
      : ["model"];
  }

  const retry = freezeSpawnModel(requested);

  return Struct.keys(PeonTemplate.fields).filter(
    (field) => !Equal.equals(stored[field], retry[field])
  );
};

const acknowledgedStates = {
  destroy: "destroyed",
  hibernate: "hibernated",
  resume: "idle",
  suspend: "suspended",
} as const;

const addUsage = (
  left: (typeof PeonReport.Type)["usage"],
  right: (typeof PeonReport.Type)["usage"]
) => ({
  cacheRead: left.cacheRead + right.cacheRead,
  cacheWrite: left.cacheWrite + right.cacheWrite,
  input: left.input + right.input,
  output: left.output + right.output,
  total: left.total + right.total,
});

const peonAtTarget = (
  kind: (typeof PeonPending.Type)["kind"],
  state: (typeof PeonReport.Type)["state"]
) => {
  if (kind === "suspend") {
    return state === "suspended" || state === "hibernated";
  }

  return (
    (kind === "resume" && state === "idle") ||
    (kind === "hibernate" && state === "hibernated")
  );
};

export const assertPeonSpawnable = (template: typeof PeonTemplate.Type) => {
  if (template.restriction === "read-only") {
    return Effect.fail(
      failure(
        "The read-only template cannot be isolated by the full-tool box in slice 1; use a Mischief workspace think instead of spawnPeon."
      )
    );
  }

  if (
    ![
      "opus",
      "sol",
      "astra",
      "gpt-6.1-sol",
      "gpt-6.2-sol",
      "gpt-6.3-astra",
      "claude-opus-5-5",
      "claude-opus-5-6",
    ].includes(template.model)
  ) {
    return Effect.fail(
      failure(
        `Model ${template.model} is not in the box map; silently substituting would run the wrong model. Use opus, sol, astra, gpt-6.1-sol, gpt-6.2-sol, gpt-6.3-astra, claude-opus-5-5 or claude-opus-5-6 in spawnPeon overrides.`
      )
    );
  }

  if ((template.imageKey === "browser") !== (template.browser !== undefined)) {
    return Effect.fail(
      failure(
        "Browser boxes need a nonempty list of exact test hostnames. Set overrides.browser.hosts when spawning browser@1; omit overrides.browser for other templates."
      )
    );
  }

  if (template.workspace === undefined) {
    return Effect.fail(
      failure(
        "The template has no pinned workspace; cloning an unpinned repository would run unreviewed code. Pass overrides.workspace with owner/repo and a 40-hex sha to spawnPeon."
      )
    );
  }

  return Effect.void;
};

export const peonHost = ({
  storage,
  box,
  publish,
  clone,
  reserveClone,
  reply,
  guardMs,
}: PeonHostOptions) => {
  const requirePeon = storage.load.pipe(
    Effect.flatMap((stored) =>
      stored === undefined
        ? Effect.fail(
            failure(
              "Unknown peon. Call spawnPeon before promptPeon; listPeons shows live ids."
            )
          )
        : Effect.succeed(stored)
    )
  );

  const commit = Effect.fn("Peon.commit")(function* commit(
    stored: PeonStoredValue,
    receipt?: StoredReceipt
  ) {
    const now = yield* Clock.currentTimeMillis;

    if (stored.pending === null) {
      return yield* storage.commit(stored, idleAlarm(stored), receipt);
    }

    const at =
      stored.pending.linkWait?._tag === "held"
        ? null
        : (stored.pending.retryAt ?? now + guardMs);

    return yield* storage.commit(stored, at, receipt);
  });

  const move = Effect.fn("Peon.transition")(function* move(
    stored: PeonStoredValue,
    event: typeof PeonEvent.Type
  ) {
    const state = peonTransition(stored.report.state, event);

    if (
      state === stored.report.state &&
      event !== "CLONE" &&
      event !== "BOX_LOST"
    ) {
      return yield* failure(
        `Peon ${stored.report.peonId} cannot accept ${event} while ${stored.report.state}; changing state would lose in-flight work. Use inspectPeon, then resumePeon for a sleeping box or wait for its pending turn.`
      );
    }

    const now = yield* Clock.currentTimeMillis;
    const report = { ...stored.report, state, updatedAt: now };

    if (state === "destroyed") {
      report.destroyedAt = now;
    }

    return { ...stored, report };
  });

  const prepare = Effect.fn("Peon.prepare")(function* prepare(
    current: PeonStoredValue,
    pending: typeof PeonPending.Type
  ) {
    let stored = current;

    if (
      (pending.kind === "spawn" || pending.kind === "resume") &&
      stored.report.state === "suspended"
    ) {
      stored = yield* move(stored, "RESUME");
      yield* commit(stored);
    }

    if (pending.kind === "hibernate" && stored.report.state === "suspended") {
      stored = yield* move(stored, "HIBERNATE");
      yield* commit(stored);
    }

    if (pending.kind === "prompt" && stored.report.state !== "running") {
      if (stored.report.state !== "attaching") {
        stored = yield* move(stored, "RESUME");
        yield* commit(stored);
      }

      yield* publish(indexOf(stored.report));

      stored = yield* move(stored, "TURN_DONE");
      stored = yield* move(stored, "PROMPT");
      yield* commit(stored);
    }

    return stored;
  });

  const perform = Effect.fn("Peon.perform")(function* perform(
    stored: PeonStoredValue,
    pending: typeof PeonPending.Type
  ) {
    const id = stored.report.peonId;
    let next = stored;
    let turn: typeof PeonTurn.Type | undefined;
    let clonedReport: typeof PeonReport.Type | undefined;

    switch (pending.kind) {
      case "spawn": {
        const resolved = stored.report.resolvedTemplate;

        const template = {
          browser: resolved.browser,
          imageKey: resolved.imageKey,
          limits: resolved.limits,
          model: resolved.model,
          system: resolved.system,
          thinking: resolved.thinking,
          tools: resolved.tools,
          warm: resolved.warm,
          workspace: resolved.workspace,
        };

        yield* box.call(
          id,
          "spawn",
          { peonId: id, requestId: pending.boxRequestId, template },
          PeonBoxCreated
        );
        next = yield* move(stored, "TURN_DONE");
        break;
      }

      case "prompt": {
        turn = yield* box.call(
          id,
          "prompt",
          { requestId: pending.boxRequestId, text: pending.text ?? "" },
          PeonBoxTurn
        );
        next = yield* move(stored, "TURN_DONE");
        next = {
          ...next,
          lastTurnId: pending.requestId,
          report: {
            ...next.report,
            lastTurn: turn,
            usage: addUsage(next.report.usage, turn.usage),
          },
        };
        break;
      }

      case "clone": {
        if (pending.newPeonId === undefined) {
          return yield* failure(
            "Stored clone has no target id. Inspect the peon checkpoint before retrying clonePeon."
          );
        }

        yield* reserveClone(
          pending.newPeonId,
          stored.report,
          pending.requestId
        ).pipe(
          Effect.catchTag("PeonRefused", (refusal) =>
            commit({ ...stored, pending: null }).pipe(
              Effect.andThen(Effect.fail(refusal))
            )
          )
        );

        yield* box.call(
          id,
          "clone",
          { newPeonId: pending.newPeonId, requestId: pending.boxRequestId },
          PeonBoxCloned
        );
        clonedReport = yield* clone(
          pending.newPeonId,
          stored.report,
          pending.requestId
        );
        break;
      }

      case "destroy":
      case "hibernate":
      case "resume":
      case "suspend": {
        const result = yield* box.call(
          id,
          pending.kind,
          {
            requestId: pending.boxRequestId,
            landedHead: pending.landedHead,
            discardWorkspace: pending.discardWorkspace,
          },
          Schema.Struct({
            state: Schema.Literal(acknowledgedStates[pending.kind]),
            exportReceipt: Schema.optionalKey(PeonExportReceipt),
          })
        );

        if (pending.kind === "resume") {
          next = yield* move(stored, "TURN_DONE");
        } else if (pending.kind === "destroy") {
          next = yield* move(
            result.exportReceipt === undefined
              ? stored
              : {
                  ...stored,
                  report: {
                    ...stored.report,
                    exportReceipt: result.exportReceipt,
                  },
                },
            "DESTROY"
          );
        }

        break;
      }

      default: {
        return yield* Effect.die(
          "The stored peon operation is unknown; refusing an unvalidated box effect. Decode the checkpoint with PeonStored before resuming."
        );
      }
    }

    const measured = yield* box
      .call(id, "inspect", undefined, PeonBoxState)
      .pipe(
        Effect.catchIf(
          (fault) => isBoxLinkFault(fault) && fault.linkFailure === "lost",
          () => Effect.undefined
        ),
        Effect.mapError((fault) =>
          isBoxLinkFault(fault) && fault.linkFailure === "rejected"
            ? Object.assign(fault, { boxEffectAcknowledged: true })
            : fault
        )
      );

    if (measured !== undefined) {
      next = {
        ...next,
        report: reportWithMeasurements(next.report, measured),
      };
    }

    return { clonedReport, stored: next, turn };
  });

  const drive = Effect.fn("Peon.drive")(function* drive(
    current: PeonStoredValue
  ): Effect.fn.Return<typeof PeonReport.Type, PeonRefused> {
    const { pending } = current;

    if (pending === null) {
      yield* publish(indexOf(current.report));
      yield* commit(current);

      return current.report;
    }

    const prepared = yield* prepare(current, pending);

    yield* publish(indexOf(prepared.report));

    const performed = yield* perform(prepared, pending);
    const now = yield* Clock.currentTimeMillis;
    const { stored } = performed;

    const finished: PeonStoredValue = {
      ...stored,
      idleAt: stored.report.state === "idle" ? now : stored.idleAt,
      pending: null,
      report: { ...stored.report, fault: null, updatedAt: now },
    };

    yield* publish(indexOf(finished.report));
    const { turn } = performed;

    if (
      pending.mail === true &&
      pending.sender !== undefined &&
      turn !== undefined
    ) {
      yield* reply(
        pending.sender,
        pending.requestId,
        finished.report.peonId,
        turn.output
      );
    }

    const report = performed.clonedReport ?? finished.report;

    const log =
      turn === undefined
        ? undefined
        : {
            requestId: pending.requestId,
            sender: pending.sender,
            textHash: pending.textHash ?? "",
            usage: turn.usage,
            wallMs: turn.wallMs,
          };

    yield* commit(finished, {
      log,
      requestId: pending.requestId,
      value: { hash: pending.inputHash, report },
    });

    return report;
  });

  const settleStaleResume = Effect.fn("Peon.settleStaleResume")(
    function* settleStaleResume(
      stored: PeonStoredValue,
      pending: typeof PeonPending.Type,
      settledBy: "drive" | "inspect",
      reason: string
    ) {
      const report = {
        ...stored.report,
        fault: null,
        lastSettled: {
          at: yield* Clock.currentTimeMillis,
          code: "BoxNetworkStale",
          kind: "resume",
          requestId: pending.requestId,
          settledBy,
        } as const,
      };

      const settled = { ...stored, pending: null, report };

      yield* commit(settled, {
        requestId: pending.requestId,
        value: {
          hash: pending.inputHash,
          refusal: { code: "BoxNetworkStale", reason },
          report,
        },
      });

      return settled;
    }
  );

  const stopRetry = Effect.fn("Peon.stopRetry")(function* stopRetry(
    stored: PeonStoredValue,
    pending: typeof PeonPending.Type,
    observed: (typeof PeonReport.Type)["state"],
    fault: PeonRefused,
    attempts: number
  ) {
    const code =
      fault.code === "BoxSpawnRejected" ? "BoxSpawnRejected" : "RetryExhausted";

    const reason =
      code === "BoxSpawnRejected"
        ? `${code}: ${fault.reason}`
        : `${code}: Peon ${stored.report.peonId} stopped retrying ${pending.kind} ${pending.requestId} after ${attempts} failed drives. Last failure: ${fault.reason} Inspect the box before submitting a new operation.`;

    const details = httpFailureDetails(fault);
    const refusal = { code, reason, ...details } as const;

    const report: typeof PeonReport.Type = {
      ...stored.report,
      fault: reason,
      state:
        code === "BoxSpawnRejected"
          ? peonTransition(observed, "BOX_LOST")
          : observed,
      terminalFault: {
        attempts,
        code,
        kind: pending.kind,
        requestId: pending.requestId,
        ...details,
      },
      updatedAt: yield* Clock.currentTimeMillis,
    };

    yield* commit(
      { ...stored, pending: null, report },
      {
        requestId: pending.requestId,
        value:
          code === "BoxSpawnRejected"
            ? { hash: pending.inputHash, refusal, report }
            : { hash: pending.inputHash, retryable: true },
      }
    );
    yield* publish(indexOf(report));

    return new PeonRefused(refusal);
  });

  const parkFault = Effect.fn("Peon.parkFault")(function* parkFault(
    stored: PeonStoredValue,
    pending: typeof PeonPending.Type,
    fault: PeonRefused,
    attempts: number
  ) {
    const refused = fault.code !== undefined;

    const staleResume =
      pending.kind === "resume" && fault.code === "BoxNetworkStale";

    const promptFinished =
      fault.code === "PromptFailed" &&
      pending.kind === "prompt" &&
      stored.report.state === "running";

    const reportedState =
      promptFinished ||
      fault.code === "BoxCapacity" ||
      fault.code === "BoxBuildRefused" ||
      fault.code === "BoxImageMissing"
        ? fault.boxState
        : undefined;

    const observed =
      reportedState ?? (promptFinished ? "idle" : stored.report.state);

    const state =
      (refused && !staleResume) || observed === "destroyed"
        ? observed
        : peonTransition(observed, "BOX_LOST");

    const updatedAt = promptFinished
      ? yield* Clock.currentTimeMillis
      : stored.report.updatedAt;

    const faulted = {
      ...stored,
      idleAt: promptFinished ? updatedAt : stored.idleAt,
      pending: refused
        ? null
        : {
            ...pending,
            failures: attempts,
            retryAt:
              (yield* Clock.currentTimeMillis) +
              guardMs * Math.min(retryGuardMultiples, 2 ** (attempts - 1)),
          },
      report: {
        ...stored.report,
        fault: staleResume ? null : fault.reason,
        state,
        updatedAt,
      },
    };

    yield* staleResume
      ? settleStaleResume(faulted, pending, "drive", fault.reason)
      : commit(faulted);

    if (state !== "destroyed") {
      yield* publish(indexOf(faulted.report));
    }

    return fault;
  });

  const parkLink = Effect.fn("Peon.parkLink")(function* parkLink(
    stored: PeonStoredValue,
    pending: typeof PeonPending.Type,
    fault: BoxLinkFault,
    previouslyDispatched: boolean
  ) {
    const report = { ...stored.report, fault: fault.reason };

    if (fault.linkFailure === "lost" && pending.linkWait?._tag !== "held") {
      const now = yield* Clock.currentTimeMillis;
      const since = pending.linkWait?.since ?? now;
      const attempts = (pending.linkWait?.attempts ?? 0) + 1;
      const alarmed = now - since >= linkAlarmMs;

      const delay = Math.min(
        linkMaxDelayMs,
        guardMs * 2 ** Math.min(attempts - 1, 16)
      );

      if (alarmed && pending.linkWait?.alarmed !== true) {
        yield* Console.log(
          JSON.stringify({
            event: "peon_box_link_unavailable",
            peonId: report.peonId,
            requestId: pending.requestId,
            attempts,
            since,
          })
        );
      }

      yield* commit({
        ...stored,
        report,
        pending: {
          ...pending,
          retryAt: now + delay,
          linkWait: BoxLinkWaiting.make({ since, alarmed, attempts }),
        },
      });
    } else if (
      fault.linkFailure === "rejected" &&
      !previouslyDispatched &&
      !("boxEffectAcknowledged" in fault) &&
      pending.linkWait === undefined
    ) {
      const rejected = {
        ...report,
        state: pending.previousState ?? report.state,
      };

      yield* commit(
        { ...stored, report: rejected, pending: null },
        {
          requestId: pending.requestId,
          value: {
            hash: pending.inputHash,
            refusal: { reason: fault.reason, ...httpFailureDetails(fault) },
            report: rejected,
          },
        }
      );
      yield* publish(indexOf(rejected));
    } else {
      yield* commit({
        ...stored,
        report,
        pending: { ...pending, linkWait: BoxLinkReconcile.make({}) },
      });
    }

    return fault;
  });

  const recordFault = Effect.fn("Peon.recordFault")(function* recordFault(
    beforeDrive: PeonStoredValue,
    fault: PeonRefused,
    previouslyDispatched: boolean
  ) {
    const stored = yield* requirePeon;
    const { pending } = stored;

    if (pending === null) {
      return fault;
    }

    if (isBoxLinkFault(fault)) {
      return yield* parkLink(stored, pending, fault, previouslyDispatched);
    }

    const attempts = (pending.failures ?? 0) + 1;

    if (
      fault.code === "BoxSpawnRejected" ||
      (fault.code === undefined && attempts >= maxFailedDrives)
    ) {
      return yield* stopRetry(
        stored,
        pending,
        fault.boxState ?? beforeDrive.report.state,
        fault,
        attempts
      );
    }

    return yield* parkFault(stored, pending, fault, attempts);
  });

  const recover = Effect.fn("Peon.recover")(function* recover(
    source: DriveSource = "foreground"
  ) {
    const fromAlarm = source === "alarm";
    let current = yield* requirePeon;
    const { pending } = current;

    if (pending === null) {
      return yield* drive(current);
    }

    if (pending.linkWait?._tag === "held") {
      yield* commit(current);

      return reportWithPending(current);
    }

    if (pending.retryAt !== undefined) {
      if (
        (fromAlarm || pending.linkWait?._tag === "lost") &&
        (yield* Clock.currentTimeMillis) < pending.retryAt
      ) {
        yield* commit(current);

        return reportWithPending(current);
      }

      const driving = { ...pending };
      delete driving.retryAt;
      current = { ...current, pending: driving };
      yield* commit(current);
    }

    const previouslyDispatched = pending.linkDispatched === true;

    if (
      box.signed === true &&
      !previouslyDispatched &&
      current.pending !== null
    ) {
      current = {
        ...current,
        pending: { ...current.pending, linkDispatched: true },
      };
      yield* commit(current);
    }

    return yield* drive(current).pipe(
      Effect.matchEffect({
        onFailure: (fault) =>
          Effect.gen(function* failedDrive() {
            if (fromAlarm) {
              yield* logRedrive(current.report.peonId, pending, fault);
            }

            const refusal = yield* recordFault(
              current,
              fault,
              previouslyDispatched
            );

            return fromAlarm ||
              (isBoxLinkFault(refusal) && refusal.linkFailure !== "rejected")
              ? reportWithPending(yield* requirePeon)
              : yield* refusal;
          }),
        onSuccess: (report) =>
          fromAlarm
            ? logRedrive(current.report.peonId, pending).pipe(Effect.as(report))
            : Effect.succeed(report),
      })
    );
  });

  const conflict = Effect.fn("Peon.conflict")(function* conflict(
    stored: PeonStoredValue,
    kind: (typeof PeonPending.Type)["kind"]
  ) {
    const { pending, report } = stored;

    if (pending === null) {
      return yield* concurrentCall();
    }

    if (
      kind === "prompt" &&
      pending.kind === "suspend" &&
      pending.sender === undefined &&
      pending.requestId === idleSuspendId(stored.idleAt)
    ) {
      const now = yield* Clock.currentTimeMillis;

      const retryAt =
        pending.retryAt !== undefined && pending.retryAt > now
          ? pending.retryAt
          : now + guardMs;

      return yield* new PeonRefused({
        code: "IdleSuspendPending",
        reason: `Peon ${report.peonId} is suspending after inactivity. The prompt was not queued. Retry promptPeon with the same requestId at ${retryAt} (Unix milliseconds) or once inspectPeon shows no pending operation.`,
        retryAt,
      });
    }

    return yield* failure(
      `Peon ${report.peonId} already has pending ${pending.kind}; a second call would race its workspace. Use inspectPeon and retry after that request completes, or destroyPeon after a recorded box fault.`
    );
  });

  const begin = Effect.fn("Peon.begin")(function* begin(
    kind: (typeof PeonPending.Type)["kind"],
    requestId: string,
    event: typeof PeonEvent.Type,
    options: CommandOptions = {}
  ) {
    const inputHash = yield* hashText(
      JSON.stringify({
        kind,
        newPeonId: options.newPeonId,
        text: options.text,
        landedHead: options.landedHead,
        discardWorkspace: options.discardWorkspace,
      })
    );

    const replayed = yield* replayReceipt(
      yield* storage.receipt(requestId),
      inputHash,
      requestId
    );

    if (replayed !== undefined) {
      return replayed;
    }

    let stored = yield* requirePeon;

    if (stored.pending !== null) {
      if (
        stored.pending.requestId === requestId &&
        stored.pending.inputHash === inputHash
      ) {
        return options.defer === true
          ? deferredRetryReport(stored)
          : yield* recover();
      }

      if (
        stored.pending.linkWait !== undefined ||
        kind !== "destroy" ||
        stored.report.fault === null
      ) {
        return yield* conflict(stored, kind);
      }

      stored = { ...stored, pending: null };
    }

    const report = { ...stored.report };
    delete report.lastSettled;
    delete report.terminalFault;
    stored = { ...stored, report };

    if (peonAtTarget(kind, stored.report.state)) {
      yield* storage.commit(
        stored,
        peonIdleAlarm(
          stored.report.state,
          stored.idleAt,
          stored.report.resolvedTemplate
        ),
        { requestId, value: { hash: inputHash, report: stored.report } }
      );

      return stored.report;
    }

    if (
      kind === "destroy" &&
      (options.landedHead === undefined) === (options.discardWorkspace !== true)
    ) {
      return yield* failure(
        "Supply exactly one landedHead or discardWorkspace: true before destroyPeon."
      );
    }

    const pending: typeof PeonPending.Type = {
      landedHead: options.landedHead,
      discardWorkspace: options.discardWorkspace,
      boxRequestId: yield* hashText(
        JSON.stringify([stored.report.peonId, kind, requestId, "main"])
      ),
      inputHash,
      kind,
      mail: options.mail ?? false,
      newPeonId: options.newPeonId,
      ...signedState(box.signed, stored.report.state),
      requestId,
      resumeRequestId: yield* hashText(
        JSON.stringify([stored.report.peonId, kind, requestId, "resume"])
      ),
      sender: options.sender,
      text: options.text,
      textHash:
        options.text === undefined ? undefined : yield* hashText(options.text),
    };

    const sleeping =
      stored.report.state === "suspended" ||
      stored.report.state === "hibernated";

    const next =
      kind === "prompt" && sleeping ? stored : yield* move(stored, event);

    const checkpoint = kind === "destroy" ? stored : next;

    yield* commit({ ...checkpoint, pending });

    return options.defer === true ? checkpoint.report : yield* recover();
  });

  return {
    command: begin,
    busy: (prompt: boolean) =>
      prompt
        ? requirePeon.pipe(
            Effect.flatMap((stored) => conflict(stored, "prompt"))
          )
        : Effect.fail(concurrentCall()),
    idle: Effect.fn("Peon.idle")(function* idle(
      source: DriveSource = "foreground"
    ) {
      const stored = yield* requirePeon;

      if (stored.pending !== null) {
        return yield* recover(source);
      }

      const now = yield* Clock.currentTimeMillis;
      const at = idleAlarm(stored);

      if (at !== null && at <= now) {
        return yield* stored.report.state === "idle"
          ? begin("suspend", idleSuspendId(stored.idleAt), "IDLE_TIMEOUT")
          : begin("hibernate", `idle/${stored.idleAt}/hibernate`, "HIBERNATE");
      }

      yield* publish(indexOf(stored.report));
      yield* commit(stored);

      return stored.report;
    }),
    initialize: Effect.fn("Peon.initialize")(function* initialize(
      entry: typeof PeonIndexEntry.Type,
      template: typeof PeonTemplate.Type,
      cloned: boolean
    ) {
      const existing = yield* storage.load;

      if (existing !== undefined) {
        if (existing.report.owner !== entry.owner) {
          return yield* failure(
            "Peon owner differs from its registry reservation; refusing to expose another caller's workspace. Use a fresh peonId with spawnPeon."
          );
        }

        if (!cloned) {
          const changed = changedSpawnFields(
            existing.report.resolvedTemplate,
            template
          );

          if (changed.length > 0) {
            return yield* failure(
              `Peon ${entry.peonId} already recorded different spawn input for ${changed.join(", ")}. Retry with the original template and overrides, or call spawnPeon with a fresh peonId.`
            );
          }
        }

        const requestId = `spawn/${entry.peonId}`;
        const receipt = yield* storage.receipt(requestId);

        if (
          receipt !== undefined &&
          "refusal" in receipt &&
          receipt.refusal !== undefined
        ) {
          return yield* new PeonRefused(receipt.refusal);
        }

        if (existing.pending === null) {
          const { state } = existing.report;

          if (
            (state === "spawned" || state === "suspended") &&
            receipt !== undefined &&
            "retryable" in receipt
          ) {
            return yield* begin(
              "spawn",
              requestId,
              state === "spawned" ? "SPAWN" : "RESUME"
            );
          }

          if (state === "spawned") {
            return yield* begin("spawn", requestId, "SPAWN");
          }
        }

        return yield* recover();
      }

      yield* assertPeonSpawnable(template);
      const now = yield* Clock.currentTimeMillis;

      const initial: PeonStoredValue = {
        idleAt: now,
        pending: null,
        report: {
          ...entry,
          bytes: null,
          fault: null,
          lastTurn: null,
          resolvedTemplate: cloned ? template : freezeSpawnModel(template),
          state: "spawned",
          usage: emptyPeonUsage,
        },
      };

      if (cloned) {
        const state = yield* move(initial, "CLONE");

        const measured = yield* box.call(
          entry.peonId,
          "inspect",
          undefined,
          PeonBoxState
        );

        const suspended = {
          ...state,
          report: reportWithMeasurements(state.report, measured),
        };

        yield* commit(suspended);
        yield* publish(indexOf(suspended.report));

        return suspended.report;
      }

      const attaching = yield* move(initial, "SPAWN");
      const requestId = `spawn/${entry.peonId}`;

      const pending: typeof PeonPending.Type = {
        landedHead: undefined,
        discardWorkspace: undefined,
        boxRequestId: yield* hashText(
          JSON.stringify([entry.peonId, "spawn", requestId, "main"])
        ),
        inputHash: yield* hashText(JSON.stringify({ kind: "spawn" })),
        kind: "spawn",
        ...signedState(box.signed, "spawned"),
        requestId,
        resumeRequestId: yield* hashText(
          JSON.stringify([entry.peonId, "spawn", requestId, "resume"])
        ),
      };

      yield* commit({ ...attaching, pending });

      return yield* recover();
    }),
    inspect: Effect.gen(function* inspect() {
      const stored = yield* requirePeon;

      const measured = yield* box
        .call(stored.report.peonId, "inspect", undefined, PeonBoxState)
        .pipe(Effect.orElseSucceed(() => null));

      if (measured === null) {
        return reportWithPending(stored);
      }

      const report = reportWithMeasurements(stored.report, measured);
      const { pending } = stored;

      if (pending?.linkDispatched === true) {
        return reportWithPending({ ...stored, report });
      }

      if (
        pending?.kind === "resume" &&
        report.state === "suspended" &&
        measured.state === "suspended" &&
        isLegacyStaleResume(report.peonId, report.fault)
      ) {
        const settled = yield* settleStaleResume(
          { ...stored, report },
          pending,
          "inspect",
          `Box ${report.peonId} resume returned HTTP 409 (BoxNetworkStale). Recreate the browser box or use destroyPeon before retrying.`
        );

        return reportWithPending(settled);
      }

      if (pending?.kind !== "suspend" || measured.state !== "suspended") {
        return reportWithPending({ ...stored, report });
      }

      const updatedAt = yield* Clock.currentTimeMillis;

      const finished: PeonStoredValue = {
        ...stored,
        pending: null,
        report: { ...report, fault: null, state: "suspended", updatedAt },
      };

      yield* publish(indexOf(finished.report));
      yield* commit(finished, {
        requestId: pending.requestId,
        value: { hash: pending.inputHash, report: finished.report },
      });

      return reportWithPending(finished);
    }).pipe(Effect.withSpan("Peon.inspect")),
    inspectStored: requirePeon.pipe(Effect.map(reportWithPending)),
  };
};
