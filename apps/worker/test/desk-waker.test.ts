import { expect, it } from "@effect/vitest";
import type { DeskLease, DeskWakeResult } from "@mischief/core/desk-wake";
import { nodeSqlStorage } from "@mischief/plan-run/node";
import { Clock, Deferred, Effect, Fiber, Logger, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";

import { deskHostClient } from "../src/desk-host-client.js";
import type { DeskWake } from "../src/desk-wake-mail.js";
import { deskWaker, newPermanentRefusal } from "../src/desk-waker.js";

const desk = "sample/desk";

const trigger = (messageId: string, seq = 9): DeskWake => ({
  $type: "sh.mschf.ratking.desk.wake",
  messageId,
  name: desk,
  recordedAt: "2026-11-18T22:19:33.000Z",
  seq,
  wake: true,
});

it.effect(
  "the Worker requests v2 on lease and wake and accepts both legacy and retryable lease receipts",
  () =>
    Effect.gen(function* negotiate() {
      const calls: { method: string; version: string | null }[] = [];

      // @effect-diagnostics-next-line asyncFunction:off -- The fake implements the platform fetch Promise boundary.
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        calls.push({
          method: request.method,
          version: request.headers.get("x-desk-wake-protocol"),
        });

        if (request.method === "GET") {
          return Response.json({
            permanent: calls.length === 1,
            reason: "refused",
          });
        }

        expect(await request.json()).toEqual({ messageId: "trigger" });

        return Response.json({ reason: "refused", result: "failed" });
      };

      const host = deskHostClient("test-key");

      expect(
        yield* host
          .leaseLive(desk)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
      ).toEqual({ permanent: true, reason: "refused" });
      expect(
        yield* host
          .leaseLive(desk)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
      ).toEqual({ permanent: false, reason: "refused" });
      expect(
        yield* host
          .wake(desk, "trigger")
          .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
      ).toEqual({ reason: "refused", result: "failed" });
      expect(calls).toEqual([
        { method: "GET", version: "2" },
        { method: "GET", version: "2" },
        { method: "POST", version: "2" },
      ]);
    })
);

const makeWorld = (duringRestore = Effect.void, duringProbe = Effect.void) => {
  const storage = nodeSqlStorage(":memory:");
  const notices: string[] = [];
  const calls: string[] = [];
  const noticeText: string[] = [];

  let receipt: typeof DeskWakeResult.Type = {
    reason: "restored",
    result: "restored",
  };

  let lease: typeof DeskLease.Type | null = { live: true };
  let checks = 0;
  let scheduled: number | null = null;

  const boot = () =>
    deskWaker({
      alarms: {
        clear: Effect.sync(() => {
          scheduled = null;
        }),
        set: (at) =>
          Effect.sync(() => {
            scheduled = at;
          }),
      },
      host: {
        leaseLive: () =>
          Effect.sync(() => {
            checks += 1;

            return lease;
          }).pipe(Effect.tap(() => duringProbe)),
        wake: (_name, id) =>
          Effect.sync(() => {
            calls.push(id);

            return receipt;
          }).pipe(Effect.tap(() => duringRestore)),
      },
      notify: (key, _name, text) =>
        Effect.sync(() => {
          notices.push(key);
          noticeText.push(text);
        }),
      storage,
    });

  let object = boot();

  const fire = Effect.gen(function* fireWhenDue() {
    if (scheduled === null) {
      return yield* Effect.die("No desk wake alarm was set");
    }

    yield* TestClock.setTime(scheduled);
    yield* object.alarm;

    return yield* object.inspect;
  });

  return {
    calls,
    checks: () => checks,
    fire,
    notices,
    noticeText,
    storage,
    inspect: Effect.suspend(() => object.inspect),
    alarm: Effect.suspend(() => object.alarm),
    deadline: () => scheduled,
    reboot: () => {
      object = boot();
    },
    setLease: (next: boolean | null) => {
      lease = next === null ? null : { live: next };
    },
    refuseLease: (reason: string, permanent = true) => {
      lease = { permanent, reason };
    },
    invalidateLease: (reason: string) => {
      lease = { invalidReceipt: true, reason };
    },
    setReceipt: (next: typeof receipt) => {
      receipt = next;
    },
    setResult: (next: (typeof receipt)["result"]) => {
      receipt = { reason: next, result: next };
    },
    wake: (record: DeskWake) => Effect.suspend(() => object.wake(record)),
  };
};

