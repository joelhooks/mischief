const PROBE_TTL_MS = 60_000;

const PROBE_RETRY_MS = 10_000;

export type FleetDirectoryObservation =
  | "projected"
  | "unconfirmed"
  | "retryable";

export const fleetDirectoryMode = (
  probe: () => Promise<FleetDirectoryObservation>,
  now: () => number
) => {
  let result: Promise<{ expiresAt: number; projected: boolean }> | undefined;
  let expiresAt = 0;

  const observe = (observation: FleetDirectoryObservation) => {
    expiresAt =
      now() + (observation === "retryable" ? PROBE_RETRY_MS : PROBE_TTL_MS);

    return { expiresAt, projected: observation === "projected" };
  };

  // @effect-diagnostics-next-line asyncFunction:off -- The probe shares its in-flight RPC Promise.
  return async () => {
    if (result === undefined || now() >= expiresAt) {
      expiresAt = Number.POSITIVE_INFINITY;
      result = probe()
        .catch(() => "retryable" as const)
        .then(observe);
    }

    const observed = await result;

    return {
      projected: observed.projected,
      retryAfter: Math.max(1, Math.ceil((observed.expiresAt - now()) / 1000)),
    };
  };
};
