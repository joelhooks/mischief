import { expect, it } from "@effect/vitest";
import { nodeSqlStorage } from "@mischief/plan-run/node";
import { Clock, Effect, Fiber, Logger, Option, Ref } from "effect";
import { TestClock } from "effect/testing";

import {
  alarmOnFailure,
  alarmOnHolds,
  fixEscalationAtFirstSubmit,
} from "../src/escalation.js";
import type { FailureItem } from "../src/failure-digest.js";
import { failureDigest } from "../src/failure-digest.js";

const did = (caller: string) =>
  `did:web:${caller}.desk.pi.ratking-fleet.invalid`;

const entry = (i: number, caller = "one") => ({
  name: `${did(caller)}/run-${i}`,
  text: `Mischief run ${i} failed.`,
  reason: i % 2 === 0 ? "offline" : "full",
  hold: true,
  selfOnly: false,
});

const capture = (lines: string[]) =>
  Logger.layer([
    Logger.formatSimple.pipe(Logger.map((line) => lines.push(line))),
  ]);

const fixture = Effect.gen(function* fixture() {
  const storage = nodeSqlStorage(":memory:");
  const wake = yield* Ref.make(-1);
  const attempts: string[] = [];
  const seals: { to: string; body: string; envelope: string }[] = [];
  const outcomes = new Map<string, string>();

  const postbox = () => ({
    // @effect-diagnostics-next-line asyncFunction:off -- Durable Object RPC returns a Promise.
    seal: async (_object: string, to: string, body: string) => {
      await Promise.resolve();
      const envelope = `${to}:${seals.length}`;
      seals.push({ to, body, envelope });

      return { ok: true as const, envelope, messageId: envelope };
    },
    // @effect-diagnostics-next-line asyncFunction:off -- Durable Object RPC returns a Promise.
    send: async (envelope: string) => {
      await Promise.resolve();
      attempts.push(envelope);
      const reason = outcomes.get(envelope.split(":")[0] ?? "");

      return reason === undefined
        ? { ok: true as const }
        : { ok: false as const, reason };
    },
  });

  const restart = () =>
    failureDigest({
      storage,
      postbox,
      arm: (at) => Ref.set(wake, at),
      targets: ["host/one", "host/two"],
    });

  const fire = Effect.gen(function* fire() {
    const at = yield* Ref.getAndSet(wake, -1);
    expect(at).toBeGreaterThanOrEqual(0);
    yield* TestClock.setTime(at);
    yield* restart().alarm;
  });

  return { storage, wake, attempts, seals, outcomes, postbox, restart, fire };
});

it.effect(
  "a failed direct escalation to a fallback desk still gets the grouped hold alarm",
  () =>
    Effect.gen(function* overlap() {
      const world = yield* fixture;
      const storage = nodeSqlStorage(":memory:");
      fixEscalationAtFirstSubmit(
        storage,
        JSON.stringify({ escalateTo: "host/one" })
      );
      const queued: FailureItem[] = [];

      const ports = {
        storage,
        mailReach: () =>
          JSON.stringify({ [did("one")]: ["one/desk", "host/one"] }),
        postbox: world.postbox,
        objectName: () => Option.some(entry(1).name),
        // @effect-diagnostics-next-line asyncFunction:off -- Collector RPC returns a Promise.
        collect: async (_did: string, item: FailureItem) => {
          await Promise.resolve();
          queued.push(item);
        },
      };

      world.outcomes.set("host/one", "unconfirmed");
      yield* alarmOnHolds(ports, ["host/one"])(
        "run-1",
        [],
        6,
        "hold-alarm"
      ).pipe(Effect.ignore);
      expect(world.attempts).toEqual(["host/one:0"]);
      world.outcomes.clear();
      world.outcomes.set("one/desk", "the mailbox refused the message: gone");
      expect(queued).toHaveLength(1);

      for (const item of queued) {
        yield* world.restart().collect(item);
      }

      yield* world.fire;
      expect(world.seals.filter((s) => s.to === "host/one")).toHaveLength(2);
      expect(world.seals[2]?.body).toContain("Fallback for one/desk");
    })
);

it.effect(
  "late common causes outrank singletons, with omitted reasons and runs counted separately",
  () =>
    Effect.gen(function* ranked() {
      const world = yield* fixture;
      const host = world.restart();
      yield* host.collect(entry(0));
      yield* world.fire;

      for (let i = 0; i < 24; i += 1) {
        yield* host.collect({
          ...entry(i + 1),
          reason: i < 22 ? String(i % 11) : "late",
        });
      }

      for (let i = 0; i < 3; i += 1) {
        yield* host.collect({ ...entry(i + 25), reason: "late" });
      }

      yield* world.fire;
      expect(world.seals[1]?.body).toContain("minutes.\n5 × late\n");
      expect(world.seals[1]?.body).toContain("2 other reasons in 4 runs");
    })
);