it.effect(
  "restores once, holds reading across an unknown lease, then sleeps when the lease is confirmed dead",
  () =>
    Effect.gen(function* readingLease() {
      const world = makeWorld();
      yield* world.wake(trigger("a"));
      expect((yield* world.inspect).state).toBe("waking");
      const reading = yield* world.fire;
      expect(reading.state).toBe("reading");
      expect(reading.alarmAt).toBeGreaterThanOrEqual(300_000);
      expect(reading.alarmAt).toBeLessThanOrEqual(330_000);
      yield* world.alarm;
      expect(world.checks()).toBe(0);
      yield* world.wake(trigger("joined"));
      expect(world.deadline()).toBe(yield* Clock.currentTimeMillis);
      expect(yield* world.fire).toMatchObject({
        alarmAt: reading.alarmAt,
        pending: null,
        state: "reading",
      });
      world.reboot();
      world.setLease(null);
      expect((yield* world.fire).state).toBe("reading");
      world.setLease(false);
      expect((yield* world.fire).state).toBe("asleep");
      expect(world.deadline()).toBeNull();
      yield* world.wake(trigger("a", 17));
      yield* world.wake(trigger("joined"));
      expect(world.deadline()).toBeNull();
      expect(world.calls).toEqual(["a"]);
      expect(
        world.storage.sql
          .exec("SELECT seq FROM desk_waker_messages WHERE message_id = 'a'")
          .toArray()
      ).toMatchObject([{ seq: 9 }]);
    })
);

it.effect(
  "a new trigger while reading probes immediately and wakes when the reader has exited",
  () =>
    Effect.gen(function* lateTrigger() {
      const world = makeWorld();
      yield* world.wake(trigger("first"));
      const reading = yield* world.fire;
      world.setLease(false);
      const now = yield* Clock.currentTimeMillis;
      yield* world.wake(trigger("next"));
      expect(world.deadline()).toBe(now);
      expect(world.deadline()).toBeLessThan(reading.alarmAt ?? 0);
      expect(yield* world.fire).toMatchObject({
        attempts: 0,
        messageId: "next",
        pending: null,
        state: "waking",
      });
      expect((yield* world.fire).state).toBe("reading");
      expect(world.calls).toEqual(["first", "next"]);
    })
);

it.effect(
  "an unavailable immediate probe preserves only the latest trigger for the regular lease alarm",
  () =>
    Effect.gen(function* pendingAcrossRestart() {
      const world = makeWorld();
      yield* world.wake(trigger("first"));
      const reading = yield* world.fire;
      world.setLease(null);
      yield* world.wake(trigger("obsolete"));
      yield* world.fire;
      yield* world.wake(trigger("latest"));
      expect(yield* world.fire).toMatchObject({
        pending: { messageId: "latest", probeAt: reading.alarmAt },
        state: "reading",
      });
      expect(world.deadline()).toBe(reading.alarmAt);
      world.reboot();
      world.setLease(false);
      expect(yield* world.fire).toMatchObject({
        messageId: "latest",
        pending: null,
        state: "waking",
      });
      expect((yield* world.fire).state).toBe("reading");
      expect(world.calls).toEqual(["first", "latest"]);
    })
);

const captureLogs = (logs: { level: string; message: unknown }[]) =>
  Logger.layer([
    Logger.formatStructured.pipe(
      Logger.map(({ level, message }) => logs.push({ level, message }))
    ),
  ]);

it("does not log a structurally equal refusal twice, but recognizes a later observation", () => {
  const previous = {
    at: 7,
    messageId: "trigger",
    name: desk,
    permanent: true,
    reason: "Closed",
  };

  const copy = { ...previous };

  expect(newPermanentRefusal(previous, copy)).toBeNull();

  for (const changed of [
    { at: 8 },
    { messageId: null },
    { name: "other/desk" },
    { reason: "Retired" },
    { permanent: true },
  ]) {
    const current = { ...previous, ...changed };

    const baseline =
      "permanent" in changed ? { ...previous, permanent: false } : previous;

    expect(newPermanentRefusal(baseline, current)).toEqual(current);
  }
});

