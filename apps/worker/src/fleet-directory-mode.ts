const PROBE_TTL_MS = 60_000;

export const fleetDirectoryMode = (
  probe: () => Promise<boolean>,
  now: () => number
) => {
  let result: Promise<boolean> | undefined;
  let expiresAt = 0;

  const observe = (projected: boolean) => {
    expiresAt = now() + PROBE_TTL_MS;

    return projected;
  };

  // @effect-diagnostics-next-line asyncFunction:off -- The probe shares its in-flight RPC Promise.
  return async () => {
    if (result === undefined || now() >= expiresAt) {
      expiresAt = Number.POSITIVE_INFINITY;
      result = probe()
        .catch(() => false)
        .then(observe);
    }

    return await result;
  };
};
