import { defineDoc, ResetEntry } from "@earendil-works/pi-durable";
import type { GenerationHooks, Harness } from "@earendil-works/pi-durable";
import { Schema } from "effect";

export const MAX_CALLS = 20;

const MAX_GRACE_CALLS = 2;

export const ResearchDoc = defineDoc<{
  keys: string[];
  calls?: number;
  admitted?: string[];
  redrive?: { attempt: number; remaining: string[] };
  refusalCalls?: number[];
  credited?: number;
  lastRound?: number;
  overrun?: number;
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

export const creditResearchCall = (state: ResearchState) => {
  state.credited = (state.credited ?? 0) + 1;
};

export const spendResearchCall = (state: ResearchState) => {
  const calls = state.calls ?? state.keys.length;

  if (calls >= MAX_CALLS) {
    return false;
  }

  state.calls = calls + 1;
  creditResearchCall(state);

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

export const researchBudgetStopped = (state: ResearchState | undefined) =>
  (state?.overrun ?? 0) > MAX_GRACE_CALLS;

const settleRound = (
  state: ResearchState,
  assistant: number,
  results: number
) => {
  if (state.lastRound !== assistant) {
    const uncredited = Math.max(0, results - (state.credited ?? 0));
    const charged = (state.calls ?? state.keys.length) + uncredited;
    const overrun = Math.max(0, charged - MAX_CALLS);
    state.calls = Math.min(MAX_CALLS, charged);
    state.overrun = Math.min(
      MAX_GRACE_CALLS + 1,
      (state.overrun ?? 0) + overrun
    );
    state.lastRound = assistant;
    state.credited = 0;
  }

  return researchBudgetStopped(state);
};

export const researchBudgetBoundary =
  (current: () => Harness | undefined): GenerationHooks["afterTools"] =>
  // @effect-diagnostics-next-line asyncFunction:off -- Pi Durable generation hooks use Promise callbacks.
  async (assistant, results, api, context) => {
    const conversation = await current()?.conversation(
      api.conversationId,
      context
    );

    if (conversation === undefined) {
      throw new Error(
        "Cannot apply the research budget without the running Pi Durable conversation."
      );
    }

    // @effect-diagnostics-next-line asyncFunction:off -- Pi Durable commits use Promise callbacks.
    const stop = await conversation.commit(async (tx) => {
      const state = await tx.doc(ResearchDoc, conversation.id);

      return settleRound(state, assistant, results.length);
    }, context);

    if (stop) {
      await conversation.submit(
        {
          entry: { head: "self", kind: ResetEntry.kind },
          requestId: "mischief.research-budget-stop",
          type: "write",
        },
        context
      );
    }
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
