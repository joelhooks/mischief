// @effect-diagnostics asyncFunction:off -- The cache's I/O and shared results are Promise APIs.
import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import { fleetLookupCache } from "../src/fleet-lookup-cache.js";
import type { FleetPeer } from "../src/fleet-lookup-cache.js";

const missing = { reason: "unknown", status: 401 } as const;

const publicPeer = (id: string) => ({
  document: {
    authentication: [],
    id,
    keyAgreement: [],
    verificationMethod: [],
  },
});

it.effect.prop(
  "a wave starts at most four distinct lookups; repeats share work and cache hits do not occupy a slot",
  {
    copies: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 25 }))
    ),
    distinct: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 50 }))
    ),
  },
  ({ copies, distinct }) =>
    Effect.gen(function* burst() {
      const calls: string[] = [];
      const gate = Promise.withResolvers<FleetPeer>();

      const { peer: lookup } = fleetLookupCache(
        async (did) => {
          calls.push(did);

          return await gate.promise;
        },
        () => 0
      );

      const names = Array.from(
        { length: distinct },
        (_, index) => `caller-${index}`
      );

      const results = names.map((did) =>
        Array.from({ length: copies }, async () => await lookup(did, did))
      );

      expect(calls).toEqual(names.slice(0, 4));
      gate.resolve(missing);

      const replies = yield* Effect.promise(
        async () =>
          await Promise.all(
            results.map(async (pending) => await Promise.all(pending))
          )
      );

      expect(replies.map((row) => row.map(({ source }) => source))).toEqual(
        names.map((_, index) =>
          index < 4
            ? [
                "lookup",
                ...Array.from({ length: copies - 1 }, () => "single-flight"),
              ]
            : Array.from({ length: copies }, () => "busy")
        )
      );
      expect(
        yield* Effect.promise(async () => await lookup("caller-0", "caller-0"))
      ).toEqual({ peer: missing, source: "cache" });
      expect(
        yield* Effect.promise(async () => await lookup("caller-4", "caller-4"))
      ).toMatchObject({ peer: missing, source: "lookup" });
    })
);

it.effect.prop(
  "cold misses consume a shared burst budget and refill at two per second",
  {
    extras: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 48 }))
    ),
  },
  ({ extras }) =>
    Effect.gen(function* bucket() {
      let now = 0;
      let calls = 0;

      const directory = fleetLookupCache(
        async () => {
          calls += 1;

          return await Promise.resolve(missing);
        },
        () => now
      );

      for (let index = 0; index < 8 + extras; index += 1) {
        const did = `burst-${index}`;

        const result = yield* Effect.promise(
          async () => await directory.peer(did, did)
        );

        expect(result.source).toBe(index < 8 ? "lookup" : "busy");
      }

      expect(calls).toBe(8);
      expect(
        (yield* Effect.promise(
          async () => await directory.peer("burst-0", "burst-0")
        )).source
      ).toBe("cache");
      now = 499;
      expect(
        (yield* Effect.promise(
          async () => await directory.peer("refill", "refill")
        )).source
      ).toBe("busy");
      now = 500;
      expect(
        (yield* Effect.promise(
          async () => await directory.peer("refill", "refill")
        )).source
      ).toBe("lookup");
      expect(
        (yield* Effect.promise(
          async () => await directory.peer("extra", "extra")
        )).source
      ).toBe("busy");
      expect(calls).toBe(9);
    })
);

it.effect.prop(
  "verified replacements keep the one-minute refresh cooldown",
  {
    retries: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))
    ),
  },
  ({ retries }) =>
    Effect.gen(function* cooldown() {
      const did = "rotate";
      const { document } = publicPeer(did);
      let now = 100;
      let calls = 0;

      const directory = fleetLookupCache(
        async () => {
          calls += 1;

          return await Promise.resolve(publicPeer(did));
        },
        () => now
      );

      directory.verified(document, 600_000);
      expect(
        (yield* Effect.promise(
          async () => await directory.peer(did, did, 600_000)
        )).source
      ).toBe("lookup");
      directory.verified(document, 600_100);
      now = 60_099;

      for (let index = 0; index < retries; index += 1) {
        expect(
          (yield* Effect.promise(
            async () => await directory.peer(did, did, 600_100)
          )).source
        ).toBe("cache");
      }

      expect(calls).toBe(1);
      now = 60_100;
      expect(
        (yield* Effect.promise(
          async () => await directory.peer(did, did, 600_100)
        )).source
      ).toBe("lookup");
      expect(calls).toBe(2);
    })
);

it.effect(
  "expires negative decisions after one minute and public documents after ten",
  () =>
    Effect.gen(function* expiry() {
      let now = 0;

      const { peer: lookup, verified } = fleetLookupCache(
        async (did) =>
          await Promise.resolve(did === "missing" ? missing : publicPeer(did)),
        () => now
      );

      const read = (did: string) =>
        Effect.promise(async () => await lookup(did, did));

      expect((yield* read("public")).source).toBe("lookup");
      const candidate = yield* read("public");
      expect(candidate.source).toBe("lookup");

      const proof = yield* "expiresAt" in candidate &&
      "document" in candidate.peer
        ? Effect.succeed({
            document: candidate.peer.document,
            expiresAt: candidate.expiresAt,
          })
        : Effect.die("expected an uncached public document");

      verified(proof.document, proof.expiresAt);

      expect((yield* read("missing")).source).toBe("lookup");

      now = 59_999;
      expect((yield* read("missing")).source).toBe("cache");
      now = 60_000;
      expect((yield* read("missing")).source).toBe("lookup");
      now = 599_999;
      expect((yield* read("public")).source).toBe("cache");
      now = 600_000;
      expect((yield* read("public")).source).toBe("lookup");
    })
);
