import type { LookupCapture, LookupWindow } from "./fleet-lookup-evidence.js";

const PROBE_TTL_MS = 60_000;

const PROBE_RETRY_MS = 10_000;

export type FleetDirectoryObservation =
  | "projected"
  | "unconfirmed"
  | "retryable";

export const fleetDirectoryMode = (
  probe: (capture?: LookupCapture) => Promise<FleetDirectoryObservation>,
  now: () => number
) => {
  type Evidence = Pick<LookupWindow, "correlationId" | "probe">;

  let sample:
    | {
        readonly correlationId: string | undefined;
        readonly result: Promise<{ expiresAt: number; projected: boolean }>;
      }
    | undefined;

  let expiresAt = 0;

  const observe = (observation: FleetDirectoryObservation) => {
    expiresAt =
      now() + (observation === "retryable" ? PROBE_RETRY_MS : PROBE_TTL_MS);

    return { expiresAt, projected: observation === "projected" };
  };

  const current = (evidence?: Evidence) => {
    if (sample === undefined || now() >= expiresAt) {
      expiresAt = Number.POSITIVE_INFINITY;
      sample = {
        correlationId: evidence?.correlationId,
        result: probe(evidence?.probe())
          .catch(() => "retryable" as const)
          .then(observe),
      };
    }

    return sample;
  };

  const decision = (observed: { expiresAt: number; projected: boolean }) => ({
    projected: observed.projected,
    retryAfter: Math.max(1, Math.ceil((observed.expiresAt - now()) / 1000)),
  });

  // @effect-diagnostics-next-line asyncFunction:off -- Durable Object calls share the pending probe Promise.
  const read = async () => decision(await current().result);

  // @effect-diagnostics-next-line asyncFunction:off -- Evidence observes the same pending probe Promise.
  const readWithEvidence = async (window: Evidence) => {
    const { correlationId, result } = current(window);

    return {
      ...decision(await result),
      cached: correlationId !== window.correlationId,
    };
  };

  return { read, readWithEvidence };
};
