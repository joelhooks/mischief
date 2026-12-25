// @effect-diagnostics asyncFunction:off -- Worker fetch and Durable Object RPC are Promise boundaries.
import { defineContract } from "@mischief/capability/contract";
import { toHttpApi } from "@mischief/capability/http-api";
import { implement } from "@mischief/capability/implement";
import { staticResolver } from "@rat-king/mailbox-client/auth";
import { Effect, Layer, Result, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { bodyTooLarge, readFleetBody, withReadBody } from "./fleet-body.js";
import { FLEET_DIRECTORY } from "./fleet-directory-object.js";
import type { FleetDirectory } from "./fleet-directory-object.js";
import {
  LOOKUP_OPERATOR_DID,
  lookupOperatorConfig,
  lookupOperatorDocuments,
  SignedLookupArm,
} from "./fleet-lookup-arm.js";
import type { LookupEvidenceEnv } from "./fleet-lookup-arm.js";
import {
  ArmedFixtureSchema,
  LookupCorrelationId,
  LookupEvidenceInspection,
} from "./fleet-lookup-evidence.js";
import { replayLedger } from "./replay-ledger.js";
import { authenticate, NSID_PREFIX } from "./service-auth.js";

class LookupEvidenceConflict extends Schema.TaggedError<LookupEvidenceConflict>()(
  "LookupEvidenceConflict",
  {
    code: Schema.Literals([
      "LookupEvidenceWindowActive",
      "LookupEvidenceNotPrepared",
      "LookupArmRefused",
      "LookupEvidenceAdmissionOff",
    ]),
    reason: Schema.String,
  },
  { httpApiStatus: 409 }
) {}

const LookupEvidenceNotFound = Schema.TaggedStruct("LookupEvidenceNotFound", {
  reason: Schema.String,
}).annotate({ httpApiStatus: 404 });

const LookupEvidenceUnavailable = Schema.TaggedStruct(
  "LookupEvidenceUnavailable",
  { reason: Schema.String }
).annotate({ httpApiStatus: 503 });

const controlConflict = Schema.Union([
  LookupEvidenceConflict,
  LookupEvidenceUnavailable,
]);

const controlMissing = Schema.Union([
  LookupEvidenceNotFound,
  LookupEvidenceUnavailable,
]);

const exactWindow = Schema.Struct({ correlationId: LookupCorrelationId });

const prepareFleetLookupEvidence = defineContract(
  "prepareFleetLookupEvidence",
  {
    description:
      "Generate the opaque ID for one private lookup evidence window",
    failure: controlConflict,
    input: Schema.Struct({}),
    output: Schema.Struct({
      correlationId: LookupCorrelationId,
      serviceDid: Schema.String,
    }),
  }
);

const activateFleetLookupEvidence = defineContract(
  "activateFleetLookupEvidence",
  {
    description:
      "Activate a privately prepared lookup window from a Rat King arm grant",
    failure: controlConflict,
    input: Schema.Struct({ arm: SignedLookupArm, fixture: ArmedFixtureSchema }),
    output: Schema.Struct({ active: Schema.Literal(true) }),
  }
);

const inspectFleetLookupEvidence = defineContract(
  "inspectFleetLookupEvidence",
  {
    annotations: { idempotent: true, readOnly: true },
    description:
      "Read up to two completed lookup records for one private in-memory window. Eviction or restart loses the window; a missing read is inconclusive.",
    failure: controlMissing,
    input: exactWindow,
    output: LookupEvidenceInspection,
  }
);

const closeFleetLookupEvidence = defineContract("closeFleetLookupEvidence", {
  annotations: { idempotent: true },
  description: "Stop capturing lookup evidence for one exact window",
  failure: controlMissing,
  input: exactWindow,
  output: Schema.Struct({ closed: Schema.Literal(true) }),
});

export const fleetEvidenceNames: ReadonlySet<string> = new Set([
  prepareFleetLookupEvidence.name,
  activateFleetLookupEvidence.name,
  inspectFleetLookupEvidence.name,
  closeFleetLookupEvidence.name,
]);

const privateRefusal = (error: string, reason: string) =>
  Response.json(
    { error, reason },
    { headers: { "Cache-Control": "no-store" }, status: 403 }
  );

const runControl = <A>(task: () => Promise<A>) =>
  Effect.tryPromise({
    catch: () =>
      LookupEvidenceUnavailable.make({
        reason:
          "Fleet Directory did not answer. Check its binding, then retry with a fresh signed request.",
      }),
    try: task,
  });

const notFound = () =>
  LookupEvidenceNotFound.make({
    reason:
      "No evidence window matches this ID. Check the exact ID; if Fleet Directory restarted, prepare a fresh window instead.",
  });

const activationRefusal = {
  LookupArmRefused:
    "Install a valid matching Rat King arm for the prepared ID, signing DID, operator key and pinned Issuer, with at most 30 minutes left, then retry.",
  LookupEvidenceAdmissionOff:
    "Fleet admission is off. Ask the Mischief desk to enable it before activating evidence.",
  LookupEvidenceNotPrepared:
    "No window is prepared for this activation, or it was already activated. Close any active window before preparing another ID.",
};

const serveControls = async (
  request: Request,
  stub: DurableObjectStub<FleetDirectory>,
  serviceDid: string
) => {
  const http = toHttpApi("Private fleet lookup evidence", [
    implement(prepareFleetLookupEvidence, () =>
      runControl(async () => await stub.prepareLookupEvidence()).pipe(
        Effect.flatMap((correlationId) =>
          correlationId === null
            ? new LookupEvidenceConflict({
                code: "LookupEvidenceWindowActive",
                reason:
                  "A lookup evidence window is active. Close it by ID or wait for expiry before preparing another.",
              })
            : Effect.succeed({ correlationId, serviceDid })
        )
      )
    ),
    implement(activateFleetLookupEvidence, ({ arm, fixture }) =>
      runControl(
        async () => await stub.activateLookupEvidence(arm, fixture)
      ).pipe(
        Effect.flatMap((outcome) =>
          outcome === "active"
            ? Effect.succeed({ active: true as const })
            : new LookupEvidenceConflict({
                code: outcome,
                reason: activationRefusal[outcome],
              })
        )
      )
    ),
    implement(inspectFleetLookupEvidence, ({ correlationId }) =>
      runControl(
        async () => await stub.inspectLookupEvidence(correlationId)
      ).pipe(Effect.filterOrFail((result) => result !== null, notFound))
    ),
    implement(closeFleetLookupEvidence, ({ correlationId }) =>
      runControl(
        async () => await stub.closeFleetLookupEvidence(correlationId)
      ).pipe(
        Effect.filterOrFail((closed) => closed, notFound),
        Effect.as({ closed: true as const })
      )
    ),
  ]);

  const { dispose, handler } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(http.api).pipe(
      Layer.provide(http.layer),
      Layer.provide(HttpServer.layerServices)
    ),
    { disableLogger: true }
  );

  try {
    const response = await handler(request);
    response.headers.set("Cache-Control", "no-store");

    return response;
  } finally {
    await dispose();
  }
};

