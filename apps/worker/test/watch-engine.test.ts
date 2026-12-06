import { expect, it } from "@effect/vitest";
import type { WatchDefinition } from "@mischief/core";
import { Clock, Effect, Exit, Result, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { TestClock } from "effect/testing";
import { vi } from "vitest";

import type { WatchMail } from "../src/mailroom-port.js";
import { reserveWatchWake } from "../src/watch-budget.js";
import { checkHttp } from "../src/watch-check.js";
import type { CheckResult } from "../src/watch-check.js";
import { watchEngine } from "../src/watch-engine.js";
import type { Checkpoint, Delivery } from "../src/watch-machine.js";
import { WatchCheckpoint } from "../src/watch-machine.js";

const owner = "did:web:watch-test.pi.ratking-fleet.invalid";

const watchId = `watch-${"a".repeat(64)}`;

const definition: typeof WatchDefinition.Type = {
  condition: { expect: { state: "idle" }, peonId: "example", type: "peon" },
  intervalSeconds: 60,
  kind: "repeat",
  label: "Example watch",
  message: { body: "The build is ready.", summary: "Ready" },
  notify: { cc: [], to: ["example/desk"] },
  timeoutSeconds: 24 * 60 * 60,
};

const observed = (cursor: string): CheckResult => ({
  cursor,
  detail: "matched",
  evidence: "Example evidence",
  outcome: "true",
});

const dayMs = 86_400_000;

const alwaysAccept: (
  delivery: Delivery
) => "accepted" | "refused" | "uncertain" = () => "accepted";

const CrashPointSchema = Schema.Literals([
  "beforeSeal",
  "beforeSave",
  "afterSave",
  "afterSend",
]);

type CrashPoint = typeof CrashPointSchema.Type;

const decodeCheckpointJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(WatchCheckpoint)
);

