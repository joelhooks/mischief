import { defineContract } from "@mischief/capability/contract";
import { Schema } from "effect";

import { PlanRefused } from "../plans/validate.js";
import { AlreadyJournaled } from "./already-journaled.js";
import { AnswerProvenanceSchema } from "./answer-provenance.js";
import { AnswerRefused } from "./answer-refused.js";
import { ExtendRefused } from "./extend-refused.js";
import { ReplyRefused } from "./reply-refused.js";
import { RevisionRefused } from "./revision-refused.js";
import {
  DocsSchema,
  EscalateToSchema,
  JudgeModeSchema,
  ReplyLineSchema,
  RevisionReportSchema,
  RunId,
  RunRecordSchema,
  RunReportSchema,
} from "./schema.js";
import { UnknownRun } from "./unknown-run.js";

const runId = RunId.annotate({ description: "Run id, lowercase kebab-case" });

export const submitPlanContract = defineContract("submitPlan", {
  annotations: { idempotent: true, openWorld: true },
  description:
    "Validate a plan and store it as version 1 of a new run with any seed docs. Worker hosts return once stored and drive it from the alarm; the local CLI drives in-process before returning. Poll inspectRun for progress. Submitting an existing run id with the same plan and docs reports that run; a different plan or docs is refused, so use reviseRun to change a run.",
  failure: PlanRefused,
  input: Schema.Struct({
    docs: Schema.optionalKey(
      DocsSchema.annotate({
        description:
          "Seed docs, by name, that judge steps can list in reads; the plan stays the same across runs",
      })
    ),
    escalateTo: Schema.optionalKey(EscalateToSchema),
    judge: Schema.optionalKey(JudgeModeSchema),
    plan: Schema.Json.annotate({ description: "The plan, as JSON" }),
    runId,
  }),
  output: RunReportSchema,
});

export const inspectRunContract = defineContract("inspectRun", {
  annotations: { idempotent: true, readOnly: true },
  description:
    "Report a run's status, current state, documents, and any open question",
  failure: UnknownRun,
  input: Schema.Struct({ runId }),
  output: RunReportSchema,
});

export const readRunContract = defineContract("readRun", {
  annotations: { idempotent: true, readOnly: true },
  description:
    "Read a run's current plan and its whole journal in the order it was written, for viewers that draw the plan's states and what each step recorded",
  failure: UnknownRun,
  input: Schema.Struct({ runId }),
  output: RunRecordSchema,
});

export const pauseRunContract = defineContract("pauseRun", {
  annotations: { idempotent: true },
  description:
    "Ask a run to stop before its next transition; steps already running finish",
  failure: UnknownRun,
  input: Schema.Struct({ runId }),
  output: RunReportSchema,
});

export const resumeRunContract = defineContract("resumeRun", {
  annotations: { idempotent: true, openWorld: true },
  description:
    "Clear a pause and store the run as running from its last checkpoint. Worker hosts return once stored and drive it from the alarm; the local CLI drives in-process before returning. Poll inspectRun for progress.",
  failure: UnknownRun,
  input: Schema.Struct({ runId }),
  output: RunReportSchema,
});

export const abortRunContract = defineContract("abortRun", {
  annotations: { destructive: true, idempotent: true },
  description: "End a run for good; its checkpoint and documents stay readable",
  failure: UnknownRun,
  input: Schema.Struct({
    reason: Schema.optionalKey(Schema.String),
    runId,
    supersededBy: Schema.optionalKey(
      RunId.annotate({
        description:
          "The run replacing this one. Each open ask gets one closing note naming it, so the asked desk stops treating the old ask as live",
      })
    ),
  }),
  output: RunReportSchema,
});

export const answerRunContract = defineContract("answerRun", {
  annotations: { openWorld: true },
  description:
    "Store an answer to the question a run is waiting on with one of its listed options. Include the source of a relayed answer, without its raw text; omission is accepted and logged as missing. Worker hosts return once stored and drive it from the alarm; the local CLI drives in-process before returning. Poll inspectRun for progress.",
  failure: Schema.Union([UnknownRun, AnswerRefused]),
  input: Schema.Struct({
    provenance: Schema.optionalKey(AnswerProvenanceSchema),
    reply: Schema.String.annotate({ description: "One of the listed options" }),
    runId,
  }),
  output: RunReportSchema,
});

export const deliverReplyContract = defineContract("deliverReply", {
  annotations: { openWorld: true },
  description:
    "Store a Rat King reply for the run whose ask sent the message it answers. Worker hosts return once stored; the alarm writes its doc and drives the run on. The local CLI drives in-process before returning. Poll inspectRun for progress. Takes a drained mailbox line as-is; extra fields are ignored.",
  failure: Schema.Union([AlreadyJournaled, ReplyRefused]),
  input: ReplyLineSchema,
  output: RunReportSchema,
});

export const reviseRunContract = defineContract("reviseRun", {
  annotations: { openWorld: true },
  description:
    "Rebuild a run under a revised plan with the same envelope. Steps whose definition and input docs are unchanged reuse their recorded results; the rest run live, an unchanged ask keeps its message and reply, and Joel is asked again only after work changed. Worker hosts return once the revision is stored and drive it from the alarm; the local CLI drives in-process before returning. Poll inspectRun for progress. live and reused preview reuse and the first live step on each path; dryRun previews without touching the run.",
  failure: Schema.Union([UnknownRun, RevisionRefused]),
  input: Schema.Struct({
    dryRun: Schema.Boolean.annotate({
      description:
        "Preview only: report reuse and the first live steps, change nothing",
    }),
    plan: Schema.Json.annotate({ description: "The revised plan, as JSON" }),
    runId,
  }),
  output: RevisionReportSchema,
});

export const extendRunContract = defineContract("extendRun", {
  annotations: { openWorld: true },
  description:
    "Raise a run's maxSteps when it paused at its envelope and store a new plan version. Worker hosts return once stored and drive it from the alarm; the local CLI drives in-process before returning. Poll inspectRun for progress. The owner decides this; nothing a worker sees ever carries the limit.",
  failure: Schema.Union([UnknownRun, ExtendRefused]),
  input: Schema.Struct({
    maxSteps: Schema.Int.check(Schema.isGreaterThan(0)).annotate({
      description: "The new step limit, above the current one",
    }),
    runId,
  }),
  output: RunReportSchema,
});
