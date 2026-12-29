import { isIPv4 } from "node:net";

import type { BridgeFailure } from "@mischief/model-bridge/bridge-failure";
import { Console, Effect, Predicate } from "effect";

import { ipv4Peer } from "./box/live-owner.js";
import type { ModelBodySchema } from "./model-spend.js";
import { isList, modelNames, searchFields } from "./named-models.js";
import type { BodyValue } from "./named-models.js";

const KNOWN_TOOLS = new Set([
  "advisor",
  "apply_patch",
  "bash",
  "browser_toolset",
  "code_execution",
  "code_interpreter",
  "computer",
  "computer_toolset",
  "computer_use_preview",
  "custom",
  "file_search",
  "function",
  "image_generation",
  "local_shell",
  "mcp",
  "mcp_toolset",
  "memory",
  "namespace",
  "programmatic_tool_calling",
  "shell",
  "text_editor",
  "tool_search",
  "tool_search_tool_bm25",
  "tool_search_tool_regex",
  "web_fetch",
  "web_search",
  "web_search_preview",
]);

const VERSION = /_(?:\d{8}|\d{4}_\d{2}_\d{2})$/u;

export type RefusalReason =
  | "background"
  | "body"
  | "box unknown"
  | "browser tools"
  | "busy"
  | "fallbacks"
  | "manager"
  | "model"
  | "nesting"
  | "output limit"
  | "path"
  | "route"
  | "second model"
  | "spend";

export interface ModelRequestLog {
  readonly body?: typeof ModelBodySchema.Type;
  readonly models?: readonly string[];
  readonly peer: string;
  readonly peonId?: string | undefined;
  readonly refused?: RefusalReason | undefined;
  readonly route?: string;
}

const toolTypeOf = (tool: BodyValue) => {
  const type = Predicate.isObject(tool) ? tool.type : null;

  if (type === undefined) {
    return "untyped";
  }

  const family = Predicate.isString(type) ? type.replace(VERSION, "") : "";

  return KNOWN_TOOLS.has(family) ? family : "other";
};

const toolsIn = (
  holder: typeof ModelBodySchema.Type,
  key: string,
  child: BodyValue
) => {
  if (key === "tools" && isList(child)) {
    return child;
  }

  return key === "definition" && holder.type === "tool_definition"
    ? [child]
    : [];
};

const surveyOf = (
  {
    model: _model,
    tool_choice: _choice,
    type: _type,
    ...body
  }: typeof ModelBodySchema.Type,
  approved: readonly string[]
) => {
  const tools = new Map<string, number>();
  const named = new Set<string>();

  searchFields(body, (holder, key, child) => {
    for (const tool of toolsIn(holder, key, child)) {
      const type = toolTypeOf(tool);
      tools.set(type, (tools.get(type) ?? 0) + 1);
    }

    for (const model of modelNames(key, child)) {
      if (approved.includes(model)) {
        named.add(model);
      }
    }

    return false;
  });

  return {
    otherModels: [...named].toSorted(),
    tools: Object.fromEntries(
      [...tools].toSorted(([left], [right]) => left.localeCompare(right))
    ),
  };
};

const approvedModel = (
  body: typeof ModelBodySchema.Type,
  approved: readonly string[]
) => approved.find((model) => model === body.model) ?? null;

const lineOf = ({
  body = {},
  models = [],
  peer,
  peonId,
  refused,
  route,
}: ModelRequestLog) => {
  const address = ipv4Peer(peer);

  return JSON.stringify({
    event: "peon_model_request",
    outcome: refused === undefined ? "forwarded" : "refused",
    reason: refused ?? null,
    peonId: peonId ?? null,
    peer: isIPv4(address) ? address : null,
    route: route ?? null,
    model: approvedModel(body, models),
    ...surveyOf(body, models),
  });
};

export const logModelRequest = (request: ModelRequestLog) =>
  Effect.suspend(() => Console.log(lineOf(request))).pipe(
    Effect.catchCause(() => Effect.void)
  );

export const admissionReason = ({ status }: BridgeFailure): RefusalReason => {
  if (status === 429) {
    return "spend";
  }

  if (status === 403) {
    return "box unknown";
  }

  return status === 400 ? "output limit" : "manager";
};
