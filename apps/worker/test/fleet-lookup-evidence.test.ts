// @effect-diagnostics asyncFunction:off -- Fixtures drive Promise-based Directory I/O and delayed acknowledgments.
import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import {
  fixtureDigestChallenge,
  fleetDirectoryAdmission,
} from "../src/fleet-directory-admission.js";
import { fleetDirectoryMode } from "../src/fleet-directory-mode.js";
import { fleetLookupCache } from "../src/fleet-lookup-cache.js";
import {
  armedLookupWindow,
  fixtureLookupBeforeDeadline,
  peerWithFixtureBinding,
  tokenDigestOf,
} from "../src/fleet-lookup-evidence.js";
import type {
  CompletedLookup,
  LookupCapture,
} from "../src/fleet-lookup-evidence.js";
import { classifiedLookup } from "../src/fleet-peer.js";
import { freshCaller } from "./callers.js";

const did = "did:web:example.unregistered.pi.ratking-fleet.invalid";

const name = "example/unregistered";

const failure = {
  code: "NotRegistered",
  reason: "Not registered",
  status: 401,
} as const;

const raw = { t0: 0, t1: 1, upstreamStatus: 404, upstreamTag: "NotRegistered" };

const correlationId = "09730ae5-2927-41cc-abb0-e353d6d49519";

const arm = {
  correlationId,
  expiresAt: 90_000,
  issuerCommit: "b".repeat(40),
  serviceDid: "did:web:mischief.example.invalid",
};

const binding = { correlationId, tokenDigest: "9".repeat(64) };

const immediate = async (write: () => CompletedLookup) =>
  await Promise.resolve().then(write);

const fixture = (schedule = immediate) => {
  let now = 0;
  const writes: Promise<void>[] = [];
  const clock = () => now;

  const window = armedLookupWindow(
    arm,
    { candidateDid: did, tokenDigest: binding.tokenDigest },
    clock,
    {
      background: (task) => {
        writes.push(task);
      },
      schedule,
    }
  );

  return {
    advance: (at: number) => {
      now = at;
    },
    clock,
    drain: () => Effect.promise(async () => await Promise.all(writes)),
    window,
    writes,
  };
};

const projected = async (capture?: LookupCapture) => {
  capture?.complete("did:web:probe.example.invalid", raw);

  return await Promise.resolve("projected" as const);
};

it.effect("hashes only the exact compact bearer token as lowercase hex", () =>
  Effect.gen(function* literalDigest() {
    const digest = yield* Effect.promise(
      async () => await tokenDigestOf("Bearer eyJhbGciOiJFUzI1NiJ9.e30.c2ln")
    );

    expect(digest).toBe(
      "136b6d38d875b03d73c075c513c7c7db54864399b2eb9211625f3b2964a9bbda"
    );
  })
);

it.effect(
  "a second fresh probe in the same window leaves the first record intact",
  () =>
    Effect.gen(function* repeatedProbe() {
      const evidence = fixture();
      const captures: (string | undefined)[] = [];

      const mode = fleetDirectoryMode(async (capture) => {
        captures.push(capture?.correlationId);
        capture?.complete(
          `did:web:probe-${captures.length}.example.invalid`,
          raw
        );

        return await Promise.resolve("projected" as const);
      }, evidence.clock);

      yield* Effect.promise(
        async () => await mode.readWithEvidence(evidence.window)
      );
      yield* evidence.drain();
      evidence.advance(60_000);
      yield* Effect.promise(
        async () => await mode.readWithEvidence(evidence.window)
      );
      yield* evidence.drain();

      expect(captures).toEqual([correlationId, undefined]);
      expect(evidence.window.read()).toMatchObject({
        status: "incomplete",
        records: [
          {
            kind: "freshProbe",
            candidateDid: "did:web:probe-1.example.invalid",
          },
        ],
      });
    })
);

it.effect.each(["freshProbe", "fixedFixture"] as const)(
  "a %s timeout cannot publish a classified-late upstream reply",
  (kind) =>
    Effect.gen(function* lateClassification() {
      const evidence = fixture();
      const reached = yield* Deferred.make<undefined>();

      const outcome = yield* classifiedLookup(
        (observe) =>
          Effect.gen(function* response() {
            yield* Effect.sync(() => observe?.()?.complete(did, raw));
            yield* Deferred.succeed(reached, undefined);

            return yield* Effect.never;
          }),
        kind === "freshProbe" ? evidence.window.probe : evidence.window.fixed,
        Effect.succeed("timed out")
      ).pipe(Effect.forkChild);

      yield* Deferred.await(reached);
      yield* TestClock.adjust(3000);
      expect(yield* Fiber.join(outcome)).toBe("timed out");
      yield* evidence.drain();
      expect(evidence.window.read()).toEqual({
        reason: `sendFailed:${kind}`,
        records: [],
        status: "invalid",
      });
    })
);

