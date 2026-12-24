// @effect-diagnostics asyncFunction:off -- the Worker's fetch handler is a Promise API.
import { mischiefApiSpec } from "@mischief/plan-run";
import { staticResolver } from "@rat-king/mailbox-client/auth";
import type { DocumentsValue } from "@rat-king/mailbox-client/auth";
import { Effect, Layer, Option, Result, Schema } from "effect";

import { callerThinksFrom, FLEET_CALLER_THINKS_VAR } from "./caller-thinks.js";
import { serveDeskWake } from "./desk-waker-http.js";
import { MAX_FLEET_BODY_BYTES, readFleetBody } from "./fleet-body.js";
import {
  credentialMatches,
  fleetCredentialRefusal,
  fleetScanUnfinished,
} from "./fleet-credential.js";
import { fleetGrants } from "./fleet-defaults.js";
import {
  fleetEvidenceNames,
  serveFleetEvidence,
} from "./fleet-evidence-http.js";
import {
  LOOKUP_OPERATOR_DID,
  lookupEvidenceConfigured,
} from "./fleet-lookup-arm.js";
import type { LookupEvidenceEnv } from "./fleet-lookup-arm.js";
import { tokenDigestOf } from "./fleet-lookup-evidence.js";
import { markFleetMail, submissionReachReason } from "./fleet-mail-policy.js";
import {
  fleetPlanRefusal,
  SANDBOX_TEMPLATE_REASON,
} from "./fleet-plan-policy.js";
import { fleetResolver } from "./fleet-resolver.js";
import type { ResolvedFleetPeer } from "./fleet-resolver.js";
import { listedScan } from "./listed-scan.js";
import type { ListedSubmission } from "./listed-scan.js";
import { servePeon } from "./peon-http.js";
import type { Env } from "./plan-run-object.js";
import { OBJECT_HEADER } from "./postbox-mail.js";
import { POSTBOX_NAME } from "./postbox-object.js";
import { READ_ONLY, replayLedger } from "./replay-ledger.js";
import { auditPublicReply, bodyRefusal } from "./reply-sender.js";
import { NO_RUN_ID, runIdOf } from "./run-address.js";
import { NO_SCHEDULE_ID, scheduleIdOf } from "./schedule-address.js";
import {
  authenticate,
  CachedKeyRejected,
  NSID_PREFIX,
  serviceAuthRefusal,
} from "./service-auth.js";
import type { AuthRefused } from "./service-auth.js";
import { StaticCallerDocuments } from "./static-caller-config.js";
import { openApi, staticRoutes } from "./static-routes.js";
import { thinkStatusHttp } from "./think-status-http.js";
import { thinkTelemetry } from "./think-telemetry.js";
import { serveWatch, watchApiSpec } from "./watch-http.js";

const NOT_CONFIGURED =
  "this Mischief host has no MISCHIEF_DID or no valid MISCHIEF_CALLERS (a JSON array of the allowed callers' DID documents), so it serves nobody. Ask the Mischief desk (pi-durable/desk) to deploy it with both";

type Background = (task: Promise<void>) => void | Promise<void>;

const servicesFor = (
  env: Env,
  callers: DocumentsValue,
  onResolved: (peer: ResolvedFleetPeer) => void,
  digest: () => Promise<string | null>,
  background: Background,
  refresh?: number
) =>
  Layer.merge(
    env.MISCHIEF_FLEET_ADMISSION === "on"
      ? fleetResolver(env, callers, onResolved, digest, background, refresh)
      : staticResolver(callers),
    replayLedger((issuer) => env.SERVICE_TOKENS.getByName(issuer), READ_ONLY)
  );

const refused = (error: AuthRefused) =>
  Response.json(
    error.code === undefined
      ? { error: error.reason }
      : { code: error.code, error: error.reason },
    {
      status: error.unavailable === true ? 503 : 401,
      headers:
        error.retryAfter === undefined
          ? {}
          : { "Retry-After": String(error.retryAfter) },
    }
  );

const fleetDecision = (name: string, reason?: string) => {
  Effect.runSync(
    Effect.logInfo(
      reason === undefined ? "Fleet caller admitted" : "Fleet caller refused"
    ).pipe(
      Effect.annotateLogs({ name, reason: reason ?? "verified and granted" })
    )
  );
};

const FLEET_REPLY_REFUSAL =
  "Fleet callers cannot use deliverReply. Send the signed reply through Mischief's Rat King Postbox.";