it.effect(
  "both hosts receive all holds even if direct escalation failed, but never terminal details",
  () =>
    Effect.gen(function* overlap() {
      const world = yield* fixture;
      yield* world.restart().collect(entry(0));
      yield* world.fire;
      yield* world.restart().collect({
        ...entry(1),
        reason: "already escalated",
      });
      yield* world.restart().collect({ ...entry(2), reason: "stuck" });
      yield* world
        .restart()
        .collect({ ...entry(3), reason: "terminal", hold: false });
      world.outcomes.set("one/desk", "the mailbox refused the message: gone");
      yield* world.fire;
      const [a, b] = world.seals.slice(2);
      expect(a?.body).toContain("1 × stuck");
      expect(a?.body).toContain("already escalated");
      expect(b?.body).toContain("already escalated");
      expect(b?.body).toContain("2 further");
      expect(b?.body).not.toContain("terminal");
    })
);

it.effect(
  "a digest of 511 distinct long reasons is bounded, counted, and survives a second alarm",
  () =>
    Effect.gen(function* reasons() {
      const world = yield* fixture;
      const collector = world.restart();
      yield* collector.collect(entry(0));
      yield* world.fire;

      for (let i = 1; i < 512; i += 1) {
        yield* collector.collect({
          ...entry(i),
          reason: `reason-${"x".repeat(8000)}: ${i}`,
        });
      }

      yield* world.fire;
      yield* world.restart().alarm;
      const body = world.seals.at(-1)?.body ?? "";
      expect(body.match(/1 × reason-/gu)).toHaveLength(10);
      expect(body.match(/\[cut\]/gu)).toHaveLength(10);
      expect(body).toContain("501 other reasons in 501 runs");
      expect(body).toContain("first 10 of 511");
      expect(new TextEncoder().encode(body).length).toBeLessThan(3000);
      expect(world.attempts).toHaveLength(2);
    })
);

it.effect.each([1, 2, 64, 512])(
  "%i failures survive eviction and replay as an immediate notice and at most one counted digest",
  (n) =>
    Effect.gen(function* burst() {
      const world = yield* fixture;

      for (let i = 0; i < n; i += 1) {
        const item = entry(i);
        const reason = item.reason + "x".repeat(4096);
        yield* world.restart().collect({ ...item, reason });
        yield* world.restart().collect({ ...item, reason });

        if (i === 0) {
          expect(yield* Ref.get(world.wake)).toBe(0);
          yield* world.fire;
          expect(world.seals.map((s) => s.body)).toEqual([item.text]);
        }
      }

      if (n === 1) {
        expect(yield* Ref.get(world.wake)).toBeGreaterThan(0);
        yield* world.fire;
        expect(world.attempts).toHaveLength(1);

        return;
      }

      expect(yield* Ref.get(world.wake)).toBe(300_000);
      yield* world.fire;
      expect(world.attempts).toHaveLength(2);
      const text = world.seals[1]?.body ?? "";
      expect(text).toContain(`${n - 1} further`);
      expect(text).toContain(`${n / 2} × full`);

      if (n > 2) {
        expect(text).toContain(`first 10 of ${n - 1}`);
        expect(text).toContain(`${n / 2 - 1} × offline`);
      }

      expect(text).toContain("[cut]");
      expect(text.match(/run-\d+/gu)).toHaveLength(Math.min(10, n - 1));
      expect(
        world.storage.sql.exec("SELECT * FROM failure_digest").toArray()
      ).toHaveLength(0);
    })
);

it.effect(
  "two callers get at most two messages each in each of three consecutive windows",
  () =>
    Effect.gen(function* windows() {
      const a = yield* fixture;
      const b = yield* fixture;

      for (let window = 0; window < 3; window += 1) {
        for (const [world, caller] of [
          [a, "one"],
          [b, "two"],
        ] as const) {
          const host = world.restart();

          for (let i = 0; i < 64; i += 1) {
            yield* host.collect(entry(window * 64 + i, caller));
          }

          expect(yield* Ref.get(world.wake)).toBe(window * 300_000);
          yield* world.fire;
          expect(world.seals.at(-1)?.body).toBe(entry(window * 64).text);
        }

        for (const world of [a, b]) {
          yield* world.fire;
          expect(world.seals.at(-1)?.body).toContain("63 further");
          expect(world.attempts).toHaveLength(2 * (window + 1));
        }
      }

      expect(a.seals.every((row) => row.to === "one/desk")).toBe(true);
      expect(b.seals.every((row) => row.to === "two/desk")).toBe(true);
    })
);

