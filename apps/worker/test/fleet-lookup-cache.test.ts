// @effect-diagnostics asyncFunction:off -- The cache's I/O and shared results are Promise APIs.
import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import { fleetLookupCache } from "../src/fleet-lookup-cache.js";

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
      const gate = Promise.withResolvers<undefined>();

      const { peer: lookup } = fleetLookupCache(
        async (did) => {
          calls.push(did);

          await gate.promise;

          return publicPeer(did);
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
      gate.resolve(undefined);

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
      ).toMatchObject({ peer: publicPeer("caller-0"), source: "cache" });
      expect(
        yield* Effect.promise(async () => await lookup("caller-4", "caller-4"))
      ).toMatchObject({ peer: publicPeer("caller-4"), source: "lookup" });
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
        async (did) => {
          calls += 1;

          return await Promise.resolve(publicPeer(did));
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
  "proved keys can refresh immediately but replacements keep the one-minute cooldown",
  {
    retries: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))
    ),
  },
  ({ retries }) =>
    Effect.gen(function* cooldown() {
      const did = "rotate";
      let now = 100;
      let calls = 0;

      const directory = fleetLookupCache(
        async () => {
          calls += 1;

          return await Promise.resolve(publicPeer(did));
        },
        () => now
      );

      const read = (version?: number) =>
        Effect.promise(async () => await directory.peer(did, did, version));

      const first = yield* read();
      expect(first.source).toBe("lookup");
      expect((yield* read()).cachedFor).toBeUndefined();
      directory.authenticated(did, first.confirm ?? -1);

      const cached = yield* read();
      const version = cached.cachedFor;
      expect(version).toBeDefined();
      const refreshed = yield* read(version);
      expect(refreshed.source).toBe("lookup");
      directory.authenticated(did, refreshed.confirm ?? -1);

      now = 60_099;

      for (let index = 0; index < retries; index += 1) {
        const hit = yield* read();
        expect(hit.source).toBe("cache");
        expect(hit.cachedFor).toBeUndefined();
      }

      expect(calls).toBe(2);
      now = 60_100;
      const eligible = yield* read();
      expect(eligible.cachedFor).toBeDefined();
      expect((yield* read(eligible.cachedFor)).source).toBe("lookup");
      expect(calls).toBe(3);
    })
);

it.effect.prop(
  "a DID exhausting two misses cannot spend another DID's global tokens",
  {
    retries: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: 50 }))
    ),
  },
  ({ retries }) =>
    Effect.gen(function* perDid() {
      let now = 0;
      const calls: string[] = [];

      const directory = fleetLookupCache(
        async (did) => {
          calls.push(did);

          return await Promise.resolve(
            did === "valid" ? publicPeer(did) : missing
          );
        },
        () => now
      );

      const read = (did: string) =>
        Effect.promise(async () => await directory.peer(did, did));

      for (let index = 0; index < retries; index += 1) {
        expect((yield* read("missing")).source).toBe(
          index < 2 ? "lookup" : "busy"
        );
      }

      expect((yield* read("valid")).source).toBe("lookup");
      expect(calls).toEqual(["missing", "missing", "valid"]);
      now = 59_999;
      expect((yield* read("missing")).source).toBe("busy");
      now = 60_000;
      expect((yield* read("missing")).source).toBe("lookup");
    })
);

it.effect(
  "unproved documents expire after ten minutes while misses are not cached",
  () =>
    Effect.gen(function* expiry() {
      let now = 0;

      const directory = fleetLookupCache(
        async (did) =>
          await Promise.resolve(did === "missing" ? missing : publicPeer(did)),
        () => now
      );

      const read = (did: string) =>
        Effect.promise(async () => await directory.peer(did, did));

      expect((yield* read("public")).source).toBe("lookup");
      expect((yield* read("public")).source).toBe("cache");
      expect((yield* read("missing")).source).toBe("lookup");
      expect((yield* read("missing")).source).toBe("lookup");
      now = 599_999;
      expect((yield* read("public")).source).toBe("cache");
      now = 600_000;
      expect((yield* read("public")).source).toBe("lookup");
    })
);
