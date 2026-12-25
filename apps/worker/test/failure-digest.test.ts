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

it.effect.each(["before", "after"])(
  "a crash %s the superseded seal is stored leaves no orphan on an early wake",
  (cut) =>
    Effect.gen(function* crash() {
      const world = yield* fixture;
      const sealStarted = Promise.withResolvers<boolean>();
      const sealReleased = Promise.withResolvers<boolean>();
      const sendStarted = Promise.withResolvers<boolean>();
      const mailbox = world.postbox();

      const host = failureDigest({
        storage: world.storage,
        targets: [],
        arm: (at) => Ref.set(world.wake, at),
        postbox: () => ({
          // @effect-diagnostics-next-line asyncFunction:off -- Hold the simulated seal RPC while the failure arrives.
          seal: async (...args: Parameters<typeof mailbox.seal>) => {
            sealStarted.resolve(true);
            await sealReleased.promise;

            return await mailbox.seal(...args);
          },
          // @effect-diagnostics-next-line asyncFunction:off -- An in-flight send proves the envelope has reached SQLite.
          send: async () => {
            sendStarted.resolve(true);

            return await Promise.race([]);
          },
        }),
      });

      yield* host.collect({ ...entry(1), text: "run-1 stuck" });
      const turn = yield* host.alarm.pipe(Effect.forkChild);
      // @effect-diagnostics-next-line asyncFunction:off -- Observe entry into the simulated RPC.
      yield* Effect.promise(async () => await sealStarted.promise);
      yield* host.collect(failed(1));

      if (cut === "after") {
        sealReleased.resolve(true);
        // @effect-diagnostics-next-line asyncFunction:off -- Observe the write before interrupting the handler.
        yield* Effect.promise(async () => await sendStarted.promise);
      }

      yield* Fiber.interrupt(turn);
      expect(yield* Ref.get(world.wake)).toBe(300_000);
      const { sql } = world.storage;

      const stored = () =>
        sql
          .exec("SELECT notice FROM mischief_escalations ORDER BY notice")
          .toArray();

      expect(stored()).toHaveLength(cut === "after" ? 1 : 0);

      const untouched = [
        "DIGEST:-300000:one/desk",
        "digest:unrelated:one/desk",
        "hold-alarm:one/desk",
      ];

      for (const notice of untouched) {
        sql.exec(
          "INSERT INTO mischief_escalations VALUES (?, 'sample', 'sample')",
          notice
        );
      }

      sql.exec(
        "INSERT INTO digest_done VALUES ('digest:-300000:host/one'),('other:host/two')"
      );
      yield* world.restart().alarm;
      expect(stored()).toEqual(untouched.map((notice) => ({ notice })));
      expect(sql.exec("SELECT notice FROM digest_done").toArray()).toEqual([
        { notice: "other:host/two" },
      ]);
      expect(world.attempts).toHaveLength(0);
      yield* world.fire;
      yield* world.restart().alarm;
      expect(world.attempts).toHaveLength(1);
      expect(world.seals.at(-1)?.body).toContain("Failed after hold: run-1");
    })
);

it.effect(
  "a restart before a live retry preserves the sealed bytes and completed desk",
  () =>
    Effect.gen(function* live() {
      const world = yield* fixture;
      world.outcomes.set("one/desk", "the mailbox refused the message: gone");
      world.outcomes.set("host/two", "uncertain");
      yield* world.restart().collect(entry(1));
      yield* world.fire;
      const original = world.seals.at(-1)?.envelope;
      yield* world.restart().alarm;
      world.outcomes.clear();
      yield* world.fire;
      expect(world.seals).toHaveLength(3);
      expect(world.attempts).toEqual([
        "one/desk:0",
        "host/one:1",
        original,
        original,
      ]);
    })
);

const overlaps = ["seal", "send"].flatMap((pause) =>
  ["first", "group"].flatMap((batch) =>
    ["confirmed", "uncertain", "refused", "fallback"].map((outcome) => ({
      pause,
      batch,
      outcome,
    }))
  )
);