it.effect(
  "uncertain delivery retries the frozen bytes with backoff and falls back only for stuck runs after an hour",
  () =>
    Effect.gen(function* timeout() {
      const world = yield* fixture;
      yield* world.restart().collect(entry(0));
      yield* world.fire;
      yield* world
        .restart()
        .collect({ ...entry(1), hold: false, reason: "terminal-only" });
      yield* world.restart().collect(entry(2));
      world.outcomes.set("one/desk", "uncertain");
      yield* world.fire;
      expect(yield* Ref.get(world.wake)).toBe(330_000);

      for (let i = 0; i < 20 && world.seals.length === 2; i += 1) {
        yield* world.fire;
      }

      expect(yield* Clock.currentTimeMillis).toBe(3_900_000);
      expect(new Set(world.attempts.slice(1, -2))).toEqual(
        new Set([world.seals[1]?.envelope])
      );
      expect(world.seals.slice(2).map((s) => s.to)).toEqual([
        "host/one",
        "host/two",
      ]);

      for (const mail of world.seals.slice(2)) {
        expect(mail.body).toContain("may already have");
        expect(mail.body).not.toContain("terminal-only");
        expect(mail.body).toContain("1 × offline");
      }
    })
);

it.effect(
  "a refused submitter falls back immediately and a completed host is not retried while another is uncertain",
  () =>
    Effect.gen(function* refusal() {
      const world = yield* fixture;
      world.outcomes.set("one/desk", "the mailbox refused the message: gone");
      world.outcomes.set("host/two", "uncertain");
      world.outcomes.set(
        "host/one",
        "the mailbox refused the message: unregistered"
      );
      const lines: string[] = [];
      yield* world.restart().collect(entry(0));
      yield* world.fire.pipe(Effect.provide(capture(lines)));

      const refused = lines.filter((line) =>
        line.includes("failure_digest_fallback_refused")
      );

      expect(refused).toHaveLength(1);
      expect(refused[0]).toContain("host/one");
      expect(refused[0]).toMatch(/count.{1,4}:1/u);
      expect(refused[0]).toContain("unregistered");
      expect(world.seals.map((s) => s.to)).toEqual([
        "one/desk",
        "host/one",
        "host/two",
      ]);
      world.outcomes.clear();
      yield* world.fire;
      expect(world.attempts).toEqual([
        "one/desk:0",
        "host/one:1",
        "host/two:2",
        "host/two:2",
      ]);
    })
);

it.effect(
  "a hung collector adds only two seconds before ordinary delivery",
  () =>
    Effect.gen(function* slow() {
      const world = yield* fixture;

      const ports = {
        storage: world.storage,
        postbox: world.postbox,
        objectName: () => Option.some(entry(1).name),
        // @effect-diagnostics-next-line asyncFunction:off -- Collector RPC returns a Promise.
        collect: async () => {
          await Promise.race([]);
        },
      };

      const lines: string[] = [];

      const fiber = yield* alarmOnFailure(ports)(
        "run-1",
        [{ key: "work", reason: "bad" }],
        "failed"
      ).pipe(Effect.provide(capture(lines)), Effect.forkChild);

      yield* TestClock.adjust(1999);
      expect(world.seals).toHaveLength(0);
      yield* TestClock.adjust(1);
      yield* Fiber.join(fiber);
      expect(
        lines.filter((line) => line.includes("failure_digest_unavailable"))
      ).toHaveLength(1);
      expect(world.seals.map((s) => s.to)).toEqual(["one/desk"]);
    })
);

it.effect(
  "run disposition survives pruning, and a collector outage falls back to single mail",
  () =>
    Effect.gen(function* replay() {
      const world = yield* fixture;
      const storage = nodeSqlStorage(":memory:");
      let calls = 0;

      const ports = {
        storage,
        postbox: world.postbox,
        objectName: () => Option.some(entry(1).name),
        // @effect-diagnostics-next-line asyncFunction:off -- Collector RPC returns a Promise.
        collect: async () => {
          await Promise.resolve();
          calls += 1;

          if (calls === 1) {
            throw new Error("offline");
          }
        },
      };

      const lines: string[] = [];
      yield* alarmOnFailure(ports)(
        "run-1",
        [{ key: "work", reason: "bad" }],
        "failed"
      ).pipe(Effect.provide(capture(lines)));
      expect(
        lines.filter((line) => line.includes("failure_digest_unavailable"))
      ).toHaveLength(1);
      expect(world.seals.map((s) => s.to)).toEqual(["one/desk"]);
      fixEscalationAtFirstSubmit(
        storage,
        JSON.stringify({ escalateTo: "one/desk" })
      );

      for (const n of [1, 2]) {
        yield* alarmOnHolds(ports, [])("run-1", [], n, "hold-alarm");
      }

      expect(calls).toBe(2);
      expect(world.attempts).toHaveLength(1);
    })
);
