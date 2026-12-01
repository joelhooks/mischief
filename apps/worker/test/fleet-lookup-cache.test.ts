// @effect-diagnostics asyncFunction:off -- The cache's I/O and shared results are Promise APIs.
import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import { fleetLookupCache } from "../src/fleet-lookup-cache.js";

const missing = { reason: "unknown", status: 401 } as const;

const publicPeer = (id: string, x = "fixture") => ({
  document: {
    authentication: [`${id}#atproto`],
    id,
    keyAgreement: [],
    verificationMethod: [
      {
        controller: id,
        id: `${id}#atproto`,
        publicKeyJwk: {
          crv: "P-256" as const,
          kty: "EC" as const,
          x,
          y: "fixture",
        },
      },
    ],
  },
});

it.effect.prop(
  "a wave uses at most three cold slots; repeats share work and cache hits use no slot",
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

      expect(calls).toEqual(names.slice(0, 3));
      gate.resolve(undefined);

      const replies = yield* Effect.promise(
        async () =>
          await Promise.all(
            results.map(async (pending) => await Promise.all(pending))
          )
      );

      expect(replies.map((row) => row.map(({ source }) => source))).toEqual(
        names.map((_, index) =>
          index < 3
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
  "cold misses stop at the six-token share of the burst and refill at two per second",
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

      for (let index = 0; index < 6 + extras; index += 1) {
        const did = `burst-${index}`;

        const result = yield* Effect.promise(
          async () => await directory.peer(did, did)
        );

        expect(result.source).toBe(index < 6 ? "lookup" : "busy");
      }

      expect(calls).toBe(6);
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
      expect(calls).toBe(7);
    })
);

it.effect.prop(
  "proved keys can refresh immediately but verified replacements keep one minute between lookups",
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

          return await Promise.resolve(publicPeer(did, String(calls)));
        },
        () => now
      );

      const read = (version?: number) =>
        Effect.promise(async () => await directory.peer(did, did, version));

      const first = yield* read();
      expect(first.source).toBe("lookup");
      expect((yield* read(first.confirm)).peer).toMatchObject({
        code: "FleetKeyRefreshCoolingDown",
        status: 503,
      });
      directory.authenticated(did, first.confirm ?? -1);

      const cached = yield* read();
      const version = cached.cachedFor;
      expect(version).toBeDefined();
      const refreshed = yield* read(version);
      expect(refreshed).toMatchObject({
        peer: publicPeer(did, "2"),
        source: "lookup",
      });
      directory.authenticated(did, refreshed.confirm ?? -1);

      now = 60_099;

      for (let index = 0; index < retries; index += 1) {
        const hit = yield* read();
        expect(hit.source).toBe("cache");
        expect((yield* read(hit.cachedFor)).peer).toMatchObject({
          code: "FleetKeyRefreshCoolingDown",
          status: 503,
        });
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

it.effect.prop(
  "no wave of unproved documents can evict a verified desk's key",
  {
    extra: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 }))
    ),
  },
  ({ extra }) =>
    Effect.gen(function* protectedCache() {
      let now = 0;

      const directory = fleetLookupCache(
        async (did) => await Promise.resolve(publicPeer(did)),
        () => now
      );

      const read = (did: string) =>
        Effect.promise(async () => await directory.peer(did, did));

      const first = yield* read("verified");
      directory.authenticated("verified", first.confirm ?? -1);

      for (let index = 0; index < 1024 + extra; index += 1) {
        now += 500;
        expect((yield* read(`unproved-${index}`)).source).toBe("lookup");
      }

      expect(yield* read("verified")).toMatchObject({
        peer: publicPeer("verified"),
        source: "cache",
      });
      now += 500;
      expect((yield* read("unproved-0")).source).toBe("lookup");
    }),
  { arbitrary: { runs: 10 } }
);