const fleetDenialMessage = (capability: string) => {
  if (capability === "deliverReply") {
    return FLEET_REPLY_REFUSAL;
  }

  if (staticRoutes.get(capability) === "peon") {
    return SANDBOX_TEMPLATE_REASON;
  }

  return "Fleet defaults do not grant this capability. Use an allowed capability or ask the Mischief desk for an explicit caller grant, then retry with a fresh signed request.";
};

const fleetCapabilityRefusal = (
  env: LookupEvidenceEnv,
  name: string,
  capability: string
) => {
  const grants = fleetGrants(env.MISCHIEF_FLEET_DEFAULTS, name);

  if (Option.isNone(grants)) {
    fleetDecision(name, "invalid defaults");

    return Response.json(
      {
        error:
          "MISCHIEF_FLEET_DEFAULTS is invalid. Ask the Mischief desk to correct the host config, then retry with a fresh signed request.",
      },
      { status: 503 }
    );
  }

  if (!grants.value.has(capability)) {
    fleetDecision(name, "not granted");

    return Response.json(
      {
        error: "NotGranted",
        message: fleetDenialMessage(capability),
      },
      { status: 403 }
    );
  }

  const share = callerThinksFrom(
    env.MISCHIEF_FLEET_CALLER_THINKS,
    FLEET_CALLER_THINKS_VAR
  );

  if (Result.isFailure(share)) {
    fleetDecision(name, "invalid directory think share");

    return Response.json(
      {
        error: "InvalidFleetCallerShare",
        message:
          "MISCHIEF_FLEET_CALLER_THINKS must be a positive whole number. Ask the Mischief desk to set it to 8 or leave it unset, then retry with a fresh signed request.",
      },
      { status: 503 }
    );
  }

  fleetDecision(name);

  return null;
};

const ordinaryAuthRequired = (did: string, capability: string) => {
  const failure = serviceAuthRefusal(
    {
      audience: `${did}#mischief`,
      authorization: null,
      lxm: `${NSID_PREFIX}${capability}`,
    },
    false,
    { error: "AuthRequired", status: 401 }
  );

  return refused(
    failure instanceof CachedKeyRejected ? failure.refusal : failure
  );
};

const fleetReachChecked = (capability: string) =>
  capability === "submitPlan" ||
  capability === "createSchedule" ||
  capability === "reviseRun";

const refuseDirectoryBody = (
  name: string,
  capability: string,
  kind:
    | "FleetBodyTooLarge"
    | "FleetCredentialScanLimit"
    | "FleetSubmissionRefused",
  message: string
) => {
  Effect.runSync(
    Effect.logInfo(
      `Fleet request body refused ${JSON.stringify({ name, capability, kind })}`
    )
  );

  return {
    refusal: Response.json(
      { error: kind, message },
      { status: kind === "FleetBodyTooLarge" ? 413 : 403 }
    ),
  };
};

const directoryBody = async (
  request: Request,
  env: LookupEvidenceEnv,
  name: string,
  capability: string,
  issuer: string
) => {
  const refusal = fleetCapabilityRefusal(env, name, capability);

  if (refusal !== null) {
    return {
      refusal: await auditPublicReply(
        capability,
        issuer,
        "",
        refusal,
        fleetDenialMessage(capability)
      ),
    };
  }

  const body = await readFleetBody(request);

  if (body === null) {
    return refuseDirectoryBody(
      name,
      capability,
      "FleetBodyTooLarge",
      `Directory requests may carry at most ${MAX_FLEET_BODY_BYTES} bytes. Send a smaller JSON body and retry.`
    );
  }

  const credentialRefusal = fleetReachChecked(capability)
    ? fleetCredentialRefusal(body)
    : null;

  if (credentialRefusal !== null) {
    return refuseDirectoryBody(
      name,
      capability,
      fleetScanUnfinished(credentialRefusal)
        ? "FleetCredentialScanLimit"
        : "FleetSubmissionRefused",
      credentialRefusal
    );
  }

  return { body };
};