it.effect(
  "a permanent lease refusal stops the pending wake without trying a restore",
  () =>
    Effect.gen(function* refuseProbe() {
      const world = makeWorld();
      yield* world.wake(trigger("first"));
      yield* world.fire;
      world.refuseLease("Machine not opted in");
      yield* world.wake(trigger("refused-probe"));
      const at = yield* Clock.currentTimeMillis;
      const logs: { level: string; message: unknown }[] = [];
      const stopped = yield* world.fire.pipe(Effect.provide(captureLogs(logs)));

      expect(logs.filter(({ level }) => level === "WARN")).toEqual([
        { level: "WARN", message: world.noticeText[0] },
      ]);
      expect(logs.filter(({ level }) => level === "INFO")).toEqual([
        {
          level: "INFO",
          message: {
            at,
            event: "desk-wake-refusal",
            messageId: "refused-probe",
            name: desk,
            permanent: true,
            reason: "Machine not opted in",
          },
        },
      ]);
      expect(stopped).toMatchObject({
        alarmAt: null,
        attempts: 1,
        lastRefusal: {
          at,
          messageId: "refused-probe",
          name: desk,
          permanent: true,
          reason: "Machine not opted in",
        },
        messageId: "refused-probe",
        pending: null,
        reason: "Machine not opted in",
        state: "wake-failed",
      });
      expect(world.notices).toEqual(["failed:refused-probe"]);
      expect(world.calls).toEqual(["first"]);
    })
);

for (const invalid of [true, false]) {
  it.effect(
    `${invalid ? "invalid" : "retryable refusal"} lease probe with no pending mail keeps the reading check armed`,
    () =>
      Effect.gen(function* refusalWithoutTrigger() {
        const world = makeWorld();

        yield* world.wake(trigger("previous"));
        expect((yield* world.fire).state).toBe("reading");

        for (const count of [1, 2]) {
          const reason = `Lease probe ${count}`;

          if (invalid) {
            world.invalidateLease(reason);
          } else {
            world.refuseLease(reason, false);
          }

          expect(yield* world.fire).toMatchObject({
            consecutiveInvalidLeaseChecks: invalid ? count : 0,
            state: "reading",
            messageId: "previous",
            pending: null,
            reason,
          });
        }

        expect(world.deadline()).toBeGreaterThan(
          yield* Clock.currentTimeMillis
        );
        expect(world.notices).toEqual([]);
        expect(world.calls).toEqual(["previous"]);
        world.setLease(false);
        expect(yield* world.fire).toMatchObject({
          consecutiveInvalidLeaseChecks: 0,
          state: "asleep",
        });
      })
  );
}

it.effect(
  "idle refusals back off to an hourly ceiling and a live lease starts the count over",
  () =>
    Effect.gen(function* idleBackoff() {
      const world = makeWorld();

      yield* world.wake(trigger("first"));
      yield* world.fire;
      world.refuseLease("Opt-in required", false);

      for (const [index, minutes] of [5, 20, 60, 60, 60].entries()) {
        const current = yield* world.fire;
        const now = yield* Clock.currentTimeMillis;

        expect(current).toMatchObject({
          alarmAt: now + minutes * 60_000,
          consecutiveRetryableLeaseRefusals: index + 1,
          reason: "Opt-in required",
          state: "reading",
        });
        world.reboot();
      }

      world.setLease(null);
      const unknown = yield* world.fire;
      const now = yield* Clock.currentTimeMillis;

      expect(unknown).toMatchObject({
        alarmAt: now + 3_600_000,
        consecutiveRetryableLeaseRefusals: 5,
        reason: "Opt-in required",
      });
      world.setLease(true);
      expect(yield* world.fire).toMatchObject({
        consecutiveRetryableLeaseRefusals: 0,
        reason: "",
        state: "reading",
      });
      world.refuseLease("Opt-in required again", false);
      expect(yield* world.fire).toMatchObject({
        consecutiveRetryableLeaseRefusals: 1,
        reason: "Opt-in required again",
      });
      expect(world.notices).toEqual([]);
      expect(world.calls).toEqual(["first"]);
    })
);

