// @effect-diagnostics asyncFunction:off -- Durable Object RPC is a Promise API.
import { DurableObject } from "cloudflare:workers";
import { Effect, Result } from "effect";

import { fleetDirectoryMode } from "./fleet-directory-mode.js";
import { fleetLookupCache } from "./fleet-lookup-cache.js";
import type { FleetLookupResult } from "./fleet-lookup-cache.js";
import { FleetRegistration } from "./fleet-registration.js";
import type { Env } from "./plan-run-object.js";

export const FLEET_DIRECTORY = "fleet-admission";

const unconfirmed = (retryAfter: number) =>
  ({
    peer: {
      code: "FleetDirectoryUnconfirmed",
      reason:
        "Rat King's projected directory is unconfirmed; ask the Mischief desk to check directory mode",
      retryAfter,
      status: 503,
    },
    source: "directory",
  }) as const;

export class FleetDirectory extends DurableObject<Env> {
  private readonly registration = FleetRegistration.ratKing(this.env);

  private readonly mode = fleetDirectoryMode(
    async () =>
      await Effect.runPromise(
        FleetRegistration.use(({ probe }) => probe).pipe(
          Effect.provide(this.registration)
        )
      ),
    Date.now
  );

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

  async peer(
    did: string,
    name: string,
    refresh?: number
  ): Promise<FleetLookupResult> {
    const mode = await this.mode();

    return mode.projected
      ? await this.lookup.peer(did, name, refresh)
      : unconfirmed(mode.retryAfter);
  }

  authenticated(did: string, generation: number) {
    this.lookup.authenticated(did, generation);
  }
}
