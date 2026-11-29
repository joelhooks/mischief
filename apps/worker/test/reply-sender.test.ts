import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { vi } from "vitest";

import {
  auditPublicReply,
  replyAuditLine,
  replySenderRefusal,
} from "../src/reply-sender.js";
import { post, prepare, start } from "./workerd.js";

const askPlanTo = (to: string) => ({
  defaults: { agent: {} },
  envelope: {
    maxAgents: 0,
    maxDepth: 3,
    maxSteps: 20,
    maxThinking: "low",
    models: ["sol"],
    names: ["desk/alpha", "desk/beta"],
    thresholds: { judge: 0.8 },
  },
  goal: "Ask one desk",
  id: "asks",
  machine: {
    id: "asks",
    initial: "alpha",
    states: {
      alpha: {
        meta: {
          step: {
            kind: "ask",
            message: "alpha?",
            to,
            writes: "alpha",
          },
        },
        on: { replied: { target: "end" } },
      },
      end: { type: "final" },
    },
  },
});

const Refusal = Schema.Struct({
  _tag: Schema.Literal("ReplyRefused"),
  reason: Schema.String,
});

const Report = Schema.Struct({ status: Schema.String });

const services = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

it.live(
  "over the Worker a caller answers only as itself: another sender is refused, its own name settles its own ask",
  () =>
    Effect.gen(function* bound() {
      const world = yield* prepare(30_000, [], undefined, {
        driverName: "desk.alpha.pi",
        mayMail: ["desk/alpha", "desk/beta"],
      });

      yield* start(world);

      const submitted = yield* post(world, "submitPlan", {
        plan: askPlanTo("desk/beta"),
        runId: "bind",
      });

      const ownRun = yield* post(world, "submitPlan", {
        plan: askPlanTo("desk/alpha"),
        runId: "mine",
      });

      expect(submitted.status).toBe(200);
      expect(ownRun.status).toBe(200);

      const replyTo = "bind/alpha#1";

      const forged = yield* post(world, "deliverReply", {
        body: "forged",
        from: "desk/beta",
        replyTo,
      });

      const refusal = yield* Schema.decodeUnknownEffect(Refusal)(forged.body);

      expect(forged.status).toBe(422);
      expect(refusal.reason).toContain("authenticated caller is desk/alpha");
      expect(refusal.reason).toContain("Postbox");

      const anonymous = yield* post(world, "deliverReply", {
        body: "unsigned",
        replyTo,
      });

      expect(anonymous.status).toBe(422);

      const waiting = yield* post(world, "inspectRun", { runId: "bind" });

      expect(
        (yield* Schema.decodeUnknownEffect(Report)(waiting.body)).status
      ).toBe("waiting-for-reply");

      const own = yield* post(world, "deliverReply", {
        body: "mine",
        from: "desk/alpha",
        replyTo: "mine/alpha#1",
      });

      expect(own.status).toBe(200);
      expect((yield* Schema.decodeUnknownEffect(Report)(own.body)).status).toBe(
        "done"
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  120_000
);

it.prop(
  "the audit line carries route, issuer, sender, run and result, and never the reply body",
  {
    body: Schema.String.check(Schema.isMinLength(12)),
    from: Schema.String.check(Schema.isMinLength(1)),
    result: Schema.Literals([
      "accepted",
      "already-journaled",
      "failed",
      "refused",
    ]),
    route: Schema.Literals(["postbox", "public"]),
  },
  ({ body, from, result, route }) => {
    const line = replyAuditLine({
      at: "2026-11-29T00:00:00.000Z",
      comparison: "match",
      from,
      issuer: "did:web:desk.alpha.pi.ratking-fleet.invalid",
      result,
      route,
      runId: "run-1",
    });

    expect(line).toContain(JSON.stringify(route));
    expect(line).toContain(JSON.stringify(result));
    expect(line).toContain(JSON.stringify(from));
    expect(line).toContain('"runId":"run-1"');
    expect(line).toContain("did:web:desk.alpha.pi.ratking-fleet.invalid");
    expect(line).not.toContain(JSON.stringify(body).slice(1, -1));
  }
);

const logged = (issuer: string, from: string | undefined) =>
  Effect.gen(function* capture() {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    const text = yield* Effect.promise(
      // @effect-diagnostics-next-line asyncFunction:off -- auditPublicReply is the Promise API the Worker handler calls.
      async () => {
        await auditPublicReply(
          "deliverReply",
          issuer,
          JSON.stringify({
            body: "SECRET-REPLY-BODY",
            from,
            replyTo: "run-1/alpha#1",
          }),
          new Response("{}", { status: 200 })
        );

        return spy.mock.calls.flat().join("\n");
      }
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          spy.mockRestore();
        })
      )
    );

    return text;
  });

it.live(
  "a logged public reply names route, issuer, sender, comparison, time, run and result, and never the body",
  () =>
    Effect.gen(function* record() {
      const text = yield* logged(
        "did:web:desk.alpha.pi.ratking-fleet.invalid",
        "desk/alpha"
      );

      expect(text).toContain('"route":"public"');
      expect(text).toContain(
        '"issuer":"did:web:desk.alpha.pi.ratking-fleet.invalid"'
      );
      expect(text).toContain('"from":"desk/alpha"');
      expect(text).toContain('"comparison":"match"');
      expect(text).toMatch(/"at":"\d{4}-\d\d-\d\dT[\d:.]+Z"/u);
      expect(text).toContain('"runId":"run-1"');
      expect(text).toContain('"result":"accepted"');
      expect(text).not.toContain("SECRET-REPLY-BODY");
    })
);

it.live(
  "the logged comparison is the bind's own: a different sender is a mismatch, a missing one is no-from, an alias of the caller's name is a match",
  () =>
    Effect.gen(function* comparisons() {
      const mismatch = yield* logged(
        "did:web:desk.alpha.pi.ratking-fleet.invalid",
        "shadow/judge"
      );

      const none = yield* logged(
        "did:web:desk.alpha.pi.ratking-fleet.invalid",
        undefined
      );

      const alias = yield* logged(
        "did:web:switchboard.ratking-fleet.invalid",
        "ernestine"
      );

      expect(mismatch).toContain('"comparison":"mismatch"');
      expect(none).toContain('"comparison":"no-from"');
      expect(alias).toContain('"comparison":"match"');
      expect(
        replySenderRefusal(
          "did:web:switchboard.ratking-fleet.invalid",
          JSON.stringify({ from: "ernestine", replyTo: "r/a#1" })
        )._tag
      ).toBe("None");
    })
);
