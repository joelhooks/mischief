import { Predicate, Schema } from "effect";

import type { ModelBodySchema } from "./model-spend.js";

type ModelBody = typeof ModelBodySchema.Type;

export type BodyValue = ModelBody[string];

const MODEL_FIELD = /^(?:\w+_)?models?$/iu;

const FIELD_NAME = /^[a-z_]{1,64}$/u;

const CALLER_DATA = new Set([
  "arguments",
  "env",
  "input_examples",
  "input_schema",
  "metadata",
  "output_schema",
  "parameters",
  "schema",
  "variables",
]);

const TOOL_CALLS = new Set<BodyValue>([
  "mcp_tool_use",
  "server_tool_use",
  "tool_use",
]);

export const isList = Schema.is(Schema.Array(Schema.Unknown));

const approves = (approved: readonly string[], named: BodyValue): boolean =>
  named === null ||
  (Predicate.isString(named) && approved.includes(named)) ||
  (isList(named) && named.every((entry) => approves(approved, entry)));

const isCallerData = (holder: ModelBody, key: string) =>
  CALLER_DATA.has(key) || (key === "input" && TOOL_CALLS.has(holder.type));

export const modelNames = (key: string, value: BodyValue) => {
  if (!MODEL_FIELD.test(key)) {
    return [];
  }

  return (isList(value) ? value : [value]).filter(Predicate.isString);
};

export const searchFields = (
  root: BodyValue,
  found: (holder: ModelBody, key: string, value: BodyValue) => boolean
) => {
  const pending = [root];

  while (pending.length > 0) {
    const value = pending.pop();

    if (isList(value)) {
      for (const entry of value) {
        pending.push(entry);
      }
    } else if (Predicate.isObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (isCallerData(value, key)) {
          continue;
        }

        if (found(value, key, child)) {
          return true;
        }

        pending.push(child);
      }
    }
  }

  return false;
};

const namesOther = (approved: readonly string[], root: BodyValue) =>
  searchFields(
    root,
    (_holder, key, child) => MODEL_FIELD.test(key) && !approves(approved, child)
  );

export const unapprovedModelField = (
  body: ModelBody,
  approved: readonly string[]
) => {
  for (const [field, value] of Object.entries(body)) {
    if (field === "model") {
      continue;
    }

    const name = FIELD_NAME.test(field) ? field : "*";

    if (isList(value) && !MODEL_FIELD.test(field)) {
      const position = value.findIndex((entry) => namesOther(approved, entry));

      if (position !== -1) {
        return `${name}[${position}]`;
      }
    } else if (namesOther(approved, { [field]: value })) {
      return name;
    }
  }

  return null;
};