it.effect(
  "a reserved lookup that fails before sending invalidates only the evidence",
  () =>
    Effect.gen(function* beforeSend() {
      const evidence = fixture();
      const preSendFailure = "name resolution failed before sending";

      const outcome = yield* classifiedLookup(
        () => Effect.fail(preSendFailure),
        evidence.window.fixed,
        Effect.fail("timed out")
      ).pipe(Effect.flip);

      expect(outcome).toBe(preSendFailure);
      expect(evidence.window.probe()).toBeUndefined();
      expect(evidence.window.read()).toEqual({
        reason: "sendFailed:fixedFixture",
        records: [],
        status: "invalid",
      });
    })
);

it.effect(
  "an arrived late fixture RPC cannot confirm its staged 404 after the Worker deadline",
  () =>
    Effect.gen(function* lateRpc() {
      const evidence = fixture();
      const classified = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const arrived = Promise.withResolvers<boolean>();
      const ordinary = { peer: failure, source: "lookup" } as const;

      const confirm = async (id: string, attempt: string) => {
        expect(id).toBe(correlationId);
        evidence.window.confirm(attempt);
        await Promise.resolve();
      };

      const port = {
        peer: async () =>
          await Promise.resolve({
            challenge: { correlationId, expiresAt: arm.expiresAt },
          }),
        peerWithEvidence: async (
          _did: string,
          _name: string,
          _refresh: number | undefined,
          bound: { readonly attempt: string; readonly deadline?: number }
        ) => {
          evidence.window
            .fixed(bound.attempt, bound.deadline)
            ?.complete(did, raw);
          classified.resolve(undefined);
          await release.promise;

          return ordinary;
        },
        confirmLookupEvidence: confirm,
      };

      const outcome = yield* fixtureLookupBeforeDeadline(
        async (signal) => {
          const result = await peerWithFixtureBinding(
            port,
            did,
            name,
            undefined,
            async () => await Promise.resolve(binding.tokenDigest),
            evidence.clock,
            signal
          );

          arrived.resolve(result.peer === failure);

          return result;
        },
        () => "unavailable",
        () => "timed out"
      ).pipe(
        Effect.tap(({ confirmEvidence }) =>
          Effect.promise(async () => await confirmEvidence?.())
        ),
        Effect.flip,
        Effect.forkChild
      );

      yield* Effect.promise(async () => {
        await classified.promise;
      });
      yield* TestClock.adjust(7000);
      expect(yield* Fiber.join(outcome)).toBe("timed out");
      evidence.advance(7000);
      expect(evidence.window.read()).toMatchObject({
        reason: "sendFailed:fixedFixture",
        status: "invalid",
      });
      release.resolve(undefined);
      expect(yield* Effect.promise(async () => await arrived.promise)).toBe(
        true
      );
      yield* evidence.drain();
      expect(evidence.window.read()).toEqual({
        reason: "sendFailed:fixedFixture",
        records: [],
        status: "invalid",
      });
    })
);

it.effect("a fixed cache hit stays a hit and makes the evidence invalid", () =>
  Effect.gen(function* cachePlant() {
    const peer = yield* freshCaller("example.unregistered.pi");
    const evidence = fixture();
    let freshLookups = 0;

    const lookup = fleetLookupCache(async () => {
      freshLookups += 1;

      return await Promise.resolve({ document: peer.document });
    }, evidence.clock);

    yield* Effect.promise(async () => await lookup.peer(did, name));

    const admit = fleetDirectoryAdmission(
      fleetDirectoryMode(projected, evidence.clock),
      lookup,
      () => evidence.window
    );

    const result = yield* Effect.promise(
      async () => await admit(did, name, undefined, binding)
    );

    expect(result.source).toBe("cache");
    expect(freshLookups).toBe(1);
    yield* evidence.drain();
    expect(evidence.window.read()).toMatchObject({
      records: [
        { cached: false, kind: "freshProbe" },
        {
          cached: true,
          candidateDid: did,
          kind: "fixedFixture",
          upstreamStatus: null,
          upstreamTag: null,
        },
      ],
      status: "invalid",
      reason: "CachedFixtureLookup",
    });
  })
);