const expectFallback = (
  seals: readonly { to: string; body: string }[],
  initial: boolean,
  outcome: string
) => {
  const fallback = outcome === "fallback";
  const recipient = "host/one";
  const hosts = seals.filter((row) => row.to !== "one/desk");

  if (fallback) {
    const pausedHost = hosts.shift();
    expect(pausedHost?.to).toBe(recipient);
    expect(pausedHost?.body).toContain("run-1");
  }

  const expected: string[] = [];

  if (!initial && outcome === "refused") {
    expected.push("host/one", "host/two");
  }

  if (!initial && fallback) {
    expected.push("host/two");
  }

  expect(hosts.map((row) => row.to)).toEqual(expected);

  for (const host of hosts) {
    expect(host.body).toContain("run-2");
    expect(host.body).not.toContain("run-1");
  }
};

it.effect.each(overlaps)(
  "failure during $batch hold $pause, delivery $outcome",
  ({ batch, pause, outcome }) =>
    Effect.gen(function* overlap() {
      const world = yield* fixture;
      const entered = Promise.withResolvers<boolean>();
      const resume = Promise.withResolvers<boolean>();
      const fallback = outcome === "fallback";
      const recipient = fallback ? "host/one" : "one/desk";
      const initial = batch === "first";
      const hold = { ...entry(1), text: "run-1 stuck" };

      if (!initial) {
        yield* world.restart().collect(entry(0));
        yield* world.fire;
      }

      yield* world.restart().collect(hold);

      if (!initial) {
        yield* world.restart().collect(entry(2));
      }

      const mailbox = world.postbox();

      const paused = failureDigest({
        storage: world.storage,
        targets: ["host/one", "host/two"],
        arm: (at) => Ref.set(world.wake, at),
        postbox: () => ({
          // @effect-diagnostics-next-line asyncFunction:off -- Simulated Durable Object seal RPC.
          seal: async (...args: Parameters<typeof mailbox.seal>) => {
            if (pause === "seal" && args[1] === recipient) {
              entered.resolve(true);
              await resume.promise;
            }

            return await mailbox.seal(...args);
          },
          // @effect-diagnostics-next-line asyncFunction:off -- Simulated Durable Object send RPC.
          send: async (envelope: string) => {
            if (pause === "send" && envelope.startsWith(`${recipient}:`)) {
              entered.resolve(true);
              await resume.promise;
            }

            return await mailbox.send(envelope);
          },
        }),
      });

      if (outcome === "uncertain") {
        world.outcomes.set("one/desk", "uncertain");
      }

      if (fallback) {
        world.outcomes.set(recipient, "uncertain");
      }

      if (outcome === "refused" || fallback) {
        world.outcomes.set("one/desk", "the mailbox refused the message: gone");
      }

      yield* TestClock.setTime(yield* Ref.getAndSet(world.wake, -1));
      const inFlight = yield* paused.alarm.pipe(Effect.forkChild);
      // @effect-diagnostics-next-line asyncFunction:off -- Wait for the simulated Postbox RPC to enter its Promise boundary.
      yield* Effect.promise(async () => await entered.promise);

      for (const item of [failed(1), failed(1), hold]) {
        yield* world.restart().collect(item);
      }

      resume.resolve(true);
      yield* Fiber.join(inFlight);
      world.outcomes.clear();
      const frozen = world.seals[initial ? 0 : 1];
      expect(frozen?.body).toContain(initial ? "run-1 stuck" : "1 × full");
      expect(frozen?.body).not.toContain("terminal");
      expect(world.attempts).toContain(frozen?.envelope);
      yield* world.fire;

      if (!initial && (outcome === "uncertain" || fallback)) {
        const original = world.seals.find((row) =>
          fallback ? row.to === recipient : row === frozen
        );

        yield* world.fire;
        expect(world.attempts.at(-1)).toBe(original?.envelope);
      }

      yield* TestClock.adjust(3_600_000);
      yield* world.restart().alarm;

      const updates = world.seals.filter((row) =>
        row.body.includes(initial ? "Failed after hold: run-1" : "run-1 failed")
      );

      expect(updates.map((row) => row.to)).toEqual(["one/desk"]);
      expect(
        world.attempts.filter((value) => value === updates[0]?.envelope)
      ).toHaveLength(1);
      expectFallback(world.seals, initial, outcome);

      expect(
        world.storage.sql
          .exec("SELECT envelope FROM mischief_escalations")
          .toArray()
      ).toHaveLength(0);
    })
);

