// @effect-diagnostics asyncFunction:off -- the cache shares in-flight Durable Object I/O promises.
import type { Document } from "@rat-king/mailbox-client/auth";

import type { FleetRefusalCode } from "./auth-refused.js";
import type { LookupCaptureAtSend } from "./fleet-lookup-evidence.js";

interface PublicPeer {
  readonly document: typeof Document.Type;
}

export type FleetPeer =
  | PublicPeer
  | {
      readonly code?: FleetRefusalCode | undefined;
      readonly reason: string;
      readonly retryAfter?: number | undefined;
      readonly status: 401 | 503;
    };

export interface FleetLookupResult {
  readonly peer: FleetPeer;
  readonly source: "cache" | "lookup" | "single-flight" | "busy" | "directory";
  readonly cachedFor?: number | undefined;
  readonly confirm?: number | undefined;
}

interface CachedPeer {
  readonly expiresAt: number;
  readonly generation: number;
  readonly peer: PublicPeer;
  readonly keySet: string;
  readonly refreshAfterFirstProof: number;
  readonly refreshDelay: number;
  refreshAfter: number;
}

const PUBLIC_TTL_MS = 600_000;

const MAX_ENTRIES = 1024;

const LOOKUP_LIMIT = 4;

const RESERVED_SLOTS = 1;

const BURST = 8;

const RESERVED_TOKENS = 2;

const REFILL_MS = 500;

const REFRESH_MIN_MS = 60_000;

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

const keySetOf = ({ document }: PublicPeer): string =>
  JSON.stringify(
    [...new Set(document.authentication)].toSorted().flatMap((id) => {
      const method = document.verificationMethod.find(
        (candidate) =>
          candidate.id === id && candidate.controller === document.id
      );

      return method === undefined
        ? []
        : [[id, method.publicKeyJwk.x, method.publicKeyJwk.y]];
    })
  );

const busy = {
  peer: {
    reason: "Mischief's local fleet lookup capacity is busy",
    retryAfter: 1,
    status: 503,
  },
  source: "busy",
} as const;

const coolingDown = (remainingMs: number) =>
  ({
    peer: {
      code: "FleetKeyRefreshCoolingDown",
      reason:
        "Mischief recently checked the fleet key and is backing off before checking again",
      retryAfter: Math.ceil(remainingMs / 1000),
      status: 503,
    },
    source: "cache",
  }) as const;

export const fleetLookupCache = (
  lookup: (
    did: string,
    name: string,
    capture?: LookupCaptureAtSend
  ) => Promise<FleetPeer>,
  now: () => number
) => {
  const verified = new Map<string, CachedPeer>();
  const unproved = new Map<string, CachedPeer>();

  const inFlight = new Map<
    string,
    Promise<{ peer: FleetPeer; confirm?: number }>
  >();

  const attempts = new Map<
    string,
    { readonly until: number; readonly starts: number }
  >();

  let generation = 0;
  let tokens = BURST;
  let last = now();
  let coldInFlight = 0;

  const charge = (did: string, time: number, reserved: number) => {
    const window = attempts.get(did);

    const current =
      window !== undefined && window.until > time
        ? window
        : { starts: 0, until: time + PER_DID_WINDOW_MS };

    if (current.starts >= PER_DID_LIMIT) {
      return false;
    }

    const at = Math.max(last, time);
    tokens = Math.min(BURST, tokens + (at - last) / REFILL_MS);
    last = at;

    if (tokens < 1 + reserved) {
      return false;
    }

    tokens -= 1;
    putBounded(attempts, did, {
      starts: current.starts + 1,
      until: current.until,
    });

    return true;
  };

  const remember = (
    did: string,
    result: PublicPeer,
    previous: CachedPeer | undefined,
    known: boolean,
    at: number
  ) => {
    const keySet = keySetOf(result);
    const unchanged = previous !== undefined && previous.keySet === keySet;

    const delay = unchanged
      ? Math.min(PUBLIC_TTL_MS, previous.refreshDelay * 2)
      : REFRESH_MIN_MS;

    const refreshAfter = at + delay;

    generation += 1;

    const entry = {
      expiresAt: now() + PUBLIC_TTL_MS,
      generation,
      keySet,
      peer: result,
      refreshAfter,
      refreshAfterFirstProof: previous === undefined ? at : refreshAfter,
      refreshDelay: delay,
    };

    if (known && unchanged) {
      putBounded(verified, did, entry);
    } else {
      verified.delete(did);
      putBounded(unproved, did, entry);
    }

    return { peer: result, confirm: entry.generation };
  };

  const peer = async (
    did: string,
    name: string,
    refresh?: number,
    captureAtSend?: LookupCaptureAtSend
  ): Promise<FleetLookupResult> => {
    const at = now();
    const proven = verified.get(did);
    const cached = proven ?? unproved.get(did);
    const pending = inFlight.get(did);
    const hasCurrent = cached !== undefined && cached.expiresAt > at;

    if (hasCurrent && cached.generation !== refresh) {
      return {
        peer: cached.peer,
        cachedFor: cached.generation,
        confirm: proven === undefined ? cached.generation : undefined,
        source: "cache",
      };
    }

    if (pending !== undefined) {
      return { ...(await pending), source: "single-flight" };
    }

    if (cached !== undefined && at < cached.refreshAfter) {
      return coolingDown(cached.refreshAfter - at);
    }

    const known = proven !== undefined;
    const tokensToLeave = known ? Number(hasCurrent) : RESERVED_TOKENS;

    if (
      inFlight.size >= LOOKUP_LIMIT ||
      (!known && coldInFlight >= LOOKUP_LIMIT - RESERVED_SLOTS) ||
      !charge(did, at, tokensToLeave)
    ) {
      return busy;
    }

    if (!known) {
      coldInFlight += 1;
    }

    const settled = lookup(did, name, captureAtSend)
      .then((result) => {
        if ("status" in result) {
          if (result.status === 401) {
            verified.delete(did);
            unproved.delete(did);
          }

          return { peer: result };
        }

        return remember(did, result, cached, known, at);
      })
      .finally(() => {
        inFlight.delete(did);

        if (!known) {
          coldInFlight -= 1;
        }
      });

    inFlight.set(did, settled);

    return { ...(await settled), source: "lookup" };
  };

  return {
    peer,
    retainedAttemptCount: () => attempts.size,
    authenticated: (did: string, confirmed: number) => {
      const entry = unproved.get(did);

      if (entry !== undefined && entry.generation === confirmed) {
        entry.refreshAfter = entry.refreshAfterFirstProof;
        unproved.delete(did);
        putBounded(verified, did, entry);
      }
    },
  };
};