it.effect(
  "mail pulls a backed-off idle probe forward and retries a transport blip at the routine cadence",
  () =>
    Effect.gen(function* pendingDuringIdleBackoff() {
      const world = makeWorld();

      yield* world.wake(trigger("first"));
      yield* world.fire;
      world.refuseLease("Opt-in required", false);
      yield* world.fire;
      yield* world.fire;
      yield* world.fire;
      const now = yield* Clock.currentTimeMillis;

      expect(world.deadline()).toBe(now + 3_600_000);
      world.setLease(null);
      yield* world.wake(trigger("pending"));
      expect(world.deadline()).toBe(now);
      expect(world.checks()).toBe(3);

      const waiting = yield* world.fire;

      expect(world.checks()).toBe(4);
      expect(yield* Clock.currentTimeMillis).toBe(now);
      expect(waiting.alarmAt).toBeGreaterThanOrEqual(now + 300_000);
      expect(waiting.alarmAt).toBeLessThanOrEqual(now + 330_000);
      expect(waiting).toMatchObject({
        consecutiveRetryableLeaseRefusals: 3,
        pending: { messageId: "pending", probeAt: waiting.alarmAt },
        state: "reading",
      });
      expect(world.deadline()).toBe(waiting.alarmAt);

      world.reboot();
      world.setLease(false);
      expect(yield* world.fire).toMatchObject({
        messageId: "pending",
        state: "waking",
      });
      expect((yield* world.fire).state).toBe("reading");
      expect(world.calls).toEqual(["first", "pending"]);
      expect(world.notices).toEqual([]);
    })
);

it.effect(
  "invalid lease counts survive backoff and terminal failure and clear on a new successful wake",
  () =>
    Effect.gen(function* invalidRecovery() {
      const world = makeWorld();

      yield* world.wake(trigger("first"));
      yield* world.fire;
      world.invalidateLease("First bad lease");
      yield* world.fire;
      world.invalidateLease("Second bad lease");
      yield* world.wake(trigger("retry"));
      expect(yield* world.fire).toMatchObject({
        consecutiveInvalidLeaseChecks: 2,
        reason: "Second bad lease",
        state: "backoff",
      });
      world.reboot();
      world.setReceipt({ reason: "New restore failure", result: "failed" });
      expect(yield* world.fire).toMatchObject({
        consecutiveInvalidLeaseChecks: 2,
        reason: "New restore failure",
        state: "backoff",
      });
      world.setReceipt({
        permanent: true,
        reason: "Terminal restore refusal",
        result: "failed",
      });
      expect(yield* world.fire).toMatchObject({
        consecutiveInvalidLeaseChecks: 2,
        reason: "Terminal restore refusal",
        state: "wake-failed",
      });
      expect(world.notices).toEqual(["failed:retry"]);
      yield* world.wake(trigger("recovery"));
      world.setResult("restored");
      expect(yield* world.fire).toMatchObject({
        consecutiveInvalidLeaseChecks: 0,
        reason: "restored",
        state: "reading",
      });
      expect(world.calls).toEqual(["first", "retry", "retry", "recovery"]);
    })
);

it.effect(
  "an idle permanent refusal persists across reboot and live checks and logs exactly once without a notice",
  () => {
    const logs: unknown[] = [];

    return Effect.gen(function* durableRefusal() {
      const world = makeWorld();

      const receipt = {
        messageId: null,
        name: desk,
        permanent: true,
        reason: "Row is closed",
      };

      yield* world.wake(trigger("old"));
      yield* world.fire;
      world.refuseLease(receipt.reason);
      const stopped = yield* world.fire;
      const at = yield* Clock.currentTimeMillis;
      const lastRefusal = { ...receipt, at };

      expect(stopped).toMatchObject({ lastRefusal, state: "wake-failed" });
      world.reboot();
      yield* world.alarm;
      expect(yield* world.inspect).toMatchObject({ lastRefusal });
      expect(world.notices).toEqual([]);

      yield* world.wake(trigger("new"));
      yield* world.fire;
      world.setLease(true);
      expect(yield* world.fire).toMatchObject({
        lastRefusal,
        state: "reading",
      });
      expect(logs).toEqual([{ event: "desk-wake-refusal", ...lastRefusal }]);
      expect(world.calls).toEqual(["old", "new"]);
      expect(world.notices).toEqual([]);
    }).pipe(
      Effect.provide(
        Logger.layer([
          Logger.formatStructured.pipe(
            Logger.map(({ message }) => {
              if (
                Schema.is(
                  Schema.Struct({ event: Schema.Literal("desk-wake-refusal") })
                )(message)
              ) {
                logs.push(message);
              }

              return message;
            })
          ),
        ])
      )
    );
  }
);

