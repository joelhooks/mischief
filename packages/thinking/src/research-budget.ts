import { defineDoc } from "@earendil-works/pi-durable";
import { Schema } from "effect";

export const MAX_CALLS = 20;

export const ResearchDoc = defineDoc<{
  keys: string[];
  calls?: number;
  admitted?: string[];
  redrive?: { attempt: number; remaining: string[] };
  refusalCalls?: number[];
}>({
  checkpointWhen: () => false,
  fork: "initial",
  history: "latest",
  initial: () => ({ keys: [] }),
  kind: "mischief.research",
  scope: "conversation",
  version: 1,
});

type ResearchState = ReturnType<typeof ResearchDoc.definition.initial>;

export const spendResearchCall = (state: ResearchState) => {
  const calls = state.calls ?? state.keys.length;

  if (calls >= MAX_CALLS) {
    return false;
  }

  state.calls = calls + 1;

  return true;
};

export const spendRefusalCall = (state: ResearchState, task: number) => {
  if (state.refusalCalls?.includes(task) === true) {
    return true;
  }

  if (!spendResearchCall(state)) {
    return false;
  }

  state.refusalCalls ??= [];
  state.refusalCalls.push(task);

  return true;
};

const BudgetExhausted = Schema.TaggedStruct("BudgetExhausted", {
  message: Schema.String,
});

export const budgetExhausted = {
  isError: false,
  text: JSON.stringify(
    BudgetExhausted.make({
      message:
        "This step used all 20 research calls. Stop calling tools and finish with the sources already collected.",
    })
  ),
};
