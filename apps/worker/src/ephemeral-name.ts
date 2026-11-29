const PROBE_OR_CANARY = /(?:^|[/_-])(?:probe|canary)(?:$|[/_-])/iu;

const PI_SESSION =
  /(?:^|\/)pi-(?:[0-9a-hjkmnp-tv-z]{26}|[0-9a-f]{8,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{5,12})$/iu;

export const ephemeralClass = (name: string) => {
  if (PROBE_OR_CANARY.test(name)) {
    return "probe/canary";
  }

  return PI_SESSION.test(name) ? "session" : undefined;
};
