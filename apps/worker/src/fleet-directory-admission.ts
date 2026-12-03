// @effect-diagnostics asyncFunction:off -- Fleet Directory admission shares Promise I/O with its Durable Object.
import type { fleetDirectoryMode } from "./fleet-directory-mode.js";
import type {
  fleetLookupCache,
  FleetLookupResult,
} from "./fleet-lookup-cache.js";
import type {
  FixtureLookupBinding,
  LookupWindow,
} from "./fleet-lookup-evidence.js";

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

const activeFixture = (window: LookupWindow | undefined, did: string) =>
  window?.active() === true && window.fixture.candidateDid === did
    ? window
    : undefined;

export const fixtureDigestChallenge = (
  window: LookupWindow | undefined,
  did: string
) => {
  const fixture = activeFixture(window, did);

  return fixture === undefined
    ? null
    : { correlationId: fixture.correlationId, expiresAt: fixture.expiresAt };
};

const boundFixture = (
  window: LookupWindow,
  did: string,
  binding?: FixtureLookupBinding
) => {
  if (
    window.fixture.candidateDid !== did ||
    binding?.correlationId !== window.correlationId
  ) {
    return null;
  }

  if (binding.tokenDigest === window.fixture.tokenDigest) {
    return window;
  }

  window.noteDigestMismatch();

  return null;
};

const recordFixedDecision = (
  fixture: LookupWindow,
  binding: FixtureLookupBinding | undefined,
  result: FleetLookupResult,
  cachedMode: boolean
) => {
  if (
    !cachedMode &&
    "code" in result.peer &&
    result.peer.code === "FleetKeyRefreshCoolingDown"
  ) {
    fixture.invalidate("FixtureLookupCoolingDown");
  } else if (
    cachedMode ||
    result.source === "cache" ||
    result.source === "single-flight"
  ) {
    fixture.recordCachedFixed(binding?.attempt, binding?.deadline);
  }
};

export const fleetDirectoryAdmission =
  (
    mode: ReturnType<typeof fleetDirectoryMode>,
    lookup: ReturnType<typeof fleetLookupCache>,
    window: () => LookupWindow | undefined
  ) =>
  async (
    did: string,
    name: string,
    refresh?: number,
    binding?: FixtureLookupBinding
  ): Promise<FleetLookupResult> => {
    const armed = window();

    if (armed?.active() !== true) {
      const ordinary = await mode.read();

      return ordinary.projected
        ? await lookup.peer(did, name, refresh)
        : unconfirmed(ordinary.retryAfter);
    }

    const fixture = boundFixture(armed, did, binding);
    const observation = await mode.readWithEvidence(armed);
    const attempt = binding?.attempt;

    if (!observation.projected) {
      if (observation.cached) {
        fixture?.recordCachedFixed(attempt, binding?.deadline);
      }

      return unconfirmed(observation.retryAfter);
    }

    const capture =
      fixture === null || observation.cached
        ? undefined
        : () => fixture.fixed(attempt, binding?.deadline);

    const result = await lookup.peer(did, name, refresh, capture);

    if (fixture !== null) {
      recordFixedDecision(fixture, binding, result, observation.cached);
    }

    return result;
  };
