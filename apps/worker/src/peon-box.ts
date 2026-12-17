import {
  PeonBoxRefusalCode,
  PeonExportReceipt,
  PeonRefused,
  PeonState,
} from "@mischief/core";
import type { PeonTemplate } from "@mischief/core";
import { Effect, Option, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import { boxLinkFault, boxRequest, linkFailure } from "./box-link.js";
import type { boxLink } from "./box-link.js";
import { hashPeonText } from "./peon-crypto.js";

export type PeonBoxOperation =
  | "spawn"
  | "prompt"
  | "suspend"
  | "resume"
  | "hibernate"
  | "clone"
  | "destroy"
  | "inspect";

export interface PeonBoxRequest {
  readonly requestId: string;
  readonly peonId?: string;
  readonly newPeonId?: string;
  readonly text?: string;
  readonly landedHead?: string | undefined;
  readonly discardWorkspace?: true | undefined;
  readonly template?: {
    readonly model: string;
    readonly thinking: string;
    readonly tools: "all";
    readonly warm: (typeof PeonTemplate.Type)["warm"];
    readonly limits: (typeof PeonTemplate.Type)["limits"];
    readonly workspace: (typeof PeonTemplate.Type)["workspace"];
    readonly system: string | undefined;
  };
}

type BoxHttpOperation = PeonBoxOperation | "export";

const methodOf = (operation: BoxHttpOperation): "GET" | "DELETE" | "POST" => {
  if (operation === "inspect") {
    return "GET";
  }

  return operation === "destroy" ? "DELETE" : "POST";
};

export interface PeonBox {
  readonly signed?: boolean;
  readonly call: <A>(
    peonId: string,
    operation: PeonBoxOperation,
    body: PeonBoxRequest | undefined,
    schema: Schema.Decoder<A>
  ) => Effect.Effect<A, PeonRefused>;
}

const custodyRefusal = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      code: PeonBoxRefusalCode,
      message: Schema.optionalKey(Schema.String),
      state: Schema.optionalKey(PeonState),
      dirtyPaths: Schema.optionalKey(Schema.Array(Schema.String)),
      dirtyTotal: Schema.optionalKey(Schema.Int),
      refs: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  })
);

const nextStep = {
  BoxBuildRefused:
    "Ask the box host operator to fix the pinned Burrow build and receipt, then retry.",
  BoxCapacity:
    "Suspend or destroy a browser box on the host, then retry the refused operation.",
  BoxImageMissing:
    "Ask the box host operator to configure the browser image, then retry.",
  BoxNetworkStale:
    "Recreate the browser box or use destroyPeon before retrying.",
  CustodyMissing:
    "Custody is off on this host; destroy is unavailable until custody-on.",
  CustodyIncomplete:
    "Recover the skipped session files, then retry destroyPeon.",
  DestroyInProgress:
    "Retry destroyPeon with the original workspace disposition.",
  PromptFailed:
    "The prompt finished with an error. Use inspectPeon to check the fault, then promptPeon with a new requestId when ready.",
  ReceiptMismatch:
    "Ask the Mischief operator to check the protected archive before retrying destroyPeon.",
  ReplicaPending:
    "The replica copy hasn't verified yet; retry destroyPeon after it has.",
  ReplicaMismatch:
    "Ask the Mischief operator to repair and verify the replica before retrying destroyPeon.",
  WorkspaceUnlanded:
    "Retry destroyPeon with landedHead (the landed commit) or discardWorkspace: true.",
} satisfies Record<typeof PeonBoxRefusalCode.Type, string>;

const listDetails = (
  label: string,
  items: readonly string[],
  total: number,
  budget: number
) => {
  if (total === 0) {
    return "";
  }

  for (let count = Math.min(items.length, 20); count >= 0; count -= 1) {
    const omitted = total - count;
    const entries = items.slice(0, count);

    const summary = [
      ...entries,
      ...(omitted === 0 ? [] : [`…and ${omitted} more`]),
    ];

    const detail = ` ${label}: ${summary.join(", ")}.`;

    if (detail.length <= budget) {
      return detail;
    }
  }

  return "";
};

const unlandedDetails = (
  {
    dirtyPaths = [],
    dirtyTotal = 0,
    refs = [],
  }: (typeof custodyRefusal.Type)["error"],
  budget: number
) => {
  const paths = listDetails(
    "Unlanded paths",
    dirtyPaths,
    Math.max(dirtyTotal, dirtyPaths.length),
    Math.floor(budget / 2)
  );

  const refDetails = listDetails(
    "Unlanded refs",
    refs,
    refs.length,
    budget - paths.length
  );

  return paths + refDetails;
};