it.effect(
  "the fixture shares an actual pending peer lookup and cannot claim a second upstream send",
  () =>
    Effect.gen(function* lookupFlightPlant() {
      const evidence = fixture();
      const pending = Promise.withResolvers<typeof failure>();
      let sends = 0;

      const lookup = fleetLookupCache(async () => {
        sends += 1;

        return await pending.promise;
      }, evidence.clock);

      const initial = lookup.peer(did, name);
      const startedProbe = Promise.withResolvers<"projected">();

      const mode = fleetDirectoryMode(async (capture) => {
        capture?.complete("did:web:probe.example.invalid", raw);

        return await startedProbe.promise;
      }, evidence.clock);

      const admit = fleetDirectoryAdmission(
        mode,
        lookup,
        () => evidence.window
      );

      const shared = admit(did, name, undefined, binding);
      startedProbe.resolve("projected");

      yield* Effect.promise(async () => {
        await mode.read();
      });
      pending.resolve(failure);
      yield* Effect.promise(async () => await initial);
      expect(yield* Effect.promise(async () => await shared)).toMatchObject({
        peer: failure,
        source: "single-flight",
      });
      expect(sends).toBe(1);
      yield* evidence.drain();
      expect(evidence.window.read()).toMatchObject({
        records: [
          { cached: false, kind: "freshProbe" },
          { cached: true, candidateDid: did, kind: "fixedFixture" },
        ],
        status: "invalid",
      });
    })
);

it.effect.each(["in-flight", "warm"] as const)(
  "a fixed lookup using a %s probe started before activation records cached evidence",
  (standing) =>
    Effect.gen(function* preArmProbe() {
      const evidence = fixture();
      const upstream = Promise.withResolvers<"projected">();
      const probes: (LookupCapture | undefined)[] = [];
      const sends: (LookupCapture | undefined)[] = [];

      const mode = fleetDirectoryMode(async (capture) => {
        probes.push(capture);

        return await upstream.promise;
      }, evidence.clock);

      const original = mode.read();

      if (standing === "warm") {
        upstream.resolve("projected");
        yield* Effect.promise(async () => await original);
      }

      const lookup = fleetLookupCache(async (_candidate, _name, observe) => {
        sends.push(observe?.());

        return await Promise.resolve(failure);
      }, evidence.clock);

      const admit = fleetDirectoryAdmission(
        mode,
        lookup,
        () => evidence.window
      );

      const waiting = admit(did, name, undefined, binding);

      if (standing === "in-flight") {
        expect(sends).toEqual([]);
        expect(probes).toEqual([undefined]);
        upstream.resolve("projected");
      }

      expect(yield* Effect.promise(async () => await waiting)).toEqual({
        peer: failure,
        source: "lookup",
      });
      yield* evidence.drain();
      expect(probes).toEqual([undefined]);
      expect(sends).toEqual([undefined]);
      expect(evidence.window.read()).toMatchObject({
        records: [{ cached: true, kind: "fixedFixture", upstreamStatus: null }],
        reason: "CachedFixtureLookup",
        status: "invalid",
      });
    })
);

it.effect(
  "a digest mismatch is diagnostic before completion and later fixture traffic cannot change a completed read",
  () =>
    Effect.gen(function* frozenWindow() {
      const evidence = fixture();
      const tagged: (string | undefined)[] = [];

      const lookup = fleetLookupCache(async (candidate, _name, observe) => {
        const capture = observe?.();
        tagged.push(capture?.kind);
        capture?.complete(candidate, raw);

        return await Promise.resolve(failure);
      }, evidence.clock);

      const admit = fleetDirectoryAdmission(
        fleetDirectoryMode(projected, evidence.clock),
        lookup,
        () => evidence.window
      );

      const wrong = { ...binding, tokenDigest: "a".repeat(64) };
      yield* Effect.promise(
        async () => await admit(did, name, undefined, wrong)
      );
      yield* evidence.drain();
      expect(evidence.window.read()).toMatchObject({
        digestMismatch: 1,
        reason: null,
        status: "incomplete",
        records: [{ kind: "freshProbe" }],
      });
      yield* Effect.promise(
        async () => await admit(did, name, undefined, binding)
      );
      yield* evidence.drain();
      const completed = evidence.window.read();
      expect(completed).toMatchObject({
        digestMismatch: 1,
        status: "completed",
      });
      expect(fixtureDigestChallenge(evidence.window, did)).toBeNull();
      evidence.advance(60_000);

      for (const offered of [undefined, binding, wrong]) {
        yield* Effect.promise(
          async () => await admit(did, name, undefined, offered)
        );
      }

      yield* evidence.drain();
      expect(tagged).toEqual([undefined, "fixedFixture", undefined, undefined]);
      expect(evidence.window.read()).toEqual(completed);
    })
);