it.effect(
  "the per-DID attempt history stays at 1,024 even across distinct uncached refusals",
  () =>
    Effect.gen(function* boundedHistory() {
      let now = 0;

      const directory = fleetLookupCache(
        async () => await Promise.resolve(missing),
        () => now
      );

      for (let index = 0; index < 1152; index += 1) {
        const did = `missing-${index}`;
        now += 500;
        expect(
          (yield* Effect.promise(async () => await directory.peer(did, did)))
            .source
        ).toBe("lookup");
      }

      expect(directory.retainedAttemptCount()).toBeLessThanOrEqual(1024);
    })
);

it.effect.prop(
  "unchanged refreshes double the wait up to ten minutes even between valid logins",
  {
    probes: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 }))
    ),
  },
  ({ probes }) =>
    Effect.gen(function* backoff() {
      let now = 0;
      const lookups: number[] = [];

      const directory = fleetLookupCache(
        async (did) => {
          lookups.push(now);

          return await Promise.resolve(publicPeer(did));
        },
        () => now
      );

      const did = "desk";

      const read = (generation?: number) =>
        Effect.promise(async () => await directory.peer(did, did, generation));

      const first = yield* read();
      directory.authenticated(did, first.confirm ?? -1);
      let current = yield* read(first.confirm);

      for (const wait of [120_000, 240_000, 480_000, 600_000, 600_000]) {
        const started = now;
        directory.authenticated(did, current.confirm ?? -1);

        for (let index = 0; index < probes; index += 1) {
          now = started + Math.floor(((index + 1) * (wait - 1)) / probes);
          expect((yield* read(current.confirm)).peer).toMatchObject({
            code: "FleetKeyRefreshCoolingDown",
            status: 503,
          });
        }

        now = started + wait;
        current = yield* read(current.confirm);
        expect(current.source).toBe("lookup");
      }

      expect(lookups).toEqual([
        0, 0, 120_000, 360_000, 840_000, 1_440_000, 2_040_000,
      ]);
      directory.authenticated(did, current.confirm ?? -1);
      now += 60_000;
      expect((yield* read(current.confirm)).peer).toMatchObject({
        retryAfter: 540,
        status: 503,
      });
      now += 539_999;
      expect((yield* read(current.confirm)).peer).toMatchObject({
        retryAfter: 1,
        status: 503,
      });
      now += 1;
      expect((yield* read(current.confirm)).source).toBe("lookup");
    })
);

it.effect(
  "an expired verified key can retry a transient provider failure without cooling down",
  () =>
    Effect.gen(function* retryExpired() {
      let now = 0;
      let calls = 0;

      const unavailable = {
        reason: "Rat King unavailable",
        status: 503,
      } as const;

      const directory = fleetLookupCache(
        async (did) => {
          calls += 1;

          return await Promise.resolve(
            calls === 2 ? unavailable : publicPeer(did)
          );
        },
        () => now
      );

      const did = "desk";

      const read = () =>
        Effect.promise(async () => await directory.peer(did, did));

      const first = yield* read();
      directory.authenticated(did, first.confirm ?? -1);
      now = 600_000;
      expect((yield* read()).peer).toEqual(unavailable);
      expect(yield* read()).toMatchObject({
        peer: publicPeer(did),
        source: "lookup",
      });
      expect(calls).toBe(3);
    })
);

it.effect(
  "changing only key agreement keeps the backoff, but changing a signing key starts a new cooldown",
  () =>
    Effect.gen(function* compareSigningKeys() {
      const did = "desk";
      const sign = `${did}#atproto`;
      const encrypt = `${did}#encryption`;

      const key = (id: string, x: string) => ({
        controller: did,
        id,
        publicKeyJwk: {
          crv: "P-256" as const,
          kty: "EC" as const,
          x,
          y: "fixture",
        },
      });

      const peer = (signing: string, encryption: string) => ({
        document: {
          id: did,
          authentication: [sign],
          keyAgreement: [encrypt],
          verificationMethod: [key(sign, signing), key(encrypt, encryption)],
        },
      });

      let now = 0;
      let offered = peer("sign-1", "encrypt-1");

      const directory = fleetLookupCache(
        async () => await Promise.resolve(offered),
        () => now
      );

      const read = (refresh?: number) =>
        Effect.promise(async () => await directory.peer(did, did, refresh));

      const first = yield* read();
      directory.authenticated(did, first.confirm ?? -1);
      offered = peer("sign-1", "encrypt-2");
      const same = yield* read(first.confirm);
      expect(same.source).toBe("lookup");
      now = 60_000;
      expect((yield* read(same.confirm)).peer).toMatchObject({ status: 503 });
      now = 120_000;
      offered = peer("sign-2", "encrypt-2");
      const rotated = yield* read(same.confirm);
      expect(rotated.peer).toEqual(offered);
      now = 180_000;
      expect((yield* read(rotated.confirm)).source).toBe("lookup");
    })
);