const makeWorld = (
  usedInitially: readonly string[] = [],
  usedTomorrow: readonly string[] = []
) => {
  let record: Checkpoint | undefined;
  const cursors = new Set<string>();
  const sent: { readonly delivery: Delivery; readonly envelope: string }[] = [];
  const sealed: string[] = [];
  const sealedMail: WatchMail[] = [];

  const budget = new Map([
    ["0/example/desk", usedInitially],
    ["1/example/desk", usedTomorrow],
  ]);

  const attempts: number[] = [];

  let sendOutcome = alwaysAccept;

  let checks = 0;
  let crashAfterClaim = false;
  let result: CheckResult = { detail: "not ready", outcome: "false" };
  const cuts = new Map<string, CrashPoint>();
  const persisted = new Map<string, string>();
  const crash = Effect.die("simulated power loss");

  const cutAt = (name: string, point: CrashPoint) =>
    cuts.get(name) === point && cuts.delete(name);

  const boot = () =>
    watchEngine({
      load: Effect.sync(() => record),
      save: (checkpoint) =>
        Effect.gen(function* save() {
          const newlySealed = (checkpoint.pending?.deliveries ?? []).flatMap(
            ({ name, envelope }) =>
              envelope === undefined || persisted.has(name)
                ? []
                : [{ name, envelope }]
          );

          for (const { name } of newlySealed) {
            if (cutAt(name, "beforeSave")) {
              return yield* crash;
            }
          }

          record = checkpoint;

          if (crashAfterClaim && checkpoint.watch.state === "checking") {
            crashAfterClaim = false;

            return yield* crash;
          }

          if (checkpoint.pending !== null) {
            cursors.add(checkpoint.pending.firing.cursor);
          }

          for (const { name, envelope } of newlySealed) {
            persisted.set(name, envelope);

            if (cutAt(name, "afterSave")) {
              return yield* crash;
            }
          }

          return yield* Effect.void;
        }),
      seen: (cursor) => Effect.sync(() => cursors.has(cursor)),
      check: () =>
        Effect.sync(() => {
          checks += 1;

          return result;
        }),
      reserve: (name, at, key) =>
        Effect.sync(() => {
          const day = `${Math.floor(at / dayMs)}/${name}`;
          const proposed = reserveWatchWake(budget.get(day) ?? [], key);
          budget.set(day, proposed.used);

          return proposed.allowed;
        }),
      seal: (mail) =>
        Effect.suspend(() => {
          if (cutAt(mail.recipient, "beforeSeal")) {
            return crash;
          }

          const envelope = JSON.stringify([mail, sealed.length]);
          sealed.push(envelope);
          sealedMail.push(mail);

          return Effect.succeed(envelope);
        }),
      send: (delivery, envelope) =>
        Effect.gen(function* send() {
          attempts.push(yield* Clock.currentTimeMillis);
          sent.push({ delivery, envelope });

          if (cutAt(delivery.name, "afterSend")) {
            return yield* crash;
          }

          return sendOutcome(delivery);
        }),
    });

  let engine = boot();

  return {
    arm: (
      kind: "once" | "repeat" = "repeat",
      overrides: Partial<typeof definition> = {}
    ) =>
      Effect.suspend(() =>
        engine.arm(watchId, owner, { ...definition, kind, ...overrides })
      ),
    attempts,
    nextAt: () => record?.nextAt,
    outcome: (send: typeof sendOutcome) => {
      sendOutcome = send;
    },
    checks: () => checks,
    cut: (stage: CrashPoint, name = "example/desk") => {
      cuts.set(name, stage);
    },
    persisted,
    inspect: Effect.suspend(() => engine.inspect(owner)),
    crashAfterClaim: () => {
      crashAfterClaim = true;
    },
    reboot: (savedJson?: string) => {
      if (savedJson !== undefined) {
        record = decodeCheckpointJson(savedJson);
      } else if (record !== undefined) {
        record = decodeCheckpointJson(JSON.stringify(record));
      }

      engine = boot();
    },
    sealed,
    sealedMail,
    sent,
    stop: (caller: string, state: "done" | "cancelled") =>
      Effect.suspend(() => engine.stop(caller, state)),
    alarmAt: (at: number, next: CheckResult) =>
      Effect.gen(function* alarmAt() {
        result = next;
        yield* TestClock.setTime(at);
        yield* engine.alarm;

        return yield* engine.inspect(owner);
      }),
    tick: (next: CheckResult, missed = 0) =>
      Effect.gen(function* tick() {
        if (record?.nextAt === null || record === undefined) {
          return yield* Effect.die("No watch alarm was set");
        }

        result = next;
        yield* TestClock.setTime(record.nextAt + missed * 60_000);
        yield* engine.alarm;

        return yield* engine.inspect(owner);
      }),
  };
};

it.effect(
  "a restored three-hour repeat checks once when its last due alarm arrives late",
  () =>
    Effect.gen(function* coldLateRepeat() {
      const world = makeWorld();
      const start = yield* Clock.currentTimeMillis;
      yield* world.arm("repeat", {
        intervalSeconds: 10_800,
        timeoutSeconds: 10_830,
      });
      world.reboot();
      const deliveredAt = start + 10_920_000;
      const first = yield* world.alarmAt(deliveredAt, observed("last check"));
      expect(first.watch.state).toBe("expired");
      expect(first.lastCheck).toMatchObject({
        at: deliveredAt,
        dueAt: start + 10_800_000,
      });
      expect(first.firings).toHaveLength(1);

      world.reboot();

      const duplicate = yield* world.alarmAt(
        deliveredAt,
        observed("last check")
      );

      expect(duplicate.firings).toEqual(first.firings);
      expect(world.checks()).toBe(1);
      expect(world.sent).toHaveLength(1);
      expect(world.nextAt()).toBeNull();
    })
);

it.effect.prop(
  "an expiry alarm never checks when the first interval reaches or exceeds expiry",
  {
    timeout: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 }))
    ),
  },
  ({ timeout }) =>
    Effect.gen(function* expiryOnly() {
      const world = makeWorld();
      const start = yield* Clock.currentTimeMillis;
      yield* world.arm("repeat", { timeoutSeconds: timeout });

      const receipt = yield* world.alarmAt(
        start + timeout * 1000,
        observed("not due")
      );

      expect(receipt.watch.state).toBe("expired");
      expect(receipt.lastCheck).toBeNull();
      expect(world.checks()).toBe(0);
      expect(world.sent).toHaveLength(0);
    })
);