it.effect(
  "a stored refusal from before observation times still decodes and does not log again",
  () =>
    Effect.gen(function* previousReceipt() {
      const world = makeWorld();

      const lastRefusal = {
        messageId: null,
        name: desk,
        permanent: true,
        reason: "Row was closed",
      };

      const logs: { level: string; message: unknown }[] = [];

      yield* world.wake(trigger("old"));

      const reading = yield* world.fire;

      world.storage.sql.exec(
        "UPDATE desk_waker_state SET value = ? WHERE id = 1",
        JSON.stringify({ desk: { ...reading, lastRefusal }, name: desk })
      );
      world.reboot();
      expect((yield* world.inspect).lastRefusal).toEqual(lastRefusal);
      expect(
        (yield* world.fire.pipe(Effect.provide(captureLogs(logs)))).lastRefusal
      ).toEqual(lastRefusal);
      expect(logs.filter(({ level }) => level === "INFO")).toEqual([]);
    })
);

it.effect(
  "the latest retryable refusal is inspectable for idle, pending lease and restore probes",
  () =>
    Effect.gen(function* retryableRefusals() {
      const world = makeWorld();

      yield* world.wake(trigger("old"));
      yield* world.fire;
      world.refuseLease("Idle opt-out", false);
      expect(yield* world.fire).toMatchObject({
        lastRefusal: {
          messageId: null,
          name: desk,
          permanent: false,
          reason: "Idle opt-out",
        },
      });

      yield* world.wake(trigger("next"));
      world.refuseLease("Pending opt-out", false);
      expect(yield* world.fire).toMatchObject({
        lastRefusal: {
          messageId: "next",
          name: desk,
          permanent: false,
          reason: "Pending opt-out",
        },
      });

      world.setReceipt({
        permanent: false,
        reason: "Restore opt-out",
        result: "failed",
      });
      expect(yield* world.fire).toMatchObject({
        lastRefusal: {
          messageId: "next",
          name: desk,
          permanent: false,
          reason: "Restore opt-out",
        },
      });
      world.setResult("failed");
      expect(yield* world.fire).toMatchObject({
        lastRefusal: {
          messageId: "next",
          name: desk,
          permanent: false,
          reason: "Restore opt-out",
        },
        reason: "failed",
      });
    })
);

it.effect(
  "an explicitly permanent lease refusal stops probing even without pending mail, and fresh mail can wake again",
  () =>
    Effect.gen(function* permanentWithoutTrigger() {
      const world = makeWorld();
      const reason = "Row is closed (Muster permanent=true)";

      yield* world.wake(trigger("previous"));
      yield* world.fire;
      world.refuseLease(reason);
      expect(yield* world.fire).toMatchObject({
        alarmAt: null,
        messageId: "previous",
        pending: null,
        reason,
        state: "wake-failed",
      });
      yield* TestClock.adjust("1 hour");
      yield* world.alarm;
      expect(world.deadline()).toBeNull();
      expect(world.checks()).toBe(1);
      expect(world.notices).toEqual([]);
      yield* world.wake(trigger("fresh"));
      expect((yield* world.fire).state).toBe("reading");
      expect(world.calls).toEqual(["previous", "fresh"]);
    })
);

it.effect(
  "mail arriving mid-probe joins the original lease refusal without substituting or replaying its id",
  () =>
    Effect.gen(function* joinWhileProbing() {
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      const world = makeWorld(
        Effect.void,
        Deferred.succeed(entered, true).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.asVoid
        )
      );

      yield* world.wake(trigger("previous"));
      yield* world.fire;
      world.refuseLease("Not opted in (Muster permanent=false)", false);
      yield* world.wake(trigger("first"));

      const probing = yield* world.fire.pipe(Effect.forkChild);

      yield* Deferred.await(entered);

      const joined = yield* world
        .wake(trigger("joined"))
        .pipe(Effect.forkChild);

      yield* TestClock.adjust(0);
      yield* Deferred.succeed(release, true);

      expect(yield* Fiber.join(probing)).toMatchObject({
        state: "backoff",
        messageId: "first",
      });
      yield* Fiber.join(joined);
      world.setReceipt({
        permanent: true,
        reason: "Row is closed (Muster permanent=true)",
        result: "failed",
      });
      expect(yield* world.fire).toMatchObject({
        state: "wake-failed",
        messageId: "first",
      });
      yield* world.wake(trigger("first", 21));
      yield* world.wake(trigger("joined", 22));
      yield* world.alarm;
      expect(world.calls).toEqual(["previous", "first"]);
      expect(world.deadline()).toBeNull();
      expect(world.notices).toEqual(["failed:first"]);
    })
);

