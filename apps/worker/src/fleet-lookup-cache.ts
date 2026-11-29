// @effect-diagnostics asyncFunction:off -- the cache shares in-flight Durable Object I/O promises.
import type { Document } from "@rat-king/mailbox-client/auth";

export type FleetPeer =
  | { readonly document: typeof Document.Type }
  | { readonly reason: string; readonly status: 401 | 503 };

const REFUSED_TTL_MS = 60_000;

const PUBLIC_TTL_MS = 600_000;

const MAX_ENTRIES = 1024;

const LOOKUP_LIMIT = 4;

export const fleetLookupCache = (
  lookup: (did: string, name: string) => Promise<FleetPeer>,
  now: () => number
) => {
  const cache = new Map<
    string,
    { readonly expiresAt: number; readonly peer: FleetPeer }
  >();

  const inFlight = new Map<string, Promise<FleetPeer>>();

  return async (did: string, name: string) => {
    const cached = cache.get(did);

    if (cached !== undefined && cached.expiresAt > now()) {
      return { peer: cached.peer, source: "cache" };
    }

    const pending = inFlight.get(did);

    if (pending !== undefined) {
      return { peer: await pending, source: "single-flight" };
    }

    if (inFlight.size >= LOOKUP_LIMIT) {
      return {
        peer: {
          reason: "Rat King lookups are at capacity",
          status: 503 as const,
        },
        source: "busy",
      };
    }

    const settled = lookup(did, name)
      .then((peer) => {
        cache.delete(did);

        if (cache.size >= MAX_ENTRIES) {
          const oldest = cache.keys().next();

          if (oldest.done !== true) {
            cache.delete(oldest.value);
          }
        }

        cache.set(did, {
          expiresAt:
            now() + ("document" in peer ? PUBLIC_TTL_MS : REFUSED_TTL_MS),
          peer,
        });

        return peer;
      })
      .finally(() => {
        inFlight.delete(did);
      });

    inFlight.set(did, settled);

    return { peer: await settled, source: "lookup" };
  };
};