it.effect.prop(
  "the last check and its notification are allowed only inside the expiry grace",
  {
    lateness: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 298, maximum: 302 }))
    ),
  },
  ({ lateness }) =>
    Effect.gen(function* boundedGrace() {
      const world = makeWorld();
      const start = yield* Clock.currentTimeMillis;
      yield* world.arm("repeat", { timeoutSeconds: 61 });

      const receipt = yield* world.alarmAt(
        start + (61 + lateness) * 1000,
        observed("due")
      );

      expect(receipt.watch.state).toBe("expired");

      if (lateness < 300) {
        expect(world.checks()).toBe(1);
        expect(world.sent).toHaveLength(1);
      } else {
        expect(world.checks()).toBe(0);
        expect(world.sent).toHaveLength(0);
        expect(receipt.expiryReason).toContain("expiry grace deadline");
      }
    })
);

it.effect(
  "a cancelled watch ignores a late alarm for a previously due check",
  () =>
    Effect.gen(function* cancelledLateAlarm() {
      const world = makeWorld();
      const start = yield* Clock.currentTimeMillis;
      yield* world.arm("repeat", { timeoutSeconds: 61 });
      yield* TestClock.setTime(start + 60_500);
      yield* world.stop(owner, "cancelled");
      world.reboot();

      const receipt = yield* world.alarmAt(
        start + 62_000,
        observed("cancelled")
      );

      expect(receipt.watch.state).toBe("cancelled");
      expect(world.checks()).toBe(0);
      expect(world.sent).toHaveLength(0);
    })
);

it.effect.prop(
  "legacy checkpoint JSON keeps its armed, checking, and pending delivery behavior",
  { state: Arbitrary.schema(Schema.Literals(["armed", "checking", "fired"])) },
  ({ state }) =>
    Effect.gen(function* legacyCheckpoint() {
      const world = makeWorld();
      const start = yield* Clock.currentTimeMillis;

      const firing = {
        at: start,
        cursor: "old firing",
        messageId: "old message",
        downgraded: [],
      };

      world.reboot(
        JSON.stringify({
          watch: {
            ...definition,
            watchId,
            owner,
            state,
            armedAt: start,
            expiresAt: start + dayMs,
          },
          requestHash: "legacy request",
          nextAt: start + 60_000,
          cursor: state === "fired" ? firing.cursor : null,
          evidence: [],
          lastCheck:
            state === "fired"
              ? { at: start, outcome: "true", detail: "matched" }
              : null,
          firings: [],
          pending: state === "fired" ? { firing, deliveries: null } : null,
        })
      );

      const receipt = yield* world.alarmAt(
        start + 60_000,
        observed("new check")
      );

      expect(receipt.watch.state).toBe("armed");
      expect(receipt.firings.map(({ cursor }) => cursor)).toEqual([
        state === "fired" ? "old firing" : "new check",
      ]);
      expect(world.checks()).toBe(state === "fired" ? 0 : 1);
      expect(world.sent).toHaveLength(1);
    })
);

it.effect.prop(
  "false or failed final checks inside grace are recorded without firing",
  { outcome: Arbitrary.schema(Schema.Literals(["false", "checkError"])) },
  ({ outcome }) =>
    Effect.gen(function* lateNonMatch() {
      const world = makeWorld();
      const start = yield* Clock.currentTimeMillis;
      yield* world.arm("repeat", { timeoutSeconds: 61 });

      const receipt = yield* world.alarmAt(start + 62_000, {
        detail: "no match",
        outcome,
      });

      expect(receipt.watch.state).toBe("expired");
      expect(receipt.lastCheck).toMatchObject({
        at: start + 62_000,
        dueAt: start + 60_000,
        outcome,
      });
      expect(receipt.firings).toEqual([]);
      expect(world.checks()).toBe(1);
      expect(world.sent).toHaveLength(0);
      expect(world.nextAt()).toBeNull();
    })
);

it.effect("a clean late once delivery ends done", () =>
  Effect.gen(function* lateOnce() {
    const world = makeWorld();
    const start = yield* Clock.currentTimeMillis;
    yield* world.arm("once", { timeoutSeconds: 61 });

    const receipt = yield* world.alarmAt(
      start + 62_000,
      observed("final match")
    );

    expect(receipt.watch.state).toBe("done");
    expect(receipt.firings).toHaveLength(1);
    expect(world.sent).toHaveLength(1);
    expect(world.nextAt()).toBeNull();
  })
);