const admit = async (
  request: Request,
  env: LookupEvidenceEnv,
  did: string,
  callers: typeof StaticCallerDocuments.Type,
  capability: string,
  background: Background
) => {
  let resolved: ResolvedFleetPeer | undefined;
  const lxm = `${NSID_PREFIX}${capability}`;

  const verify = () =>
    authenticate({
      audience: `${did}#mischief`,
      authorization: request.headers.get("authorization"),
      lxm,
    });

  const attempt = async (refresh?: number) =>
    await Effect.runPromise(
      verify().pipe(
        Effect.result,
        Effect.provide(
          servicesFor(
            env,
            callers,
            (peer) => {
              resolved = peer;
            },
            async () =>
              await tokenDigestOf(
                request.headers.get("authorization") ?? undefined
              ),
            background,
            refresh
          )
        )
      )
    );

  const first = await attempt();
  const cachedFor = resolved?.cachedFor;

  const caller =
    Result.isFailure(first) &&
    first.failure instanceof CachedKeyRejected &&
    cachedFor !== undefined
      ? await attempt(cachedFor)
      : first;

  const fleetName = resolved?.name;

  if (Result.isFailure(caller)) {
    if (fleetName !== undefined) {
      fleetDecision(fleetName, "service authentication failed");
    }

    return {
      refusal: refused(
        caller.failure instanceof CachedKeyRejected
          ? caller.failure.refusal
          : caller.failure
      ),
    };
  }

  if (
    caller.success.iss === LOOKUP_OPERATOR_DID &&
    lookupEvidenceConfigured(env)
  ) {
    return { refusal: ordinaryAuthRequired(did, capability) };
  }

  if (!staticRoutes.has(capability)) {
    return {
      refusal: Response.json(
        {
          error: "UnknownCapability",
          message:
            "This Mischief lxm is not registered. Choose a capability from /openapi.json and retry with a fresh token signed for it.",
        },
        { status: 404 }
      ),
    };
  }

  if (
    callers.some(
      ({ id, mischief }) =>
        id === caller.success.iss &&
        mischief?.lxms !== undefined &&
        !mischief.lxms.includes(lxm)
    )
  ) {
    return {
      refusal: Response.json(
        {
          error: "NotGranted",
          message:
            "The static caller's lxm grant does not permit this capability. Use a granted capability or ask the Mischief desk to review the caller config, then retry with a fresh signed request.",
        },
        { status: 403 }
      ),
    };
  }

  let submissionBody: string | undefined;

  if (resolved !== undefined) {
    try {
      await resolved.confirmKey?.();
    } catch {
      Effect.runSync(Effect.logWarning("Verified fleet key was not confirmed"));
    }

    const checked = await directoryBody(
      request,
      env,
      resolved.name,
      capability,
      caller.success.iss
    );

    if ("refusal" in checked) {
      return { refusal: checked.refusal };
    }

    submissionBody = checked.body;
  }

  return {
    body: async () => submissionBody ?? (await request.text()),
    fleetName,
    issuer: caller.success.iss,
  };
};

const requestBodyRefusal = (
  capability: string,
  issuer: string,
  body: string,
  env: Env,
  fleet: boolean
) =>
  fleet && fleetReachChecked(capability)
    ? Option.map(
        Option.fromUndefinedOr(
          submissionReachReason(issuer, body, env.MISCHIEF_MAIL_REACH, true)
        ),
        (reason) => Response.json({ error: reason }, { status: 403 })
      ).pipe(Option.orElse(() => fleetPlanRefusal(body)))
    : bodyRefusal(capability, issuer, body, env);

declare const __BUNDLE_COMMIT__: string;

declare const __BUNDLE_VERSION__: string;

const VERSION_PATH = "/.well-known/rat-king/version";

const isVersionRequest = (request: Request) =>
  request.method === "GET" && new URL(request.url).pathname === VERSION_PATH;

const privateEvidenceResponse = async (
  request: Request,
  env: LookupEvidenceEnv,
  did: string,
  capability: string
) =>
  (await serveFleetEvidence(request, env, capability)) ??
  (lookupEvidenceConfigured(env)
    ? ordinaryAuthRequired(did, capability)
    : null);

