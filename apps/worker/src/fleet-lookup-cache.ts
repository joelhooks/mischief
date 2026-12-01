// @effect-diagnostics asyncFunction:off -- the cache shares in-flight Durable Object I/O promises.
import type { Document } from "@rat-king/mailbox-client/auth";

interface PublicPeer {
  readonly document: typeof Document.Type;
}

export type FleetPeer =
  | PublicPeer
  | {
      readonly code?: "NotRegistered" | undefined;
      readonly reason: string;
      readonly status: 401 | 503;
    };

interface LookupResult {
  readonly peer: FleetPeer;
  readonly source: "cache" | "lookup" | "single-flight" | "busy";
  readonly cachedFor?: number | undefined;
  readonly confirm?: number | undefined;
}

interface CachedPeer {
  readonly expiresAt: number;
  readonly generation: number;
  readonly peer: PublicPeer;
  authentic: boolean;
  refreshAfter: number;
}

const PUBLIC_TTL_MS = 600_000;

const MAX_ENTRIES = 1024;

const LOOKUP_LIMIT = 4;

const COLD_BURST = 8;

const REFILL_MS = 500;

const REFRESH_COOLDOWN_MS = 60_000;

const PER_DID_LIMIT = 2;

const PER_DID_WINDOW_MS = 60_000;

const putBounded = <A>(entries: Map<string, A>, did: string, entry: A) => {
  entries.delete(did);

  if (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next();

    if (oldest.done !== true) {
      entries.delete(oldest.value);
    }
  }

  entries.set(did, entry);
};

const busy = {
  peer: {
    reason: "Mischief's local fleet lookup capacity is busy",
    status: 503,
  },
  source: "busy",
} as const;

export const fleetLookupCache = (
  lookup: (did: string, name: string) => Promise<FleetPeer>,
  now: () => number
) => {
  const cache = new Map<string, CachedPeer>();

  const inFlight = new Map<
    string,
    Promise<{ peer: FleetPeer; confirm?: number }>
  >();

  const attempts = new Map<
    string,
    { readonly until: number; readonly starts: number }
  >();

  let generation = 0;
  let tokens = COLD_BURST;
  let last = now();

  const charge = (did: string, time: number) => {
    const window = attempts.get(did);

    const current =
      window !== undefined && window.until > time
        ? window
        : { starts: 0, until: time + PER_DID_WINDOW_MS };

    if (current.starts >= PER_DID_LIMIT) {
      return false;
    }

    const at = Math.max(last, time);
    tokens = Math.min(COLD_BURST, tokens + (at - last) / REFILL_MS);
    last = at;

    if (tokens < 1) {
      return false;
    }

    tokens -= 1;
    putBounded(attempts, did, {
      starts: current.starts + 1,
      until: current.until,
    });

    return true;
  };

  const peer = async (
    did: string,
    name: string,
    refresh?: number
  ): Promise<LookupResult> => {
    const at = now();
    const cached = cache.get(did);
    const pending = inFlight.get(did);

    if (cached !== undefined && cached.expiresAt > at) {
      const mayRefresh =
        at >= cached.refreshAfter &&
        (cached.authentic ||
          at >= cached.expiresAt - PUBLIC_TTL_MS + REFRESH_COOLDOWN_MS);

      if (cached.generation === refresh && pending !== undefined) {
        return { ...(await pending), source: "single-flight" };
      }

      if (!mayRefresh || cached.generation !== refresh) {
        return {
          peer: cached.peer,
          cachedFor: mayRefresh ? cached.generation : undefined,
          confirm: cached.authentic ? undefined : cached.generation,
          source: "cache",
        };
      }
    }

    if (pending !== undefined) {
      return { ...(await pending), source: "single-flight" };
    }

    if (inFlight.size >= LOOKUP_LIMIT || !charge(did, at)) {
      return busy;
    }

    const isRefresh = cached !== undefined && cached.generation === refresh;
    const refreshAfter = isRefresh ? at + REFRESH_COOLDOWN_MS : at;

    if (isRefresh) {
      cached.refreshAfter = refreshAfter;
    }

    const settled = lookup(did, name)
      .then((result) => {
        if ("status" in result) {
          if (result.status === 401) {
            cache.delete(did);
          }

          return { peer: result };
        }

        const expiresAt = now() + PUBLIC_TTL_MS;
        generation += 1;
        putBounded(cache, did, {
          authentic: false,
          expiresAt,
          generation,
          peer: result,
          refreshAfter,
        });

        return { peer: result, confirm: generation };
      })
      .finally(() => {
        inFlight.delete(did);
      });

    inFlight.set(did, settled);

    return { ...(await settled), source: "lookup" };
  };

  return {
    peer,
    authenticated: (did: string, confirmed: number) => {
      const entry = cache.get(did);

      if (entry !== undefined && entry.generation === confirmed) {
        entry.authentic = true;
      }
    },
  };
};
