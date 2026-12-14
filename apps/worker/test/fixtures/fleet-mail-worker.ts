import { Schema } from "effect";

import { MAX_FLEET_BODY_BYTES } from "../../src/fleet-body.js";
import { OBJECT_HEADER } from "../../src/postbox-mail.js";
// @effect-diagnostics asyncFunction:off -- This workerd test fixture calls Durable Objects through fetch.
import worker from "../../src/worker.js";

export {
  DeskWaker,
  FleetDirectory,
  PlanRun,
  Schedule,
  Postbox,
  ServiceTokenLedger,
  CallerThinks,
  WatchObject,
} from "../../src/worker.js";

export default {
  async fetch(request: Request, env: Parameters<typeof worker.fetch>[1]) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/test/body/")) {
      url.pathname = url.pathname.slice("/test/body".length);
      const routed = new Request(url, request);

      if (url.searchParams.has("oversized")) {
        routed.headers.set("content-length", String(MAX_FLEET_BODY_BYTES + 1));
      }

      const response = await worker.fetch(routed, env);

      const result = Schema.decodeUnknownSync(Schema.Json)(
        await response.json()
      );

      return Response.json(
        { bodyUsed: routed.bodyUsed, result },
        { status: response.status }
      );
    }

    const name = request.headers.get(OBJECT_HEADER);

    if (name === null || !url.pathname.startsWith("/test/")) {
      return await worker.fetch(request, env);
    }

    url.pathname = url.pathname.slice("/test".length);
    const target = url.pathname === "/submitPlan" ? env.PLAN_RUN : env.SCHEDULE;

    return await target
      .get(target.idFromName(name))
      .fetch(new Request(url, request));
  },
};