it.effect(
  "cooldown invalidates an armed fixture without fabricating a cached lookup record",
  () =>
    Effect.gen(function* admissionGuards() {
      const evidence = fixture();
      const caller = yield* freshCaller("example.unregistered.pi");
      const mode = fleetDirectoryMode(projected, evidence.clock);

      const lookup = fleetLookupCache(
        async (candidate) =>
          await Promise.resolve(
            candidate === did ? { document: caller.document } : failure
          ),
        evidence.clock
      );

      const admit = fleetDirectoryAdmission(
        mode,
        lookup,
        () => evidence.window
      );

      const first = yield* Effect.promise(
        async () => await lookup.peer(did, name)
      );

      expect(
        yield* Effect.promise(
          async () => await admit(did, name, first.confirm, binding)
        )
      ).toMatchObject({
        source: "cache",
        peer: { code: "FleetKeyRefreshCoolingDown", status: 503 },
      });
      yield* evidence.drain();
      const read = evidence.window.read();
      expect(read).toMatchObject({
        reason: "FixtureLookupCoolingDown",
        status: "invalid",
      });
      expect(read.records.every(({ kind }) => kind !== "fixedFixture")).toBe(
        true
      );
    })
);

it.effect(
  "busy admission leaves the fixed slot empty and does not start a send",
  () =>
    Effect.gen(function* busy() {
      const evidence = fixture();
      const pending = Promise.withResolvers<typeof failure>();
      const sends: string[] = [];

      const lookup = fleetLookupCache(async (candidate) => {
        sends.push(candidate);

        return await pending.promise;
      }, evidence.clock);

      const ids = ["one", "two", "three"];
      const held = ids.map(async (id) => await lookup.peer(id, id));

      const admit = fleetDirectoryAdmission(
        fleetDirectoryMode(projected, evidence.clock),
        lookup,
        () => evidence.window
      );

      const observed = yield* Effect.promise(
        async () => await admit(did, name, undefined, binding)
      );

      expect(observed).toMatchObject({ source: "busy", peer: { status: 503 } });
      expect(sends).toEqual(ids);
      yield* evidence.drain();
      expect(evidence.window.read()).toMatchObject({
        records: [{ kind: "freshProbe" }],
        reason: null,
        status: "incomplete",
      });
      pending.resolve(failure);
      yield* Effect.promise(async () => await Promise.all(held));
    })
);

it.effect(
  "unarmed and expired requests keep raw authorization inside the Worker and never hash it",
  () =>
    Effect.gen(function* unarmed() {
      const evidence = fixture();
      const trace: string[] = [];
      const ordinary = { peer: failure, source: "lookup" } as const;
      const authorization = "Bearer header.payload.signature";

      for (const window of [undefined, evidence.window]) {
        evidence.advance(arm.expiresAt);

        const result = yield* Effect.promise(
          async () =>
            await peerWithFixtureBinding(
              {
                peer: async (...args) => {
                  trace.push("peer");
                  expect(args).toEqual([did, name, undefined]);
                  const challenge = fixtureDigestChallenge(window, did);

                  return await Promise.resolve(
                    challenge === null ? ordinary : { challenge }
                  );
                },
                confirmLookupEvidence: async () => {
                  trace.push("confirm");

                  await Promise.resolve();
                },
                peerWithEvidence: async () => {
                  trace.push("peerWithEvidence");

                  return await Promise.resolve(ordinary);
                },
              },
              did,
              name,
              undefined,
              async () => {
                trace.push("digest");

                return await tokenDigestOf(authorization);
              },
              evidence.clock
            )
        );

        expect(result).toEqual(ordinary);
      }

      expect(trace).toEqual(["peer", "peer"]);
      expect(evidence.window.read()).toEqual({
        reason: "WindowExpired",
        records: [],
        status: "invalid",
      });
    })
);

it.effect.each(["failed", "late"] as const)(
  "a %s write cannot delay or change the NotRegistered decision or pass the join",
  (fault) =>
    Effect.gen(function* recordFault() {
      const finish = Promise.withResolvers<undefined>();

      const evidence = fixture(async (write) => {
        const record = write();

        if (record.kind === "freshProbe") {
          return record;
        }

        if (fault === "failed") {
          throw new Error("Injected record failure");
        }

        await finish.promise;

        return record;
      });

      const mode = fleetDirectoryMode(projected, evidence.clock);

      const lookup = fleetLookupCache(async (candidate, _name, capture) => {
        capture?.()?.complete(candidate, raw);

        return await Promise.resolve(failure);
      }, evidence.clock);

      const admit = fleetDirectoryAdmission(
        mode,
        lookup,
        () => evidence.window
      );

      const result = yield* Effect.promise(
        async () => await admit(did, name, undefined, binding)
      );

      expect(result.peer).toEqual(failure);
      expect(evidence.writes).toHaveLength(2);
      expect(evidence.window.read().status).not.toBe("completed");
      evidence.advance(arm.expiresAt);
      finish.resolve(undefined);
      yield* evidence.drain();
      expect(evidence.window.read()).toMatchObject({
        records: [
          {
            kind: "freshProbe",
            upstreamStatus: 404,
            upstreamTag: "NotRegistered",
          },
        ],
        status: "invalid",
      });
      expect(evidence.window.read().records).toHaveLength(1);
    })
);
