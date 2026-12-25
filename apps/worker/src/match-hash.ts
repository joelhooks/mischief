import { webCrypto } from "@mischief/plan-run";
import { Effect, Option, Schema } from "effect";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Hex } from "effect/encoding";

export const LISTED_MATCHES = 20;

const HASH_LENGTH = 8;

const decodeDigests = Schema.decodeOption(
  Schema.Array(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))).check(
    Schema.isMaxLength(LISTED_MATCHES)
  )
);

export type MatchHashes =
  | {
      readonly ok: true;
      readonly hashes: readonly string[];
      readonly hashKey: string;
    }
  | { readonly ok: false; readonly reason: string };

export const matchDigest = (kind: string, text: string) =>
  Digest.Digest.use((service) =>
    service.digestHex(
      Digest.sha256,
      new TextEncoder().encode(`${kind}\0${text}`)
    )
  ).pipe(Effect.provide(webCrypto));

const freshKey = Effect.gen(function* freshKey() {
  const key = yield* Effect.promise(
    // @effect-diagnostics-next-line asyncFunction:off -- WebCrypto makes keys through a Promise API.
    async () =>
      await crypto.subtle.generateKey(
        { hash: "SHA-256", name: "HMAC" },
        false,
        ["sign"]
      )
  );

  if ("privateKey" in key) {
    return yield* Effect.die("WebCrypto made a key pair for HMAC");
  }

  const label = yield* SecureRandom.SecureRandom.use((random) =>
    random.randomBytes(HASH_LENGTH / 2)
  );

  return { key, label: Hex.encode(label) };
}).pipe(Effect.provide(webCrypto));

const refused = (reason: string): MatchHashes => ({ ok: false, reason });

export const matchHasher = () => {
  let held: Effect.Success<typeof freshKey> | undefined;

  const firstKey = Effect.suspend(() =>
    held === undefined
      ? freshKey.pipe(
          Effect.map((made) => {
            held ??= made;

            return held;
          })
        )
      : Effect.succeed(held)
  );

  const keyedHashes = (digests: readonly string[]) =>
    Effect.gen(function* sign() {
      const { key, label } = yield* firstKey;

      const hashes = yield* Effect.all(
        digests.map((digest) =>
          Effect.promise(
            // @effect-diagnostics-next-line asyncFunction:off -- WebCrypto signs through a Promise API.
            async () =>
              await crypto.subtle.sign(
                "HMAC",
                key,
                new TextEncoder().encode(digest)
              )
          ).pipe(
            Effect.map((tag) =>
              Hex.encode(new Uint8Array(tag)).slice(0, HASH_LENGTH)
            )
          )
        )
      );

      return { hashKey: label, hashes, ok: true as const };
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed(
          refused(
            "WebCrypto could not hash the digests. The scan line goes out without hashes; nothing needs a retry."
          )
        )
      )
    );

  return (input: readonly string[]): Effect.Effect<MatchHashes> =>
    Option.match(decodeDigests(input), {
      onNone: () =>
        Effect.succeed(
          refused(
            `matchHashes takes a list of at most ${LISTED_MATCHES} SHA-256 digests, each 64 lowercase hex characters. Send only digests from matchDigest.`
          )
        ),
      onSome: keyedHashes,
    });
};