it.effect(
  "mail arriving during an idle permanent refusal gets its own wake and truthful failure notice",
  () =>
    Effect.gen(function* joinIdleProbe() {
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      const world = makeWorld(
        Effect.void,
        Deferred.succeed(entered, true).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.asVoid
        )
      );

      yield* world.wake(trigger("previous"));
      yield* world.fire;
      world.refuseLease("Idle lease refused");

      const probing = yield* world.fire.pipe(Effect.forkChild);
      yield* Deferred.await(entered);

      const joined = yield* world
        .wake(trigger("joined-idle"))
        .pipe(Effect.forkChild);

      yield* TestClock.adjust(0);
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(probing);
      yield* Fiber.join(joined);

      expect(world.notices).toEqual([]);
      expect(yield* world.inspect).toMatchObject({
        messageId: "joined-idle",
        state: "waking",
      });
      world.setReceipt({
        permanent: true,
        reason: "New wake refused",
        result: "failed",
      });
      expect(yield* world.fire).toMatchObject({
        messageId: "joined-idle",
        state: "wake-failed",
      });
      yield* world.wake(trigger("joined-idle", 23));
      yield* world.alarm;
      expect(world.calls).toEqual(["previous", "joined-idle"]);
      expect(world.notices).toEqual(["failed:joined-idle"]);
      expect(world.noticeText[0]).toContain("joined-idle");
      expect(world.noticeText[0]).toContain("New wake refused");
    })
);

for (const oldState of ["reading", "wake-failed"] as const) {
  it.effect(
    `a 695a200 ${oldState} row loads without replaying the old trigger`,
    () =>
      Effect.gen(function* readOldRow() {
        const world = makeWorld();
        const alarmAt = oldState === "reading" ? 300_000 : null;

        const oldDesk = {
          alarmAt,
          attempts: 1,
          messageId: "legacy",
          pending: null,
          ready: false,
          reason: "Muster permanent=false treated as terminal",
          state: oldState,
        };

        world.storage.sql.exec(
          "INSERT INTO desk_waker_state (id, value) VALUES (1, ?)",
          JSON.stringify({ desk: oldDesk, name: desk })
        );
        world.storage.sql.exec(
          "INSERT INTO desk_waker_messages (message_id, seq, recorded_at, started_at) VALUES ('legacy', 1, ?, 0)",
          trigger("legacy").recordedAt
        );
        world.reboot();
        expect(yield* world.inspect).toEqual(oldDesk);
        yield* world.wake(trigger("legacy", 4));
        yield* TestClock.setTime(300_000);
        world.setLease(false);
        yield* world.alarm;
        expect((yield* world.inspect).state).toBe(
          oldState === "reading" ? "asleep" : "wake-failed"
        );
        expect(world.deadline()).toBeNull();
        expect(world.calls).toEqual([]);
        expect(world.notices).toEqual([]);
        yield* world.wake(trigger("fresh"));
        expect((yield* world.fire).state).toBe("reading");
        expect(world.calls).toEqual(["fresh"]);
      })
  );
}

it.effect(
  "an incoming trigger joins a wake without waiting for the slow host",
  () =>
    Effect.gen(function* joinWhileRestoring() {
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      const world = makeWorld(
        Deferred.succeed(entered, true).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.asVoid
        )
      );

      yield* world.wake(trigger("first"));
      const running = yield* world.fire.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* world.wake(trigger("joined"));
      expect(world.calls).toEqual(["first"]);
      yield* Deferred.succeed(release, true);
      expect((yield* Fiber.join(running)).state).toBe("reading");
      world.setLease(false);
      expect((yield* world.fire).state).toBe("asleep");
      yield* world.wake(trigger("joined"));
      expect(world.deadline()).toBeNull();
    })
);