it.effect.prop(
  "a crash after claiming a check retains its due time, but cannot extend grace",
  { inGrace: Arbitrary.schema(Schema.Boolean) },
  ({ inGrace }) =>
    Effect.gen(function* recoverClaim() {
      const world = makeWorld();
      const start = yield* Clock.currentTimeMillis;
      yield* world.arm("repeat", { timeoutSeconds: 61 });
      world.crashAfterClaim();

      const interrupted = yield* Effect.exit(
        world.alarmAt(start + 62_000, observed("missed check"))
      );

      expect(Exit.isFailure(interrupted)).toBe(true);
      expect(world.checks()).toBe(0);
      world.reboot();

      const receipt = yield* world.alarmAt(
        start + (inGrace ? 67_000 : 361_000),
        observed("retried check")
      );

      expect(receipt.watch.state).toBe("expired");
      expect(world.nextAt()).toBeNull();

      if (inGrace) {
        expect(receipt.lastCheck?.dueAt).toBe(start + 60_000);
        expect(world.sent).toHaveLength(1);
        expect(world.checks()).toBe(1);
      } else {
        expect(receipt.lastCheck).toBeNull();
        expect(receipt.expiryReason).toContain("expiry grace deadline");
        expect(world.sent).toHaveLength(0);
        expect(world.checks()).toBe(0);
      }
    })
);

it.effect(
  "a once watch waits through false and checkError, then fires exactly once on true",
  () =>
    Effect.gen(function* onceAfterTrue() {
      const world = makeWorld();
      yield* world.arm("once");
      expect(
        (yield* world.tick({ detail: "not ready", outcome: "false" })).watch
          .state
      ).toBe("armed");
      expect(
        (yield* world.tick({ detail: "server failure", outcome: "checkError" }))
          .lastCheck?.outcome
      ).toBe("checkError");
      expect(world.sent).toHaveLength(0);
      const fired = yield* world.tick(observed("first"));
      expect(fired.watch.state).toBe("done");
      expect(fired.firings).toHaveLength(1);
      expect(world.sent).toHaveLength(1);
    })
);

it.effect.prop(
  "a repeat watch consumes each cursor once, even with missed ticks and restarts",
  {
    choices: Arbitrary.schema(
      Schema.Array(
        Schema.Literals(["first", "second", "third", "false", "error"])
      ).check(Schema.isMinLength(1), Schema.isMaxLength(12))
    ),
  },
  ({ choices }) =>
    Effect.gen(function* matchesCursorModel() {
      const world = makeWorld();
      const model = new Set<string>();
      yield* world.arm();

      for (const choice of choices) {
        world.reboot();

        if (choice === "false") {
          yield* world.tick({ detail: "not ready", outcome: "false" }, 2);
        } else if (choice === "error") {
          yield* world.tick(
            { detail: "server failure", outcome: "checkError" },
            2
          );
        } else {
          yield* world.tick(observed(choice), 2);
          model.add(choice);
        }
      }

      const inspected = yield* world.inspect;
      expect(world.checks()).toBe(choices.length);
      expect(world.sent).toHaveLength(model.size);
      expect(inspected.firings.map(({ cursor }) => cursor)).toEqual([...model]);
    })
);

it.effect(
  "an alarm resumes fired intent before sealing and resends identical bytes after an uncertain send",
  () =>
    Effect.gen(function* preservesEnvelope() {
      const world = makeWorld();
      yield* world.arm("once");
      world.cut("beforeSeal");
      yield* world.tick(observed("result")).pipe(Effect.exit);
      const pending = yield* world.inspect;
      expect(pending.watch.state).toBe("fired");
      expect(world.sent).toHaveLength(0);
      world.reboot();
      world.cut("afterSend");
      yield* world.tick(observed("unused")).pipe(Effect.exit);
      expect(world.sent).toHaveLength(1);
      world.reboot();
      const done = yield* world.tick(observed("still unused"));
      expect(done.firings).toEqual(pending.firings);
      expect(done.watch.state).toBe("done");
      expect(world.checks()).toBe(1);
      expect(world.sealed).toHaveLength(1);
      expect(world.sent.map(({ envelope }) => envelope)).toEqual([
        world.sealed[0],
        world.sealed[0],
      ]);
    })
);

