import { Schema } from "effect";

import { NeedsToolRefusal } from "./needs-tool.js";

export const BudgetExhaustedRefusal = Schema.TaggedStruct("BudgetExhausted", {
  limit: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const StepRefusal = Schema.Union([
  NeedsToolRefusal,
  BudgetExhaustedRefusal,
]);

export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  key: Schema.String,
  reason: Schema.String,
  refusal: Schema.optionalKey(StepRefusal),
}) {
  override get message() {
    return `Step ${this.key} failed: ${this.reason}. The run recorded failed:${this.key} in its docs; inspectRun shows where it went next.`;
  }
}

export interface StepCall {
  readonly epoch: number;
  readonly key: string;
  readonly runId: string;
  readonly visit: number;
}
