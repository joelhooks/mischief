import { BridgeFailure } from "@mischief/model-bridge/bridge-failure";
import {
  OpusModel,
  ResponsesRequestSchema,
} from "@mischief/model-bridge/protocol";
import { Effect, Schema } from "effect";

export const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u));

export const WorkspaceSchema = Schema.Struct({ repo: Schema.String, sha: Sha });

export const WorkspaceRequestSchema = ResponsesRequestSchema.mapFields(
  (fields) => ({
    ...fields,
    model: Schema.String,
    reasoning: Schema.Struct({
      effort: Schema.Literals([
        "none",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]),
      summary: fields.reasoning.fields.summary,
    }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ effort: "none" }))),
    tools: Schema.Array(
      Schema.Literals(["read", "grep", "find", "ls", "bash"])
    ).check(Schema.isMinLength(1)),
    workspace: WorkspaceSchema,
  })
);

export type WorkspaceRequest = typeof WorkspaceRequestSchema.Type;

export type Workspace = typeof WorkspaceSchema.Type;

export const refusal = (
  message: string,
  status: BridgeFailure["status"] = 400
) => new BridgeFailure({ message, status });

export const WorkspaceModel = Schema.Literals([
  "gpt-6.1-sol",
  ...OpusModel.literals,
]);

export const ProxyModel = Schema.Literals([
  ...WorkspaceModel.literals,
  "gpt-6.2-sol",
  "gpt-6.3-astra",
]);

const routes = {
  "gpt-6.1-sol": "/v1/responses",
  "gpt-6.2-sol": "/v1/responses",
  "gpt-6.3-astra": "/v1/responses",
  "claude-opus-5-5": "/v1/messages",
  "claude-opus-5-6": "/v1/messages",
} satisfies Record<typeof ProxyModel.Type, "/v1/responses" | "/v1/messages">;

const baselineModels = ["gpt-6.1-sol", "claude-opus-5-5"] as const;

export const routeForModel = (model: typeof ProxyModel.Type) => routes[model];

export const ProxyHealth = Schema.Struct({
  status: Schema.Literals(["ok", "degraded"]),
  models: Schema.Array(ProxyModel),
  dropped: Schema.Int,
  missing: Schema.Array(ProxyModel),
});

const modelEntries = Schema.fromJsonString(Schema.Array(Schema.Unknown));

export const configuredModels = Effect.fn("configuredModels")(
  function* readModels(key: string, input: string | readonly unknown[]) {
    const allowed =
      key === "MISCHIEF_PEON_FULL_MODELS" ? ProxyModel : WorkspaceModel;

    const invalid = () =>
      refusal(
        `${key} has no usable model list. Set a JSON array with at least one of ${allowed.literals.join(", ")} and restart the proxy.`
      );

    const entries = Schema.is(Schema.String)(input)
      ? yield* Schema.decodeUnknownEffect(modelEntries)(input).pipe(
          Effect.mapError(invalid)
        )
      : input;

    const models: (typeof ProxyModel.Type)[] = [];
    const positions: number[] = [];

    for (const [index, entry] of entries.entries()) {
      if (Schema.is(allowed)(entry) && !models.includes(entry)) {
        models.push(entry);
      } else {
        positions.push(index);
      }
    }

    if (models.length === 0) {
      return yield* invalid();
    }

    const missing = baselineModels.filter((model) => !models.includes(model));

    const degraded = positions.length > 0 || missing.length > 0;

    if (degraded) {
      yield* Effect.logError(
        JSON.stringify({
          event: "peon_proxy_models_degraded",
          setting: key,
          positions,
          missing,
          models,
        })
      );
    }

    return {
      models,
      missing,
      dropped: positions.length,
      status: degraded ? "degraded" : "ok",
    } satisfies typeof ProxyHealth.Type;
  }
);

export const peonModelOf = (model: string) => {
  if (model === "sol" || model === "gpt-6.1-sol") {
    return Effect.succeed("peon/gpt-6.1-sol" as const);
  }

  if (model === "opus" || model === "claude-opus-5-6") {
    return Effect.succeed("claude-bridge/claude-opus-5-6" as const);
  }

  if (model === "claude-opus-5-5") {
    return Effect.succeed("claude-bridge/claude-opus-5-5" as const);
  }

  return Effect.fail(
    refusal(
      "Unsupported workspace model. Select sol (gpt-6.1-sol) or opus (claude-opus-5-6), or exact claude-opus-5-5. Other Claude models are not enabled; retry with one of these aliases.",
      403
    )
  );
};

export const decodeRequest = (body: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceRequestSchema))(
    body,
    {
      onExcessProperty: "error",
    }
  ).pipe(
    Effect.mapError(() =>
      refusal(
        "Invalid workspace Responses request. Supply workspace.repo from MISCHIEF_WORKSPACE_MIRRORS, workspace.sha as exactly 40 lowercase hex characters (not a branch or short sha), at least one of read, grep, find, ls, bash, and Responses fields with model=sol or opus and stream=true."
      )
    ),
    Effect.tap((request) => peonModelOf(request.model))
  );
