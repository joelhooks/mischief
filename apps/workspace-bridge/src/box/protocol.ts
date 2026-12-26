import { PeonTemplate } from "@mischief/core";
import { Effect, Schema } from "effect";

import { ProxyModel } from "../protocol.js";
import {
  ArchiveName,
  ArchiveReceiptSchema,
  ExportReceiptSchema,
} from "./archive.js";

export const PeonId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/u)
);

export const RequestId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512)
);

export const Template = Schema.Struct({
  browser: PeonTemplate.fields.browser,
  imageKey: PeonTemplate.fields.imageKey,
  limits: Schema.Struct({
    cpus: Schema.Finite.check(Schema.isGreaterThan(0)),
    memory: Schema.String.check(Schema.isPattern(/^[1-9][0-9]*[bkmg]$/u)),
    pids: Schema.Int.check(Schema.isGreaterThan(0)),
    tmp: Schema.String.check(Schema.isPattern(/^[1-9][0-9]*[bkmg]$/u)).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed("1g"))
    ),
  }),
  model: Schema.Literals(["opus", "sol", ...ProxyModel.literals]),
  system: Schema.optionalKey(Schema.String),
  thinking: Schema.Literals([
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
  ]),
  tools: Schema.Literal("all"),
  warm: Schema.optionalKey(
    Schema.Struct({
      contract: Schema.optionalKey(Schema.String),
      docs: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            path: Schema.String.check(
              Schema.isPattern(
                /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[a-zA-Z0-9_./-]+$/u
              )
            ),
            text: Schema.String,
          })
        )
      ),
    })
  ),
  workspace: Schema.Struct({
    repo: Schema.String.check(
      Schema.isPattern(
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u
      )
    ),
    sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
  }),
});

export const State = Schema.Literals([
  "absent",
  "idle",
  "running",
  "suspended",
  "hibernated",
  "destroyed",
]);

export const Snapshot = Schema.Struct({
  bytes: Schema.Finite,
  path: Schema.String,
  retained: Schema.optionalKey(Schema.Literal(true)),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
});

export const Tombstone = Schema.Struct({
  abandoned: Schema.optionalKey(Schema.Array(Schema.String)),
  ignored: Schema.optionalKey(Schema.Finite),
  bytesFreed: Schema.Finite,
  exportReceipt: Schema.optionalKey(ExportReceiptSchema),
  snapshotKept: Schema.Boolean,
  snapshotWorkSuperseded: Schema.optionalKey(Schema.Boolean),
  snapshotBytes: Schema.optionalKey(Schema.Finite),
  state: Schema.Literal("destroyed"),
});

export const Metadata = Schema.Struct({
  destroying: Schema.optionalKey(
    Schema.Struct({
      abandoned: Schema.Array(Schema.String),
      ignored: Schema.Finite,
      bytesFreed: Schema.Finite,
      disposition: Schema.String,
      requestId: RequestId,
      receiptId: Schema.String,
      retainSnapshot: Schema.Boolean,
      snapshotWorkSuperseded: Schema.optionalKey(Schema.Boolean),
      snapshotBytes: Schema.optionalKey(Schema.Finite),
    })
  ),
  tombstone: Schema.optionalKey(Tombstone),
  archive: Schema.optionalKey(ArchiveReceiptSchema),
  image: Schema.String,
  lastPromptAt: Schema.NullOr(Schema.Finite),
  peonId: PeonId,
  snapshot: Schema.optionalKey(Snapshot),
  state: State,
  template: Template,
});

export const Usage = Schema.Struct({
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  input: Schema.Finite,
  output: Schema.Finite,
  total: Schema.Finite,
});

export const PromptResult = Schema.Struct({
  exit: Schema.Finite,
  model: Schema.String,
  output: Schema.String,
  resumeMs: Schema.Finite,
  thinking: Template.fields.thinking,
  toolCalls: Schema.Array(Schema.String),
  usage: Usage,
  wallMs: Schema.Finite,
});

export const Create = Schema.Struct({
  peonId: PeonId,
  requestId: RequestId,
  template: Template,
});

export const ActionBody = Schema.Struct({
  discardWorkspace: Schema.optionalKey(Schema.Literal(true)),
  landedHead: Schema.optionalKey(Template.fields.workspace.fields.sha),
  newPeonId: Schema.optionalKey(PeonId),
  requestId: Schema.optionalKey(RequestId),
  retained: Schema.optionalKey(Schema.Boolean),
  row: Schema.optionalKey(ArchiveName),
  text: Schema.optionalKey(Schema.String),
});

export const Action = Schema.Struct({
  ...ActionBody.fields,
  action: Schema.Literals([
    "prompt",
    "suspend",
    "resume",
    "hibernate",
    "clone",
    "export",
    "destroy",
  ]),
  peonId: PeonId,
});

export const Result = Schema.StructWithRest(
  Schema.Struct({
    exportReceipt: Schema.optionalKey(ExportReceiptSchema),
    parkExport: Schema.optionalKey(
      Schema.Literals([
        "exported",
        "unchanged",
        "disabled",
        "failed",
        "incomplete",
      ])
    ),
    parkExportFailure: Schema.optionalKey(Schema.Literal("timeout")),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)]
);

export type BoxMetadata = typeof Metadata.Type;

export type BoxTemplate = typeof Template.Type;
