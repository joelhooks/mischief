export const questionPlan = {
  defaults: { agent: {} },
  envelope: {
    maxAgents: 1,
    maxDepth: 3,
    maxSteps: 10,
    maxThinking: "low",
    models: ["sol"],
    names: [],
    thresholds: { judge: 0.8 },
  },
  goal: "Wait for an owner answer",
  id: "owner-question",
  machine: {
    id: "owner-question",
    initial: "question",
    states: {
      done: { type: "final" },
      question: {
        meta: { step: { kind: "ask-joel", question: "Finish the plan?" } },
        on: { no: { target: "done" }, yes: { target: "done" } },
      },
    },
  },
};