const exportReply = Schema.fromJsonString(
  Schema.Struct({ exportReceipt: PeonExportReceipt })
);

const jsonObject = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Json)
);

const boxResponseContext = (
  peonId: string,
  operation: BoxHttpOperation,
  status: number
) => `Box ${peonId} ${operation} returned HTTP ${status}`;

const uncodedRefusalSuffix = ". Call inspectPeon before retrying.";

export const isLegacyStaleResume = (peonId: string, fault: string | null) => {
  const prefix = `${boxResponseContext(peonId, "resume", 409)}: `;

  if (
    fault === null ||
    !fault.startsWith(prefix) ||
    !fault.endsWith(uncodedRefusalSuffix)
  ) {
    return false;
  }

  const body = fault.slice(prefix.length, -uncodedRefusalSuffix.length);
  const reply = Schema.decodeOption(custodyRefusal)(body);

  return Option.isSome(reply) && reply.value.error.code === "BoxNetworkStale";
};

const isDefinitiveRefusal = (
  operation: BoxHttpOperation,
  status: number,
  code: typeof PeonBoxRefusalCode.Type
) =>
  (status >= 400 && status < 500) ||
  (status >= 500 && operation === "prompt" && code === "PromptFailed") ||
  (status === 503 && operation === "spawn" && code === "BoxImageMissing") ||
  (status === 503 &&
    (operation === "destroy" || operation === "export") &&
    code === "CustodyMissing");

const isPermanentSpawnStatus = (operation: BoxHttpOperation, status: number) =>
  operation === "spawn" && [400, 404, 409, 413, 422].includes(status);

const uncodedBoxRefusal = (
  operation: BoxHttpOperation,
  response: { readonly status: number; readonly text: string },
  context: string,
  managerCode: typeof PeonBoxRefusalCode.Type | undefined
) => {
  const reason = `${context}: ${response.text.slice(0, 1024)}`;

  if (isPermanentSpawnStatus(operation, response.status)) {
    return new PeonRefused({
      code: "BoxSpawnRejected",
      httpStatus: response.status,
      reason: `${reason}. Inspect the failed peon before cleanup. Fix the spawn inputs or ask the box host operator, then use a fresh peonId.`,
    });
  }

  const refusal = {
    httpStatus: response.status,
    reason: `${reason}${uncodedRefusalSuffix}`,
  };

  return new PeonRefused(
    managerCode === undefined ? refusal : { ...refusal, managerCode }
  );
};

export const requireSuccess = (
  peonId: string,
  operation: BoxHttpOperation,
  response: { readonly status: number; readonly text: string }
) =>
  Effect.gen(function* checkBoxResponse() {
    if (response.status >= 200 && response.status < 300) {
      return response.text;
    }

    const reply = Schema.decodeOption(custodyRefusal)(response.text);
    const context = boxResponseContext(peonId, operation, response.status);

    if (
      Option.isSome(reply) &&
      isDefinitiveRefusal(operation, response.status, reply.value.error.code)
    ) {
      const { error } = reply.value;
      const bridgeMessage = error.message ?? "";

      const message =
        bridgeMessage.length > 512
          ? `${bridgeMessage.slice(0, 511)}…`
          : bridgeMessage;

      const prefix = `${context} (${error.code}).${message === "" ? "" : ` ${message}`}`;
      const suffix = ` ${nextStep[error.code]}`;

      const details =
        error.code === "WorkspaceUnlanded"
          ? unlandedDetails(error, 1023 - prefix.length - suffix.length)
          : "";

      const failure = {
        code: error.code,
        httpStatus: response.status,
        reason: `${prefix}${details}${suffix}`,
      };

      return yield* new PeonRefused(
        (error.code === "PromptFailed" ||
          error.code === "BoxCapacity" ||
          error.code === "BoxBuildRefused" ||
          error.code === "BoxImageMissing") &&
          error.state !== undefined
          ? { ...failure, boxState: error.state }
          : failure
      );
    }

    return yield* uncodedBoxRefusal(
      operation,
      response,
      context,
      Option.isSome(reply) ? reply.value.error.code : undefined
    );
  });

const custody = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({ code: Schema.Literal("ReceiptMismatch") }),
  })
);

