import { NodeServices } from "@effect/platform-node";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { Effect, Layer, Schedule, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { FetchHttpClient } from "effect/http";

import { LISTED_MATCHES, matchDigest, matchHasher } from "../src/match-hash.js";
import { fixtureBundle } from "./fixture-bundle.js";
import { postAs, prepare, start } from "./workerd.js";
import type { Workerd } from "./workerd.js";

const Hashed = Schema.Struct({
  hashKey: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}$/u)),
  hashes: Schema.Array(Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}$/u))),
  ok: Schema.Literal(true),
});

const hashed = Schema.decodeUnknownSync(Hashed, { onExcessProperty: "error" });

const texts = Arbitrary.array(
  Arbitrary.schema(Schema.String.check(Schema.isPattern(/^[ -~]{0,40}$/u))),
  { maxLength: 10, minLength: 2 }
);

const digestsOf = (values: readonly string[]) =>
  Effect.all(values.map((text) => matchDigest("github-token", text)));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the keyed hash", () => {
  it.effect.prop(
    "matches for the same text under one key, differs for another text, and changes with a new key",
    { values: texts },
    ({ values: drawn }) =>
      Effect.gen(function* keyed() {
        const values = [...new Set(drawn)];
        const digests = yield* digestsOf(values);
        const hasher = matchHasher();

        const first = hashed(yield* hasher(digests));
        const later = hashed(yield* hasher(digests.toReversed()));
        const restarted = hashed(yield* matchHasher()(digests));

        expect(later.hashKey).toBe(first.hashKey);
        expect(later.hashes.toReversed()).toEqual(first.hashes);
        expect(new Set(first.hashes).size).toBe(values.length);
        expect(restarted.hashKey).not.toBe(first.hashKey);
        expect(restarted.hashes).not.toEqual(first.hashes);
      })
  );

  it.effect("tells the same text apart when the kind differs", () =>
    Effect.gen(function* kinds() {
      const { hashes } = hashed(
        yield* matchHasher()([
          yield* matchDigest("labelled-secret", "x"),
          yield* matchDigest("github-token", "x"),
        ])
      );

      expect(hashes[0]).not.toBe(hashes[1]);
    })
  );

  it.effect("uses one key when the first calls arrive together", () =>
    Effect.gen(function* together() {
      const hasher = matchHasher();
      const digests = yield* digestsOf(["same"]);

      const answers = yield* Effect.all(
        Array.from({ length: 8 }, () => hasher(digests)),
        { concurrency: "unbounded" }
      );

      expect(
        new Set(answers.map((answer) => hashed(answer).hashKey)).size
      ).toBe(1);
      expect(
        new Set(answers.flatMap((answer) => hashed(answer).hashes)).size
      ).toBe(1);
    })
  );

  it.effect("makes one key, which can't be exported", () =>
    Effect.gen(function* sealed() {
      const made = vi.spyOn(crypto.subtle, "generateKey");

      const hasher = matchHasher();

      yield* hasher(yield* digestsOf(["a"]));
      yield* hasher(yield* digestsOf(["b"]));

      expect(made.mock.calls).toEqual([
        [{ hash: "SHA-256", name: "HMAC" }, false, ["sign"]],
      ]);
    })
  );

  it.effect("gives no hashes while WebCrypto fails, then recovers", () =>
    Effect.gen(function* recovers() {
      const hasher = matchHasher();
      const digests = yield* digestsOf(["a"]);

      vi.spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(
        new Error(`failed on ${digests[0]}`)
      );

      const failed = yield* hasher(digests);

      expect(failed.ok).toBe(false);
      expect(JSON.stringify(failed)).not.toContain(digests[0]);
      expect(hashed(yield* hasher(digests)).hashes).toHaveLength(1);
    })
  );

  it.effect("takes only a short list of SHA-256 digests", () =>
    Effect.gen(function* refusals() {
      const hasher = matchHasher();
      const [digest = ""] = yield* digestsOf(["a"]);

      const full = Array.from({ length: LISTED_MATCHES }, () => digest);

      expect(hashed(yield* hasher(full)).hashes).toHaveLength(LISTED_MATCHES);

      for (const refused of [
        [...full, digest],
        [digest.toUpperCase()],
        [digest.slice(1)],
        [`${digest}0`],
        [`${digest}\n`],
        [digest, "plain text from a brief"],
      ]) {
        const answer = yield* hasher(refused);

        expect(answer.ok, JSON.stringify(refused)).toBe(false);
        expect(JSON.stringify(answer)).not.toContain(digest.slice(1, 30));
        expect(JSON.stringify(answer)).not.toContain("plain text");
      }
    })
  );
});

const services = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const probe = (world: Workerd, path: string, digests: readonly string[]) =>
  postAs(world, `test/${path}`, digests, "").pipe(
    Effect.map(({ body }) => body)
  );

const watched = Schema.decodeUnknownSync(
  Schema.Struct({
    answer: Schema.JsonObject,
    touched: Schema.Array(Schema.String),
  })
);

const Reader = Schema.Struct({
  alarm: Schema.NullOr(Schema.Int),
  marks: Schema.NullOr(
    Schema.Struct({ retryAttempts: Schema.optionalKey(Schema.Int) })
  ),
});

const readerNow = (world: Workerd) =>
  probe(world, "reader", []).pipe(
    Effect.map((body) => Schema.decodeUnknownSync(Reader)(body)),
    Effect.map(({ alarm, marks }) => ({
      alarm,
      attempts: marks?.retryAttempts ?? 0,
    }))
  );

it.live(
  "hashing in the Postbox reads no storage and calls no network",
  () =>
    Effect.gen(function* quiet() {
      const world = yield* prepare(30_000, [], undefined, {
        bundle: yield* fixtureBundle("match-hash-worker.ts"),
      });

      yield* start(world);

      const digests = yield* digestsOf(["a", "b"]);

      const hash = watched(yield* probe(world, "hash", digests));
      const tally = watched(yield* probe(world, "tally", []));

      expect(hash).toMatchObject({ answer: { ok: true }, touched: [] });
      expect(tally.touched).toContain("sql");
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "a hashing failure leaves the Postbox reader and its alarm running",
  () =>
    Effect.gen(function* reading() {
      const world = yield* prepare(30_000, [], undefined, {
        bundle: yield* fixtureBundle("match-hash-worker.ts"),
        watchMail: { identity: "not an identity", port: 9 },
      });

      yield* start(world);

      const digests = yield* digestsOf(["a"]);

      for (const [path, sent] of [
        ["broken", digests],
        ["hash", ["not a digest"]],
      ] as const) {
        expect((yield* readerNow(world)).alarm).not.toBeNull();
        const { attempts } = yield* readerNow(world);

        const answer = JSON.stringify(yield* probe(world, path, sent));

        expect(answer).toContain('"ok":false');
        expect((yield* readerNow(world)).alarm).not.toBeNull();

        const later = yield* readerNow(world).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("50 millis"),
            while: (now) => now.attempts <= attempts,
          }),
          Effect.timeout("20 seconds")
        );

        expect(later.attempts).toBeGreaterThan(attempts);
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);