it.effect(
  "a run remembers a reported hold after the collector prunes it, even outside the next ten samples",
  () =>
    Effect.gen(function* pruned() {
      const world = yield* fixture;
      const notices: FailureItem[] = [];

      const ports = {
        storage: nodeSqlStorage(":memory:"),
        objectName: () => Option.some(entry(23).name),
        postbox: world.postbox,
        // @effect-diagnostics-next-line asyncFunction:off -- Collector RPC returns a Promise.
        collect: async (_did: string, item: FailureItem) => {
          await Promise.resolve();
          notices.push(item);
        },
      };

      const held = alarmOnHolds(ports, [])("run-23", [], 6, "hold-alarm");

      const terminal = alarmOnFailure(ports)(
        "run-23",
        [{ key: "work", reason: "terminal" }],
        "failure"
      );

      yield* held;

      for (const item of notices.splice(0)) {
        yield* world.restart().collect(item);
      }

      yield* world.fire;
      yield* TestClock.adjust(300_001);

      for (let i = 0; i < 13; i += 1) {
        yield* world.restart().collect(entry(i));
      }

      yield* world.fire;
      yield* terminal;
      yield* held;
      yield* terminal;
      expect(notices).toHaveLength(1);

      for (const item of notices) {
        yield* world.restart().collect(item);
      }

      yield* world.fire;
      expect(world.seals.at(-1)?.body).toContain("Failed after hold: run-23");
      expect(world.seals.at(-1)?.body).toContain("13 further");
    })
);

const failed = (i: number) => ({
  ...entry(i),
  hold: false,
  reason: "terminal",
  text: `run-${i} failed`,
});

it.effect.each([true, false])(
  "a replayed terminal update replaces a hold, first notice already sent: %s",
  (sent) =>
    Effect.gen(function* transition() {
      const world = yield* fixture;
      yield* world.restart().collect(entry(0));
      yield* world.fire;
      const i = sent ? 0 : 1;

      for (const item of [entry(i), entry(i), failed(i), failed(i), entry(i)]) {
        yield* world.restart().collect(item);
      }

      yield* world.fire;
      expect(world.seals).toHaveLength(2);
      const text = world.seals[1]?.body;
      expect(text).toContain("1 further");
      expect(text).toContain("1 × terminal");
      expect(text).toContain(`Failed after hold: run-${i}`);
      expect(text).not.toContain(entry(i).reason);
    })
);

it.effect(
  "an overdue retry cannot hide a final failure or send it to a fallback desk as stuck",
  () =>
    Effect.gen(function* overdue() {
      const world = yield* fixture;
      yield* world.restart().collect(entry(0));
      yield* world.fire;
      yield* world.restart().collect(entry(1));
      world.outcomes.set("one/desk", "uncertain");
      yield* world.fire;
      yield* TestClock.adjust(1);

      for (const item of [entry(1), failed(1), failed(1), entry(1)]) {
        yield* world.restart().collect(item);
      }

      world.outcomes.clear();
      yield* world.fire;
      expect(world.seals.map((s) => s.body)).toEqual([
        entry(0).text,
        expect.stringContaining("1 × full"),
        failed(1).text,
      ]);
      world.outcomes.set("one/desk", "the mailbox refused the message: gone");
      yield* TestClock.adjust(60_000);
      yield* world.restart().alarm;
      expect(world.attempts).toHaveLength(3);
    })
);

it.effect(
  "a mixed frozen retry keeps sealed bytes but newly sealed fallback excludes a later failure",
  () =>
    Effect.gen(function* mixed() {
      const world = yield* fixture;
      yield* world.restart().collect(entry(0));
      yield* world.fire;
      yield* world.restart().collect(entry(1));
      yield* world.restart().collect(entry(2));
      world.outcomes.set("one/desk", "uncertain");
      yield* world.fire;
      yield* world.restart().collect(failed(1));
      world.outcomes.clear();
      yield* world.fire;
      expect(world.seals[2]?.body).toBe(failed(1).text);
      world.outcomes.set("one/desk", "the mailbox refused the message: gone");
      yield* world.fire;
      expect(world.attempts[3]).toBe(world.attempts[1]);
      expect(world.seals.slice(3)).toHaveLength(2);

      for (const mail of world.seals.slice(3)) {
        expect(mail.body).toContain("run-2");
        expect(mail.body).not.toContain("run-1");
      }
    })
);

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