export const peonBox = (link: ReturnType<typeof boxLink>): PeonBox => {
  const exchange = Effect.fn("PeonBox.send")(function* send(
    peonId: string,
    operation: BoxHttpOperation,
    body: PeonBoxRequest | undefined
  ) {
    const target =
      operation === "spawn"
        ? "/v1/boxes"
        : `/v1/boxes/${peonId}${operation === "inspect" || operation === "destroy" ? "" : `/${operation}`}`;

    const request = yield* boxRequest(link, {
      method: methodOf(operation),
      target,
      json: body === undefined ? undefined : JSON.stringify(body),
      operationId: body?.requestId,
    });

    const response = yield* HttpClient.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "manual",
      }),
      Effect.mapError(() => {
        const details = {
          reason: `Box ${peonId} ${operation} lost its connection. Use inspectPeon to see whether the original requestId is still pending.`,
        };

        return link.mode === "signed"
          ? boxLinkFault("lost", details)
          : new PeonRefused(details);
      })
    );

    if (link.mode === "signed") {
      const failure = linkFailure(
        response.status,
        response.headers,
        `${boxResponseContext(peonId, operation, response.status)}. Check signed link and host receipts before retrying the original requestId.`
      );

      if (failure !== null) {
        return yield* failure;
      }
    }

    const text = yield* response.text.pipe(
      Effect.mapError(() => {
        const details = {
          httpStatus: response.status,
          reason: `Box ${peonId} ${operation} returned an incomplete response. Its stored requestId remains pending; inspectPeon before retrying.`,
        };

        return link.mode === "signed"
          ? boxLinkFault("lost", details)
          : new PeonRefused(details);
      })
    );

    return { status: response.status, text };
  });

  const send = (
    peonId: string,
    operation: BoxHttpOperation,
    body: PeonBoxRequest | undefined
  ) => {
    const response = exchange(peonId, operation, body);

    return link.mode === "local"
      ? response
      : response.pipe(
          Effect.timeoutOrElse({
            duration: operation === "inspect" ? "10 seconds" : "2 minutes",
            orElse: () =>
              Effect.fail(
                boxLinkFault("lost", {
                  reason: `Box ${peonId} ${operation} timed out. The last request may still be running; inspectPeon before retrying.`,
                })
              ),
          })
        );
  };

  return {
    signed: link.mode === "signed",
    call: (peonId, operation, body, schema) =>
      Effect.gen(function* callBox() {
        if (
          operation === "destroy" &&
          (body === undefined ||
            (body.landedHead === undefined) ===
              (body.discardWorkspace !== true))
        ) {
          return yield* new PeonRefused({
            reason:
              "Box destroy needs exactly one landedHead or discardWorkspace: true.",
          });
        }

        const response = yield* send(peonId, operation, body);

        const needsExport =
          operation === "destroy" &&
          response.status === 409 &&
          Option.isSome(Schema.decodeOption(custody)(response.text));

        let receipt: typeof PeonExportReceipt.Type | undefined;

        if (needsExport) {
          const requestId =
            body === undefined || link.mode === "local"
              ? body?.requestId
              : yield* hashPeonText(
                  JSON.stringify([peonId, "custody-export", body.requestId])
                );

          const exported = yield* send(
            peonId,
            "export",
            requestId === undefined ? undefined : { requestId }
          );

          const exportedText = yield* requireSuccess(
            peonId,
            "export",
            exported
          );

          receipt = (yield* Schema.decodeEffect(exportReply)(exportedText).pipe(
            Effect.mapError(
              () =>
                new PeonRefused({
                  reason:
                    "Box export returned no valid custody receipt. Check the box manager version.",
                })
            )
          )).exportReceipt;
        }

        const final = needsExport
          ? yield* send(peonId, operation, body)
          : response;

        const text = yield* requireSuccess(peonId, operation, final);

        const responseObject =
          receipt === undefined
            ? Option.none()
            : Schema.decodeOption(jsonObject)(text);

        const payload =
          Option.isSome(responseObject) &&
          responseObject.value.exportReceipt === undefined
            ? JSON.stringify({
                ...responseObject.value,
                exportReceipt: receipt,
              })
            : text;

        return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
          payload
        ).pipe(
          Effect.mapError(() => {
            const details = {
              httpStatus: final.status,
              reason: `Box ${peonId} ${operation} returned data outside the box contract. Its requestId remains pending to prevent duplicate work; inspectPeon and check the box manager version.`,
            };

            return link.mode === "signed"
              ? boxLinkFault("held", details)
              : new PeonRefused(details);
          })
        );
      }).pipe(Effect.provide(FetchHttpClient.layer)),
  };
};
