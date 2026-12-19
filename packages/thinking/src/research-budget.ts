import { defineDoc, LiveDoc, ResetEntry } from "@earendil-works/pi-durable";
import type {
  GenerationHooks,
  Harness,
  LiveState,
  TaskId,
} from "@earendil-works/pi-durable";
import { Schema } from "effect";

export const MAX_CALLS = 20;

const MAX_GRACE_CALLS = 2;

export const ResearchDoc = defineDoc<{
  keys: string[];
  calls?: number;
  admitted?: string[];
  redrive?: { attempt: number; remaining: string[] };
  round?: { generation: number; next: number };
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

export type ResearchState = ReturnType<typeof ResearchDoc.definition.initial>;

export const researchBudgetStopped = (state: ResearchState | undefined) =>
  (state?.overrun ?? 0) > MAX_GRACE_CALLS;

export const spendResearchCall = (
  state: ResearchState,
  terminalRefusal = false
) => {
  const calls = state.calls ?? state.keys.length;

  if (calls < MAX_CALLS) {
    state.calls = calls + 1;

    return true;
  }

  if (!terminalRefusal && !researchBudgetStopped(state)) {
    state.overrun = (state.overrun ?? 0) + 1;
  }

  return false;
};

export const takeResearchReplay = (
  state: ResearchState,
  key: string | undefined
) => {
  const remaining = state.redrive?.remaining;
  const index = key === undefined ? -1 : (remaining?.indexOf(key) ?? -1);

  if (remaining === undefined || index === -1) {
    return false;
  }

  remaining.splice(index, 1);

  if ((state.overrun ?? 0) > 0) {
    spendResearchCall(state);
  }

  return true;
};

const advance = (state: ResearchState, generation: TaskId, before: number) => {
  if (state.round?.generation !== generation) {
    state.round = { generation, next: 0 };
  }

  while (state.round.next < before && !researchBudgetStopped(state)) {
    spendResearchCall(state);
    state.round.next += 1;
  }

  return state.round;
};

export const admitResearchSlot = (
  state: ResearchState,
  live: LiveState,
  task: TaskId
) => {
  const generation = live.run?.taskId;
  const index = live.tools?.findIndex((slot) => slot.taskId === task) ?? -1;

  if (generation === undefined || index === -1) {
    throw new Error("The research call has no live ordered tool slot.");
  }

  const round = advance(state, generation, index);

  if (round.next > index) {
    return "recorded";
  }

  if (researchBudgetStopped(state)) {
    return "stopped";
  }

  round.next += 1;

  return "fresh";
};

export const researchBudgetBoundary =
  (current: () => Harness | undefined): GenerationHooks["afterTools"] =>
  // @effect-diagnostics-next-line asyncFunction:off -- Pi Durable generation hooks use Promise callbacks.
  async (_assistant, _results, api, context) => {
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
      const live = await tx.doc(LiveDoc, conversation.id);

      advance(state, api.taskId, live.tools?.length ?? 0);

      return researchBudgetStopped(state);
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
