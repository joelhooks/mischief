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

  const inFlight = new Map<
    string,
    Promise<{ peer: FleetPeer; expiresAt: number }>
  >();

  const negatives = new Map<
    string,
    { readonly expiresAt: number; readonly peer: FleetPeer }
  >();

  const remember = (
    entries: typeof cache,
    did: string,
    peer: FleetPeer,
    expiresAt: number
  ) => {
    if (expiresAt <= now() || (entries.get(did)?.expiresAt ?? 0) >= expiresAt) {
      return;
    }

    entries.delete(did);

    if (entries.size >= MAX_ENTRIES) {
      const oldest = entries.keys().next();

      if (oldest.done !== true) {
        entries.delete(oldest.value);
      }
    }

    entries.set(did, { expiresAt, peer });
  };

  const peer = async (did: string, name: string) => {
    const cached = cache.get(did);
    const negative = negatives.get(did);

    if (cached !== undefined && cached.expiresAt > now()) {
      return { peer: cached.peer, source: "cache" };
    }

    if (negative !== undefined && negative.expiresAt > now()) {
      return { peer: negative.peer, source: "cache" };
    }

    const pending = inFlight.get(did);

    if (pending !== undefined) {
      return { ...(await pending), source: "single-flight" };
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
      .then((result) => {
        const expiresAt = now() + PUBLIC_TTL_MS;

        if ("status" in result && result.status === 401) {
          remember(negatives, did, result, now() + REFUSED_TTL_MS);
        }

        return { peer: result, expiresAt };
      })
      .finally(() => {
        inFlight.delete(did);
      });

    inFlight.set(did, settled);

    return { ...(await settled), source: "lookup" };
  };

  return {
    peer,
    verified: (document: typeof Document.Type, expiresAt: number) => {
      remember(cache, document.id, { document }, expiresAt);
    },
  };
};