it.effect.prop(
  "reject-triggered refreshes leave a token for a verified desk whose document expired",
  {
    extras: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 24 }))
    ),
  },
  ({ extras }) =>
    Effect.gen(function* measureReserve() {
      let now = 0;

      const directory = fleetLookupCache(
        async (did) => await Promise.resolve(publicPeer(did)),
        () => now
      );

      const read = (did: string, refresh?: number) =>
        Effect.promise(async () => await directory.peer(did, did, refresh));

      const desk = yield* read("expiry-desk");
      directory.authenticated("expiry-desk", desk.confirm ?? -1);
      now = 500_000;
      const victims = ["victim-one", "victim-two"];

      for (const did of victims) {
        const seeded = yield* read(did);
        directory.authenticated(did, seeded.confirm ?? -1);
      }

      now = 600_000;

      for (let index = 0; index < 6 + extras; index += 1) {
        expect((yield* read(`cold-${index}`)).source).toBe(
          index < 6 ? "lookup" : "busy"
        );
      }

      let rejectStarts = 0;

      for (const did of victims) {
        const hit = yield* read(did);
        expect(hit.cachedFor).toBeDefined();
        const refusedKey = yield* read(did, hit.cachedFor);
        rejectStarts += Number(refusedKey.source === "lookup");
      }

      const renewal = yield* read("expiry-desk");
      expect(
        { rejectStarts, expiryLookup: renewal.source },
        `reject-triggered starts: ${rejectStarts}; expiry lookup: ${renewal.source}`
      ).toEqual({ rejectStarts: 1, expiryLookup: "lookup" });
    })
);

it.effect.prop(
  "a verified desk can refresh while distinct cold DIDs fill both the cold slots and cold tokens",
  {
    extras: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))
    ),
  },
  ({ extras }) =>
    Effect.gen(function* reserve() {
      const hold = Promise.withResolvers<undefined>();
      const calls: string[] = [];

      const directory = fleetLookupCache(
        async (did) => {
          calls.push(did);

          if (did.startsWith("pending-")) {
            await hold.promise;
          }

          return did === "desk" ? publicPeer(did) : missing;
        },
        () => 0
      );

      const read = async (did: string, refresh?: number) =>
        await directory.peer(did, did, refresh);

      const desk = yield* Effect.promise(async () => await read("desk"));
      directory.authenticated("desk", desk.confirm ?? -1);

      for (const did of ["cold-one", "cold-two"]) {
        expect(
          (yield* Effect.promise(async () => await read(did))).source
        ).toBe("lookup");
      }

      const attempts = Array.from(
        { length: extras + 3 },
        async (_, index) => await read(`pending-${index}`)
      );

      const blocked = yield* Effect.promise(
        async () => await read("unrelated")
      );

      const rotated = yield* Effect.promise(
        async () => await read("desk", desk.confirm)
      );

      hold.resolve(undefined);

      const replies = yield* Effect.promise(
        async () => await Promise.all(attempts)
      );

      expect(blocked.source).toBe("busy");
      expect(replies.slice(0, 3).map(({ source }) => source)).toEqual([
        "lookup",
        "lookup",
        "lookup",
      ]);
      expect(replies.slice(3).every(({ source }) => source === "busy")).toBe(
        true
      );
      expect(rotated).toMatchObject({
        source: "lookup",
        peer: publicPeer("desk"),
      });
      expect(calls).toEqual([
        "desk",
        "cold-one",
        "cold-two",
        "pending-0",
        "pending-1",
        "pending-2",
        "desk",
      ]);
    })
);