for (const first of ["lease", "restore"] as const) {
  it.effect.prop(
    `retryable ${first} refusal backs off at 5, 20 and 60 minutes without spinning or replay`,
    {
      earlyOffsets: Arbitrary.schema(
        Schema.Array(
          Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3_599_999 }))
        ).pipe(Schema.check(Schema.isMaxLength(5)))
      ),
    },
    ({ earlyOffsets }) =>
      Effect.gen(function* refusalBackoff() {
        const world = makeWorld();
        const leaseReason = "Machine not opted in (Muster permanent=false)";
        const reason = "Latest restore refusal (Muster permanent=false)";
        const fromLease = first === "lease";
        const expected = fromLease ? ["previous"] : [];

        if (fromLease) {
          world.setReceipt({
            ready: true,
            reason: "Previous reader ready",
            result: "restored",
          });
          yield* world.wake(trigger("previous"));
          expect((yield* world.fire).ready).toBe(true);
          world.refuseLease(leaseReason, false);
        }

        world.setReceipt({ reason, result: "failed" });
        yield* world.wake(trigger("initial"));

        for (const [index, delay] of [
          300_000, 1_200_000, 3_600_000,
        ].entries()) {
          world.reboot();
          const state = yield* world.fire;
          const now = yield* Clock.currentTimeMillis;

          if (!fromLease || index > 0) {
            expected.push("initial");
          }

          yield* world.wake(trigger("initial", index));
          yield* world.wake(trigger(`joined-${index}`));
          expect(state).toMatchObject({
            alarmAt: now + delay,
            attempts: index + 1,
            messageId: "initial",
            pending: null,
            ready: null,
            reason: fromLease && index === 0 ? leaseReason : reason,
            state: "backoff",
          });
          expect(world.deadline()).toBe(now + delay);

          const offsets = [
            ...earlyOffsets.map((offset) => 1 + ((offset - 1) % (delay - 1))),
            delay - 1,
          ];

          for (const offset of offsets.toSorted(
            (left, right) => left - right
          )) {
            yield* TestClock.setTime(now + offset);
            yield* world.alarm;
          }

          expect(world.calls).toEqual(expected);
          expect(world.checks()).toBe(fromLease ? 1 : 0);
          expect(world.notices).toEqual([]);
        }

        expected.push("initial");
        expect(yield* world.fire).toMatchObject({
          alarmAt: null,
          attempts: 4,
          messageId: "initial",
          pending: null,
          reason,
          state: "wake-failed",
        });
        expect(world.noticeText[0]).toContain(reason);
        yield* world.alarm;
        yield* world.wake(trigger("initial", 17));
        yield* world.alarm;
        expect(world.deadline()).toBeNull();
        expect(world.calls).toEqual(expected);
        expect(world.notices).toEqual(["failed:initial"]);
        world.setResult("restored");
        yield* world.wake(trigger("new", 2));
        expect((yield* world.fire).state).toBe("reading");
        expect(world.calls).toEqual([...expected, "new"]);
      })
  );
}

it.effect(
  "a permanent Muster refusal stops immediately and alarms with the reason",
  () =>
    Effect.gen(function* refusalAndRecovery() {
      const world = makeWorld();
      world.setReceipt({
        permanent: true,
        reason: "Row is closed (Muster permanent=true)",
        result: "failed",
      });
      yield* world.wake(trigger("refused"));
      const at = yield* Clock.currentTimeMillis;
      const logs: { level: string; message: unknown }[] = [];
      const stopped = yield* world.fire.pipe(Effect.provide(captureLogs(logs)));

      expect(logs.filter(({ level }) => level === "WARN")).toEqual([
        { level: "WARN", message: world.noticeText[0] },
      ]);
      expect(logs.filter(({ level }) => level === "INFO")).toEqual([
        {
          level: "INFO",
          message: {
            at,
            event: "desk-wake-refusal",
            messageId: "refused",
            name: desk,
            permanent: true,
            reason: "Row is closed (Muster permanent=true)",
          },
        },
      ]);
      expect(stopped).toMatchObject({
        alarmAt: null,
        attempts: 1,
        lastRefusal: {
          at,
          messageId: "refused",
          name: desk,
          permanent: true,
          reason: "Row is closed (Muster permanent=true)",
        },
        messageId: "refused",
        reason: "Row is closed (Muster permanent=true)",
        state: "wake-failed",
      });
      yield* world.alarm;
      yield* world.wake(trigger("refused", 17));
      expect(world.deadline()).toBeNull();
      expect(world.notices).toEqual(["failed:refused"]);
      expect(world.noticeText[0]).toContain(
        "Row is closed (Muster permanent=true)"
      );
      expect(world.calls).toEqual(["refused"]);
    })
);