export const serveFleetEvidence = async (
  request: Request,
  env: LookupEvidenceEnv,
  capability: string
) => {
  if (
    (env.MISCHIEF_ARM_OPERATOR?.trim() ?? "") === "" ||
    (env.MISCHIEF_LOOKUP_ISSUER_COMMIT?.trim() ?? "") === ""
  ) {
    return null;
  }

  const verified = await Effect.runPromise(
    authenticate({
      audience: `${env.MISCHIEF_DID ?? ""}#mischief`,
      authorization: request.headers.get("authorization"),
      lxm: `${NSID_PREFIX}${capability}`,
    }).pipe(
      Effect.provide(
        Layer.merge(
          staticResolver(lookupOperatorDocuments(env)),
          replayLedger(
            (issuer) => env.SERVICE_TOKENS.getByName(issuer),
            new Set()
          )
        )
      ),
      Effect.result
    )
  );

  if (
    Result.isFailure(verified) ||
    verified.success.iss !== LOOKUP_OPERATOR_DID ||
    env.MISCHIEF_DID === undefined ||
    env.MISCHIEF_DID === ""
  ) {
    return null;
  }

  const operator = lookupOperatorConfig(env);
  const directory = env.FLEET_DIRECTORY;

  if ("error" in operator && operator.error === "LookupEvidenceWrongOperator") {
    return privateRefusal(
      operator.error,
      "Set MISCHIEF_ARM_OPERATOR to the existing Rat King fleet operator DID and retry."
    );
  }

  if ("error" in operator || directory === undefined) {
    return privateRefusal(
      "LookupEvidenceNotConfigured",
      "Configure the lookup operator, pin the Issuer commit, and bind Fleet Directory before retrying."
    );
  }

  const body = await readFleetBody(request);

  if (body === null) {
    return bodyTooLarge();
  }

  return await serveControls(
    withReadBody(request, body),
    directory.getByName(FLEET_DIRECTORY),
    operator.serviceDid
  );
};
