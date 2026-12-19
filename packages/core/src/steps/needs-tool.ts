import { Schema } from "effect";

export const ResearchToolName = Schema.Literals([
  "web_search",
  "web_fetch",
  "github_search",
  "github_read",
]);

export type ResearchTool = typeof ResearchToolName.Type;

export const NeedsToolRefusal = Schema.TaggedStruct("NeedsTool", {
  tool: ResearchToolName,
});

export class NeedsTool extends Schema.TaggedError<NeedsTool>()("NeedsTool", {
  key: Schema.String,
  tool: ResearchToolName,
}) {
  override get message() {
    return `This think needs ${this.tool} to verify live sources. Grant it in agent.tools and envelope.tools on a host with MISCHIEF_PEON_TOOLS=on, then resubmit the plan.`;
  }
}