it.effect.prop(
  "crashing each recipient at a generated delivery boundary only sends the first persisted bytes",
  {
    cuts: Arbitrary.schema(
      Schema.Tuple([CrashPointSchema, CrashPointSchema, CrashPointSchema])
    ),
  },
  ({ cuts }) =>
    Effect.gen(function* crashDeliveryModel() {
      const world = makeWorld();

      const schedule = cuts.map((point, index) => ({
        name: `crash-${index}/desk`,
        point,
      }));

      const recipients = schedule.map(({ name }) => name);
      yield* world.arm("once", {
        notify: { to: recipients.slice(0, 2), cc: recipients.slice(2) },
      });

      for (const { name, point } of schedule) {
        world.cut(point, name);
      }

      for (const { name } of schedule) {
        const interrupted = yield* world
          .tick(observed("ready"))
          .pipe(Effect.exit);

        expect(Exit.isFailure(interrupted), name).toBe(true);
        expect((yield* world.inspect).watch.state).toBe("fired");
        world.reboot();
      }

      const receipt = yield* world.tick(observed("ready"));
      expect(receipt.watch.state).toBe("done");
      expect(receipt.firings).toHaveLength(1);
      expect(world.checks()).toBe(1);

      for (const { name, point } of schedule) {
        const sends = world.sent.flatMap(({ delivery, envelope }) =>
          delivery.name === name ? [envelope] : []
        );

        const firstPersisted = world.persisted.get(name);
        expect(firstPersisted).toBeDefined();
        expect(sends).toHaveLength(point === "afterSend" ? 2 : 1);
        expect(sends).toEqual(sends.map(() => firstPersisted));
      }
    })
);

it.effect(
  "addresses each primary directly and uses the first live primary for quiet copies",
  () =>
    Effect.gen(function* addressesWatchFiring() {
      const world = makeWorld(
        Array.from({ length: 20 }, (_, i) => `prior-${i}`)
      );

      const cc = ["example/desk", "copy/desk"];

      yield* world.arm("once", {
        notify: {
          to: ["invalid/0desk", "example/desk", "first/desk", "second/desk"],
          cc: ["copy/desk", "invalid/0copy"],
        },
      });
      yield* world.tick(observed("ready"));

      expect(
        world.sealedMail
          .filter(({ recipient }) => !recipient.startsWith("invalid/"))
          .map(({ recipient, to, cc: copies }) => ({
            recipient,
            to,
            cc: copies,
          }))
      ).toEqual([
        { recipient: "example/desk", to: "first/desk", cc },
        { recipient: "first/desk", to: "first/desk", cc },
        { recipient: "second/desk", to: "second/desk", cc },
        { recipient: "copy/desk", to: "first/desk", cc },
        { recipient: "watch-test", to: undefined, cc: ["watch-test"] },
      ]);
    })
);

it.effect(
  "the 21st wake becomes cc and sends the owner a separate quiet notice",
  () =>
    Effect.gen(function* downgradesWake() {
      const world = makeWorld(
        Array.from({ length: 19 }, (_, index) => `prior-${index}`)
      );

      yield* world.arm();
      yield* world.tick(observed("twentieth"));
      const receipt = yield* world.tick(observed("twenty-first"));
      expect(
        world.sent.map(({ delivery: { name, wake } }) => [name, wake])
      ).toEqual([
        ["example/desk", true],
        ["example/desk", false],
        ["watch-test", false],
      ]);
      expect(receipt.firings.at(-1)?.downgraded).toEqual(["example/desk"]);
    })
);

