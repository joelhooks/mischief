// @effect-diagnostics asyncFunction:off -- the Worker's fetch handler is a Promise API.
import { peonCapabilityNames, watchCapabilityNames } from "@mischief/core";
import { mischiefApiSpec } from "@mischief/plan-run";
import { Documents, staticResolver } from "@rat-king/mailbox-client/auth";
import type { DocumentsValue } from "@rat-king/mailbox-client/auth";
import { Effect, Layer, Option, Result, Schema } from "effect";

import { serveDeskWake } from "./desk-waker-http.js";
import { servePeon } from "./peon-http.js";
import type { Env } from "./plan-run-object.js";
import { OBJECT_HEADER } from "./postbox-mail.js";
import { POSTBOX_NAME } from "./postbox-object.js";
import { READ_ONLY, replayLedger } from "./replay-ledger.js";
import { auditPublicReply, bodyRefusal } from "./reply-sender.js";
import { NO_RUN_ID, runIdOf } from "./run-address.js";
import {
  NO_SCHEDULE_ID,
  SCHEDULE_CAPABILITIES,
  scheduleIdOf,
} from "./schedule-address.js";
import { authenticate, NSID_PREFIX } from "./service-auth.js";
import type { AuthRefused } from "./service-auth.js";
import { thinkStatusHttp } from "./think-status-http.js";
import { thinkTelemetry } from "./think-telemetry.js";
import { serveWatch, watchApiSpec } from "./watch-http.js";

const NOT_CONFIGURED =
  "this Mischief host has no MISCHIEF_DID or no valid MISCHIEF_CALLERS (a JSON array of the allowed callers' DID documents), so it serves nobody. Ask the Mischief desk (pi-durable/desk) to deploy it with both";

const CallersFromJson = Schema.fromJsonString(Documents);

const servicesFor = (env: Env, callers: DocumentsValue) =>
  Layer.merge(
    staticResolver(callers),
    replayLedger((issuer) => env.SERVICE_TOKENS.getByName(issuer), READ_ONLY)
  );

const refused = (error: AuthRefused) =>
  Response.json({ error: error.reason }, { status: 401 });

declare const __BUNDLE_COMMIT__: string;

declare const __BUNDLE_VERSION__: string;

const VERSION_PATH = "/.well-known/rat-king/version";

const isVersionRequest = (request: Request) =>
  request.method === "GET" && new URL(request.url).pathname === VERSION_PATH;

export default {
  async fetch(request: Request, env: Env) {
    if (isVersionRequest(request)) {
      return Response.json({
        commit: __BUNDLE_COMMIT__,
        version: __BUNDLE_VERSION__,
      });
    }

    const callers = Schema.decodeUnknownOption(CallersFromJson)(
      env.MISCHIEF_CALLERS ?? ""
    );

    if (
      env.MISCHIEF_DID === undefined ||
      env.MISCHIEF_DID === "" ||
      Option.isNone(callers)
    ) {
      return Response.json({ error: NOT_CONFIGURED }, { status: 503 });
    }

    const { pathname } = new URL(request.url);

    const capability =
      pathname === "/openapi.json" ? "openApi" : pathname.slice(1);

    const caller = await Effect.runPromise(
      authenticate({
        audience: `${env.MISCHIEF_DID}#mischief`,
        authorization: request.headers.get("authorization"),
        lxm: `${NSID_PREFIX}${capability}`,
      }).pipe(Effect.result, Effect.provide(servicesFor(env, callers.value)))
    );

    if (Result.isFailure(caller)) {
      return refused(caller.failure);
    }

    if (request.method === "GET" && pathname === "/openapi.json") {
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

    if (capability === "inspectDeskWake") {
      return await serveDeskWake(request, env, caller.success.iss);
    }

    if (watchCapabilityNames.has(capability)) {
      return await serveWatch(request, env, caller.success.iss);
    }

    if (peonCapabilityNames.has(capability)) {
      return await servePeon(request, env, caller.success.iss, capability);
    }

    if (capability === "thinkStatus") {
      const { dispose, handler } = thinkStatusHttp(
        thinkTelemetry({
          cliproxyKey: env.MISCHIEF_CLIPROXY_KEY,
          cliproxyUrl: env.MISCHIEF_CLIPROXY_URL,
          model: env.MISCHIEF_MODEL,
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

    const body = await request.text();

    const refusal = bodyRefusal(capability, caller.success.iss, body, env);

    if (Option.isSome(refusal)) {
      return await auditPublicReply(
        capability,
        caller.success.iss,
        body,
        refusal.value
      );
    }

    if (SCHEDULE_CAPABILITIES.has(capability)) {
      const scheduleId = scheduleIdOf(body);

      if (Option.isNone(scheduleId)) {
        return Response.json({ error: NO_SCHEDULE_ID }, { status: 400 });
      }

      const name = `${caller.success.iss}/${scheduleId.value}`;

      return await env.SCHEDULE.get(env.SCHEDULE.idFromName(name)).fetch(
        new Request(request.url, {
          body,
          headers: {
            "content-type": "application/json",
            [OBJECT_HEADER]: name,
          },
          method: request.method,
        })
      );
    }

    const runId = runIdOf(body);

    if (Option.isNone(runId)) {
      return await auditPublicReply(
        capability,
        caller.success.iss,
        body,
        Response.json({ error: NO_RUN_ID }, { status: 400 })
      );
    }

    const run = env.PLAN_RUN.get(
      env.PLAN_RUN.idFromName(`${caller.success.iss}/${runId.value}`)
    );

    const response = await run.fetch(
      new Request(request.url, {
        body,
        headers: {
          "content-type": "application/json",
          [OBJECT_HEADER]: `${caller.success.iss}/${runId.value}`,
        },
        method: request.method,
      })
    );

    return await auditPublicReply(
      capability,
      caller.success.iss,
      body,
      response
    );
  },
} satisfies ExportedHandler<Env>;