const respond = async (
  request: Request,
  env: LookupEvidenceEnv,
  background: Background,
  onBody: (submission: ListedSubmission, fleet: boolean) => void
) => {
  if (isVersionRequest(request)) {
    return Response.json({
      commit: __BUNDLE_COMMIT__,
      version: __BUNDLE_VERSION__,
    });
  }

  const callers = Schema.decodeUnknownOption(StaticCallerDocuments)(
    env.MISCHIEF_CALLERS ?? ""
  );

  const { pathname } = new URL(request.url);

  const capability =
    pathname === openApi.path ? openApi.name : pathname.slice(1);

  const route = staticRoutes.get(capability);

  if (
    env.MISCHIEF_DID === undefined ||
    env.MISCHIEF_DID === "" ||
    Option.isNone(callers)
  ) {
    return Response.json({ error: NOT_CONFIGURED }, { status: 503 });
  }

  if (fleetEvidenceNames.has(capability)) {
    const evidence = await privateEvidenceResponse(
      request,
      env,
      env.MISCHIEF_DID,
      capability
    );

    if (evidence !== null) {
      return evidence;
    }
  }

  const admission = await admit(
    request,
    env,
    env.MISCHIEF_DID,
    callers.value,
    capability,
    background
  );

  if (admission.refusal !== undefined) {
    return admission.refusal;
  }

  const { fleetName, issuer } = admission;

  if (request.method === "GET" && pathname === openApi.path) {
    const base = mischiefApiSpec();
    const watch = watchApiSpec();

    return Response.json({
      ...base,
      paths: { ...base.paths, ...watch.paths },
      components: {
        ...base.components,
        schemas: { ...base.components.schemas, ...watch.components.schemas },
      },
    });
  }

  if (route === "deskWake") {
    return await serveDeskWake(request, env, issuer, fleetName);
  }

  if (route === "watch") {
    return await serveWatch(request, env, issuer, fleetName);
  }

  if (route === "peon") {
    return await servePeon(request, env, issuer, capability);
  }

  if (route === "thinking") {
    const { dispose, handler } = thinkStatusHttp(
      thinkTelemetry({
        cliproxyKey: env.MISCHIEF_CLIPROXY_KEY,
        cliproxyUrl: env.MISCHIEF_CLIPROXY_URL,
        model: env.MISCHIEF_MODEL,
        redactHost: fleetName !== undefined,
        readDay: (day) =>
          Effect.promise(
            async () =>
              await env.POSTBOX.get(
                env.POSTBOX.idFromName(POSTBOX_NAME)
              ).thinkDay(day)
          ),
      })
    );

    try {
      return await handler(
        new Request(request.url, {
          body: "{}",
          headers: { "content-type": "application/json" },
          method: "POST",
        })
      );
    } finally {
      await dispose();
    }
  }

  const body = await admission.body();
  const fleetMail = fleetName !== undefined;

  onBody({ body, capability, issuer }, fleetMail);

  const refusal = requestBodyRefusal(capability, issuer, body, env, fleetMail);

  if (Option.isSome(refusal)) {
    return await auditPublicReply(capability, issuer, body, refusal.value);
  }

  if (route === "schedule") {
    const scheduleId = scheduleIdOf(body);

    if (Option.isNone(scheduleId)) {
      return Response.json({ error: NO_SCHEDULE_ID }, { status: 400 });
    }

    const name = `${issuer}/${scheduleId.value}`;

    return await env.SCHEDULE.get(env.SCHEDULE.idFromName(name)).fetch(
      new Request(request.url, {
        body,
        headers: markFleetMail(
          new Headers({
            "content-type": "application/json",
            [OBJECT_HEADER]: name,
          }),
          fleetMail
        ),
        method: request.method,
      })
    );
  }

  const runId = runIdOf(body);

  if (Option.isNone(runId)) {
    return await auditPublicReply(
      capability,
      issuer,
      body,
      Response.json({ error: NO_RUN_ID }, { status: 400 })
    );
  }

  const run = env.PLAN_RUN.get(
    env.PLAN_RUN.idFromName(`${issuer}/${runId.value}`)
  );

  const response = await run.fetch(
    new Request(request.url, {
      body,
      headers: markFleetMail(
        new Headers({
          "content-type": "application/json",
          [OBJECT_HEADER]: `${issuer}/${runId.value}`,
        }),
        fleetMail
      ),
      method: request.method,
    })
  );

  return await auditPublicReply(capability, issuer, body, response);
};

export const workerHandler = (scan: typeof credentialMatches) => {
  const scanListed = listedScan(scan);

  return {
    async fetch(
      request: Request,
      env: LookupEvidenceEnv,
      ctx?: ExecutionContext
    ) {
      const background: Background = (task): void | Promise<void> => {
        if (ctx === undefined) {
          return task;
        }

        ctx.waitUntil(task);
      };

      let listed: ListedSubmission | undefined;

      try {
        return await respond(request, env, background, (submission, fleet) => {
          if (!fleet && fleetReachChecked(submission.capability)) {
            listed = submission;
          }
        });
      } finally {
        if (listed !== undefined) {
          await background(
            Effect.runPromise(
              scanListed(env.MISCHIEF_LISTED_SCAN, listed, (digests) =>
                Effect.tryPromise(
                  async () =>
                    await env.POSTBOX.getByName(POSTBOX_NAME).matchHashes(
                      digests
                    )
                )
              )
            )
          );
        }
      }
    },
  } satisfies ExportedHandler<Env>;
};

export default workerHandler(credentialMatches);
