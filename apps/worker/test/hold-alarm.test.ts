import { expect, it } from "@effect/vitest";
import { HeldSchema } from "@mischief/core";
import { nodeSqlStorage } from "@mischief/plan-run/node";
import { Effect, Option, Schema } from "effect";

import {
  alarmOnHolds,
  alarmOnFailure,
  fixEscalationAtFirstSubmit,
  holdAlarmTargets,
} from "../src/escalation.js";

const caller = "fixture/desk";

const did = "did:web:fixture.desk.pi.ratking-fleet.invalid";

const bridgeReason =
  "Host git fetch exited 128. Check the allowlisted mirror and host installation, then retry the pinned sha.";

const fixture = (scenario: string, target: string) => {
  const storage = nodeSqlStorage(":memory:");
  const seals: { to: string; body: string; envelope: string }[] = [];
  const sent: string[] = [];
  const delivered = new Set<string>();
  const issuer = scenario === "missing" ? "did:web:unmapped.invalid" : did;
  fixEscalationAtFirstSubmit(
    storage,
    JSON.stringify(target === "none" ? {} : { escalateTo: target })
  );

  const ports = {
    storage,
    objectName: () => Option.some(`${issuer}/object-1`),
    mailReach: () =>
      JSON.stringify({
        [did]:
          scenario === "denied"
            ? ["desk/owner"]
            : [caller, "desk/owner", "desk/host"],
      }),
    postbox: () => ({
      // @effect-diagnostics-next-line asyncFunction:off -- Fake Durable Object RPC returns a Promise.
      seal: async (objectName: string, to: string, body: string) => {
        await Promise.resolve();
        const messageId = String(seals.length);
        const envelope = JSON.stringify({ body, objectName, to, messageId });
        seals.push({ body, to, envelope });

        return { ok: true as const, envelope, messageId };
      },
      // @effect-diagnostics-next-line asyncFunction:off -- Fake Durable Object RPC returns a Promise.
      send: async (envelope: string) => {
        await Promise.resolve();
        sent.push(envelope);

        if (seals.find((row) => row.envelope === envelope)?.to === caller) {
          if (scenario === "refused") {
            return {
              ok: false as const,
              reason: "the mailbox refused the message: not enrolled",
            };
          }

          if (scenario === "unconfirmed" && sent.length === 1) {
            delivered.add(envelope);

            throw new Error("timeout");
          }
        }

        delivered.add(envelope);

        return { ok: true as const };
      },
    }),
  };

  return { ports, seals, sent, delivered, issuer };
};

it.effect.prop(
  "the submitter gets the bridge reason, explicit targets still receive one copy, and retries reuse sealed bytes",
  {
    held: HeldSchema,
    target: Schema.Literals(["desk/owner", caller, "desk/host", "none"]),
  },
  ({ held, target }) =>
    Effect.gen(function* addressed() {
      const { ports, seals, sent, delivered } = fixture("ok", target);
      const alarm = alarmOnHolds(ports, ["desk/host", "desk/backup"]);

      const announce = () =>
        alarm("held-run", [{ ...held, error: bridgeReason }], 6, "hold-alarm");

      yield* announce();
      const originals = [...sent];
      yield* announce();
      expect(sent).toEqual([...originals, ...originals]);
      expect(seals.map((row) => row.to).toSorted()).toEqual(
        [
          ...new Set([caller, ...(target === "none" ? [] : [target])]),
        ].toSorted()
      );
      expect(delivered.size).toBe(seals.length);

      for (const { body } of seals) {
        expect(body).toContain("held-run");
        expect(body).toContain(held.provider);
        expect(body).toContain(String(held.status ?? "unknown"));
        expect(body).toContain(bridgeReason);
        expect(body).not.toContain("Fix the model proxy");
        expect(body).toContain("6 automatic provider resume attempts");
      }
    }),
  { arbitrary: { runs: 30 } }
);

it.effect.each([
  { scenario: "missing", expected: "no mailbox" },
  { scenario: "denied", expected: "mail reach" },
  { scenario: "refused", expected: "refused" },
  { scenario: "unconfirmed", expected: "may already have" },
])(
  "host fallback for %s explains the route, with one delivery per recipient",
  ({ scenario, expected }) =>
    Effect.gen(function* fallback() {
      const { ports, seals, delivered, issuer, sent } = fixture(
        scenario,
        "none"
      );

      const alarm = alarmOnHolds(
        ports,
        holdAlarmTargets("desk/host,desk/backup,desk/host")
      );

      yield* alarm("held-run", [], 6, "hold-alarm");
      const first = [...sent];
      yield* alarm("held-run", [], 6, "hold-alarm");
      const copies = seals.filter((row) => row.to !== caller);
      expect(copies.map((row) => row.to)).toEqual(["desk/host", "desk/backup"]);

      for (const copy of copies) {
        expect(copy.body).toContain(scenario === "missing" ? issuer : caller);
        expect(copy.body).toContain(expected);
        expect(delivered.has(copy.envelope)).toBe(true);
      }

      if (scenario === "unconfirmed") {
        expect(sent).toEqual([...first, first[0]]);
        expect(delivered.size).toBe(3);
      } else {
        expect(sent).toEqual([...first, ...first]);
        expect(delivered.size).toBe(2);
      }
    })
);

it.effect("a fallback desk named explicitly gets a single sealed notice", () =>
  Effect.gen(function* overlap() {
    const { ports, seals, sent } = fixture("refused", "desk/host");
    yield* alarmOnHolds(ports, ["desk/host", "desk/backup"])(
      "held-run",
      [],
      6,
      "hold-alarm"
    );
    expect(seals.map((row) => row.to)).toEqual([
      caller,
      "desk/host",
      "desk/backup",
    ]);
    expect(sent).toHaveLength(3);
  })
);

it.effect.each(["none", caller, "desk/owner"])(
  "terminal failures notify the submitter even with escalation %s",
  (target) =>
    Effect.gen(function* terminal() {
      const { ports, seals } = fixture("ok", target);
      const reason = "HTTP 400: git stdout exceeded the 16 MiB limit.";
      yield* alarmOnFailure(ports)(
        "failed-run",
        [{ key: "review", reason }],
        "failed"
      );
      expect(seals.map((row) => row.to).toSorted()).toEqual(
        target === "desk/owner" ? ["desk/owner", caller] : [caller]
      );

      for (const { body } of seals) {
        expect(body).toContain(reason);
        expect(body).toContain("will not continue on its own");
      }
    })
);
