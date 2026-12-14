import { expect, it } from "@effect/vitest";
import { nodeSqlStorage } from "@mischief/plan-run/node";
import { Effect, Schema } from "effect";

import { callerThinkLedger } from "../src/caller-thinks.js";

it.effect.prop(
  "project notices count distinct live leases and re-arm only after a quiet lease period",
  {
    ttlMs: Schema.Int.check(
      Schema.isBetween({ minimum: 10, maximum: 600_000 })
    ),
  },
  ({ ttlMs }) =>
    Effect.sync(() => {
      const storage = nodeSqlStorage(":memory:");
      let ledger = callerThinkLedger(storage);

      const take = (index: number, now: number) => {
        ledger.observeProject({
          expires: now + ttlMs,
          id: `${index % 7}/run-${index}`,
          now,
          project: "sample",
          ttlMs,
        });
      };

      for (let index = 0; index < 120; index += 1) {
        take(index, 0);
      }

      take(0, 0);
      expect(ledger.pending()).toBeUndefined();
      ledger.release("0/run-0");
      take(120, 1);
      expect(ledger.pending()).toBeUndefined();
      take(121, 1);
      ledger = callerThinkLedger(storage);
      expect(ledger.pending()).toMatchObject({ serial: 1, to: "peons/desk" });
      ledger.sent(1, "peons/desk");
      expect(ledger.pending()).toMatchObject({ serial: 1, to: "sample/desk" });
      ledger.sent(1, "sample/desk");
      take(122, 2);
      expect(ledger.pending()).toBeUndefined();

      for (let index = 0; index < 121; index += 1) {
        take(index, ttlMs + 2);
      }

      expect(ledger.pending()).toMatchObject({ serial: 2, to: "peons/desk" });
    })
);

it.effect.prop(
  "OpenCode Go sends one notice for the union of request pressure and HTTP 429 pressure",
  {
    start: Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: 1_000_000 })
    ),
  },
  ({ start }) =>
    Effect.sync(() => {
      const storage = nodeSqlStorage(":memory:");
      const ledger = callerThinkLedger(storage);

      for (let index = 0; index < 239; index += 1) {
        ledger.observeGo("request", start);
      }

      expect(ledger.pending()).toBeUndefined();
      ledger.observeGo("request", start + 59_999);
      expect(ledger.pending()).toMatchObject({ serial: 1, to: "peons/desk" });
      expect(ledger.pending()?.text).toContain(
        "240 OpenCode Go requests in a rolling minute"
      );
      ledger.sent(1, "peons/desk");
      ledger.observeGo("limited", start + 59_999);
      ledger.observeGo("limited", start + 60_000);
      expect(ledger.pending()).toBeUndefined();
      ledger.observeGo("request", start + 119_999);
      expect(ledger.pending()).toBeUndefined();
      ledger.observeGo("limited", start + 120_000);
      expect(ledger.pending()).toMatchObject({ serial: 2, to: "peons/desk" });
      expect(ledger.pending()?.text).toContain("HTTP 429");
      ledger.sent(2, "peons/desk");
      ledger.observeGo("limited", start + 120_001);
      expect(ledger.pending()).toBeUndefined();
    })
);
