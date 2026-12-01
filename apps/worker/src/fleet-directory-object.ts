// @effect-diagnostics asyncFunction:off -- Durable Object RPC is a Promise API.
import type { Document } from "@rat-king/mailbox-client/auth";
import { DurableObject } from "cloudflare:workers";
import { Effect, Result } from "effect";

import { fleetLookupCache } from "./fleet-lookup-cache.js";
import { FleetRegistration } from "./fleet-registration.js";
import type { Env } from "./plan-run-object.js";

export const FLEET_DIRECTORY = "fleet-admission";

export class FleetDirectory extends DurableObject<Env> {
  private readonly registration = FleetRegistration.ratKing(this.env);

  private readonly lookup = fleetLookupCache(
    async (did, name) =>
      await Effect.runPromise(
        FleetRegistration.use(({ peer }) => peer(did, name)).pipe(
          Effect.provide(this.registration),
          Effect.result,
          Effect.map((result) =>
            Result.isSuccess(result)
              ? { document: result.success }
              : {
                  code: result.failure.code,
                  reason: result.failure.reason,
                  status: result.failure.status,
                }
          )
        )
      ),
    Date.now
  );

  async peer(did: string, name: string, refresh?: number) {
    return await this.lookup.peer(did, name, refresh);
  }

  verified(document: typeof Document.Type, expiresAt: number) {
    this.lookup.verified(document, expiresAt);
  }
}
