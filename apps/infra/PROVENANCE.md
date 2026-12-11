# Caller generator provenance

Rat King's [`ephemeralName`](https://github.com/joelhooks/rat-king/blob/5fa7103/packages/ratking-client/src/directory-view.ts#L16-L20) hides entries from the default list. It does not decide who can call Mischief. The Worker relies on the directory and its existing admission checks, not on words in the caller's name.

The [caller generator](./generate-callers.ts) keeps Rat King's Pi session pattern but narrows the probe and canary filter on purpose. The probe and canary suffix rule matches only a final segment of `probe` or `canary`, optionally followed by a hyphen and an eight-or-more-character hex suffix or a Crockford ULID. Real desks, workers, and relays can have `probe` or `canary` in their names. The generator counts skipped entries by class and never filters the trusted seed.

The generator also excludes `rat-king-relay-canary/` names as round-trip test signers, per Servo’s Dec 11 gen 3 ruling.