it.effect(
  "an uncertain send retried on a full UTC day becomes quiet without resealing",
  () =>
    Effect.gen(function* chargesRetryDay() {
      const world = makeWorld(
        [],
        Array.from({ length: 20 }, (_, index) => `day-one-${index}`)
      );

      yield* TestClock.setTime(dayMs - 60_000 - 5000);
      yield* world.arm();
      world.cut("afterSend");
      yield* world.tick(observed("ready")).pipe(Effect.exit);
      world.reboot();
      const receipt = yield* world.tick(observed("unused"));
      expect(
        world.sent.map(({ delivery }) => [delivery.name, delivery.wake])
      ).toEqual([
        ["example/desk", true],
        ["example/desk", false],
        ["watch-test", false],
      ]);
      expect(world.sent[0]?.envelope).toBe(world.sent[1]?.envelope);
      expect(receipt.firings[0]?.downgraded).toEqual(["example/desk"]);
    })
);

it.effect(
  "two completed GitHub runs with the same check name fire separately",
  () =>
    Effect.gen(function* githubRunCursors() {
      const url = "https://checks.example.invalid/status";

      const condition = {
        type: "http",
        url,
        expect: {
          jsonPath: '$.check_runs[?(@.name=="ci")].status',
          equals: "completed",
        },
      } as const;

      const world = makeWorld();
      yield* world.arm();

      for (const id of [501, 502, 501]) {
        const get = vi.fn<typeof fetch>().mockResolvedValue(
          Response.json({
            check_runs: [
              {
                id,
                name: "ci",
                status: "completed",
                head_sha: "a".repeat(40),
                conclusion: "success",
                completed_at: "2026-11-23T22:00:00Z",
              },
            ],
          })
        );

        const result = yield* checkHttp(
          condition,
          "checks.example.invalid",
          get
        );

        expect(result.outcome).toBe("true");
        yield* world.tick(result);
      }

      const { firings } = yield* world.inspect;
      expect(firings).toHaveLength(2);
      expect(firings[0]?.cursor).not.toBe(firings[1]?.cursor);
    })
);

it.effect(
  "expiry stops retrying uncertain mail, keeps refusals, and sends one quiet owner notice",
  () =>
    Effect.gen(function* expiresBeforeRetry() {
      const world = makeWorld();
      world.outcome(({ name, ownerNotice }) => {
        if (ownerNotice) {
          return "accepted";
        }

        return name === "example/desk" ? "refused" : "uncertain";
      });
      yield* world.arm("once", {
        timeoutSeconds: 66,
        notify: { to: ["example/desk", "another/desk"], cc: [] },
      });
      yield* world.tick(observed("ready"));
      yield* world.tick(observed("unused"));
      const receipt = yield* world.tick(observed("unused"));
      expect(receipt.watch.state).toBe("expired");
      expect(receipt.firings[0]?.undelivered).toEqual([
        "example/desk",
        "another/desk",
      ]);
      expect(world.nextAt()).toBeNull();
      expect(
        world.sent.map(({ delivery }) => [delivery.name, delivery.wake])
      ).toEqual([
        ["example/desk", true],
        ["another/desk", true],
        ["another/desk", true],
        ["watch-test", false],
      ]);
    })
);

it.effect(
  "uncertain deliveries get five retries with exponential backoff",
  () =>
    Effect.gen(function* retriesAreBounded() {
      const world = makeWorld();
      world.outcome(() => "uncertain");
      yield* world.arm("once");

      for (let attempt = 0; attempt < 6; attempt += 1) {
        yield* world.tick(observed("ready"));
      }

      expect(world.attempts).toEqual([
        60_000, 65_000, 75_000, 95_000, 135_000, 215_000,
      ]);
      expect(world.nextAt()).toBeNull();
      expect((yield* world.inspect).firings[0]?.undelivered).toEqual([
        "example/desk",
      ]);
      expect(world.sealed).toHaveLength(1);
      expect(new Set(world.sent.map(({ envelope }) => envelope)).size).toBe(1);
    })
);

it.effect("a non-owner cannot cancel or complete an armed watch", () =>
  Effect.gen(function* refusesForeignStop() {
    const world = makeWorld();
    yield* world.arm();

    for (const state of ["cancelled", "done"] as const) {
      const result = yield* world
        .stop("did:web:foreign.invalid", state)
        .pipe(Effect.result);

      expect(Result.getFailure(result)).toMatchObject({
        value: { code: "NotOwner" },
      });
    }

    expect((yield* world.inspect).watch.state).toBe("armed");
  })
);