it.effect(
  "in-flight duplicates retry every five minutes without spending failures and expose readiness on restore",
  () =>
    Effect.gen(function* waitForOriginal() {
      const world = makeWorld();
      world.setReceipt({
        inProgress: true,
        ready: false,
        reason: "wake in progress",
        result: "failed",
      });
      yield* world.wake(trigger("in-progress"));

      for (const _ of Array.from({ length: 5 })) {
        expect(yield* world.fire).toMatchObject({
          attempts: 0,
          ready: false,
          state: "backoff",
        });
        expect(world.deadline()).toBe(
          (yield* Clock.currentTimeMillis) + 300_000
        );
        expect(world.notices).toEqual([]);
        world.reboot();
      }

      world.setReceipt({
        ready: true,
        reason: "original restore finished",
        result: "restored",
      });
      expect(yield* world.fire).toMatchObject({
        attempts: 1,
        ready: true,
        state: "reading",
      });
      expect(world.calls).toEqual(
        Array.from({ length: 6 }, () => "in-progress")
      );
    })
);

it.effect(
  "alarms on the seventh wake in a rolling day without blocking it",
  () =>
    Effect.gen(function* churn() {
      const world = makeWorld();
      world.setResult("lost");
      yield* world.wake(trigger("old"));
      expect((yield* world.fire).state).toBe("asleep");
      yield* TestClock.adjust(24 * 60 * 60 * 1000);

      for (const index of Array.from({ length: 8 }, (_, i) => i)) {
        yield* world.wake(trigger(`wake-${index}`));
        expect((yield* world.fire).state).toBe("asleep");
      }

      expect(world.notices).toEqual(["churn:wake-6"]);
      expect(world.calls).toHaveLength(9);
    })
);

const RefusalHistory = Schema.Array(
  Schema.Struct({
    idleAlarm: Schema.Boolean,
    refused: Schema.Boolean,
    reboot: Schema.Boolean,
  })
).check(Schema.isMaxLength(5));

it.effect.prop(
  "each admitted fresh trigger is handled or named in a failure notice across alarm and reboot histories",
  {
    history: Arbitrary.schema(RefusalHistory),
  },
  ({ history }) =>
    Effect.gen(function* refusalHistory() {
      const world = makeWorld();
      const failed: string[] = [];
      let reading = true;

      yield* world.wake(trigger("initial"));
      yield* world.fire;

      for (const [index, { idleAlarm, refused, reboot }] of history.entries()) {
        const id = `fresh-${index}`;
        world.refuseLease("Permanent lease refusal");
        world.setReceipt(
          refused
            ? {
                permanent: true,
                reason: "Permanent restore refusal",
                result: "failed",
              }
            : { reason: "restored", result: "restored" }
        );

        if (idleAlarm && world.deadline() !== null) {
          yield* world.fire;
        }

        yield* world.wake(trigger(id));

        if (reboot) {
          world.reboot();
        }

        yield* world.fire;
        const rejectedByLease: boolean = reading && !idleAlarm;
        const rejected: boolean = rejectedByLease || refused;
        reading = !rejected;

        if (rejected) {
          failed.push(`failed:${id}`);
        }

        yield* world.wake(trigger(id, 20));
        expect((yield* world.inspect).state).toBe(
          rejected ? "wake-failed" : "reading"
        );
        expect(world.notices).toEqual(failed);
        expect(world.calls.filter((call) => call === id)).toHaveLength(
          rejectedByLease ? 0 : 1
        );
      }
    })
);

const History = Schema.Array(
  Schema.Struct({
    id: Schema.Int.check(Schema.isBetween({ maximum: 7, minimum: 0 })),
    reboot: Schema.Boolean,
    repeats: Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 0 })),
  })
).check(Schema.isMaxLength(24));

it.effect.prop(
  "replayed histories admit each distinct trigger at most once, across eviction and sequence changes",
  {
    history: Arbitrary.schema(History),
  },
  ({ history }) =>
    Effect.gen(function* replay() {
      const world = makeWorld();
      const seen = new Set<string>();
      world.setResult("lost");

      for (const { id, reboot, repeats } of history) {
        const key = `event-${id}`;
        yield* world.wake(trigger(key));

        if (reboot) {
          world.reboot();
        }

        for (let index = 0; index < repeats; index += 1) {
          yield* world.wake(trigger(key, index));
        }

        if (!seen.has(key)) {
          seen.add(key);
          expect((yield* world.fire).state).toBe("asleep");
        }

        expect(world.deadline()).toBeNull();
        expect(world.calls).toEqual([...seen]);
      }
    })
);
