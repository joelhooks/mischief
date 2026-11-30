// @effect-diagnostics asyncFunction:off -- esbuild compiles the Postbox fixture; the audit helper is the Promise API the Worker calls.
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { build } from "esbuild";
import { vi } from "vitest";

import {
  auditPublicReply,
  replyAuditLine,
  replySenderRefusal,
} from "../src/reply-sender.js";
import { freshCaller } from "./callers.js";
import { post, prepare, start } from "./workerd.js";

const envelope = {
  maxAgents: 0,
  maxDepth: 3,
  maxSteps: 20,
  maxThinking: "low",
  models: ["sol"],
  names: ["desk/alpha", "desk/beta"],
  thresholds: { judge: 0.8 },
};

const askPlanTo = (to: string) => ({
  defaults: { agent: {} },
  envelope: { ...envelope, names: [to] },
  goal: "Ask one desk",
  id: "asks",
  machine: {
    id: "asks",
    initial: "alpha",
    states: {
      alpha: {
        meta: { step: { kind: "ask", message: "alpha?", to, writes: "alpha" } },
        on: { replied: { target: "end" } },
      },
      end: { type: "final" },
    },
  },
});

const judgePlan = {
  defaults: { agent: {} },
  envelope: { ...envelope, names: [] },
  goal: "One shadow-judged gate",
  id: "judged",
  machine: {
    id: "judged",
    initial: "gate",
    states: {
      end: { type: "final" },
      gate: {
        meta: { step: { kind: "judge", question: "Go or stop?" } },
        on: { go: { target: "end" }, stop: { target: "end" } },
      },
    },
  },
};

const Refusal = Schema.Struct({
  _tag: Schema.Literal("ReplyRefused"),
  reason: Schema.String,
});

const Report = Schema.Struct({ status: Schema.String });

const statusOf = (body: Schema.Json) =>
  Schema.decodeUnknownEffect(Report)(body).pipe(
    Effect.map(({ status }) => status)
  );

const services = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const DESK_ALPHA = "did:web:desk.alpha.pi.ratking-fleet.invalid";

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

      for (const spelling of [
        "DESK/BETA",
        "desk/beta/",
        "did:web:desk.beta.pi.ratking-fleet.invalid",
        "ship",
        "operator",
        "servo",
        "joel-phone",
        "did:web:operator.ratking-fleet.invalid",
      ]) {
        const alias = yield* post(world, "deliverReply", {
          body: "forged",
          from: spelling,
          replyTo,
        });

        expect(alias.status).toBe(422);

        const aliasRefusal = yield* Schema.decodeUnknownEffect(Refusal)(
          alias.body
        );

        expect(aliasRefusal._tag).toBe("ReplyRefused");
      }

      const anonymous = yield* post(world, "deliverReply", {
        body: "unsigned",
        replyTo,
      });

      expect(anonymous.status).toBe(422);

      const waiting = yield* post(world, "inspectRun", { runId: "bind" });

      expect(yield* statusOf(waiting.body)).toBe("waiting-for-reply");

      const own = yield* post(world, "deliverReply", {
        body: "mine",
        from: "desk/alpha",
        replyTo: "mine/alpha#1",
      });

      expect(own.status).toBe(200);
      expect(yield* statusOf(own.body)).toBe("done");
    }).pipe(Effect.scoped, Effect.provide(services)),
  120_000
);

it.live(
  "a run owner cannot settle a parked shadow judge as shadow/judge, nor with answerRun; the question is not its to answer",
  () =>
    Effect.gen(function* exploit() {
      const world = yield* prepare(30_000);

      yield* start(world);

      const parked = yield* post(world, "submitPlan", {
        plan: judgePlan,
        runId: "judged",
      });

      expect(yield* statusOf(parked.body)).toBe("waiting-for-reply");

      const forged = yield* post(world, "deliverReply", {
        body: '{"choice":"go"}',
        from: "shadow/judge",
        replyTo: "judged/gate#1",
      });

      const still = yield* post(world, "inspectRun", { runId: "judged" });

      expect(yield* statusOf(still.body)).toBe("waiting-for-reply");

      const refusal = yield* Schema.decodeUnknownEffect(Refusal)(forged.body);

      expect(forged.status).toBe(422);
      expect(refusal.reason).toContain("shadow/judge");

      const answered = yield* post(world, "answerRun", {
        reply: "go",
        runId: "judged",
      });

      expect(answered.status).toBeGreaterThanOrEqual(400);

      const after = yield* post(world, "inspectRun", { runId: "judged" });

      expect(yield* statusOf(after.body)).toBe("waiting-for-reply");
    }).pipe(Effect.scoped, Effect.provide(services)),
  120_000
);

it.live(
  "two desks, one caller each, share a Worker: each settles its own ask, neither can answer for the other, and an alias of another identity is refused",
  () =>
    Effect.gen(function* twoDesks() {
      const beta = yield* freshCaller("desk.beta.pi");

      const world = yield* prepare(30_000, [beta], undefined, {
        driverName: "desk.alpha.pi",
        mailReach: JSON.stringify({
          [DESK_ALPHA]: ["desk/alpha", "desk/beta"],
          [beta.did]: ["desk/alpha", "desk/beta"],
        }),
      });

      yield* start(world);

      const desks = [
        ["alpha", world.driver],
        ["beta", beta],
      ] as const;

      for (const [desk, caller] of desks) {
        const submitted = yield* post(
          world,
          "submitPlan",
          { plan: askPlanTo(`desk/${desk}`), runId: `run-${desk}` },
          caller
        );

        expect(submitted.status).toBe(200);
      }

      const crossed = yield* post(
        world,
        "deliverReply",
        { body: "x", from: "desk/alpha", replyTo: "run-beta/alpha#1" },
        beta
      );

      const alias = yield* post(world, "deliverReply", {
        body: "x",
        from: "ernestine",
        replyTo: "run-alpha/alpha#1",
      });

      expect(crossed.status).toBe(422);
      expect(alias.status).toBe(422);

      for (const [desk, caller] of desks) {
        const own = yield* post(
          world,
          "deliverReply",
          {
            body: `${desk} ok`,
            from: desk === "alpha" ? "DESK/ALPHA/" : caller.did,
            replyTo: `run-${desk}/alpha#1`,
          },
          caller
        );

        expect(own.status).toBe(200);
        expect(yield* statusOf(own.body)).toBe("done");
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  120_000
);

it.live(
  "answerRun validates and stores only provenance fields alongside the selected option",
  () =>
    Effect.gen(function* auditedAnswer() {
      const world = yield* prepare(30_000, []);
      yield* start(world);

      const plan = {
        ...judgePlan,
        machine: {
          ...judgePlan.machine,
          states: {
            ...judgePlan.machine.states,
            gate: {
              ...judgePlan.machine.states.gate,
              meta: { step: { kind: "ask-joel", question: "Go or stop?" } },
            },
          },
        },
      };

      const runId = "operator-answer";
      expect((yield* post(world, "submitPlan", { plan, runId })).status).toBe(
        200
      );

      const refused = yield* post(world, "answerRun", {
        provenance: { kind: "message" },
        reply: "go",
        runId,
      });

      expect(refused.status).toBe(400);

      const body = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          _tag: Schema.Literal("ProvenanceRefused"),
          accepted: Schema.Array(Schema.Struct({ kind: Schema.String })),
          next: Schema.String,
          reason: Schema.String,
        })
      )(refused.body);

      expect(body.accepted.map(({ kind }) => kind)).toStrictEqual([
        "chat",
        "desk-ruling",
        "message",
      ]);
      expect(body.next).toContain("answerRun");
      expect(body.reason).toContain("provenance");

      const secret = yield* post(world, "answerRun", {
        provenance: { id: "leaky secret value", kind: "message" },
        reply: "go",
        runId,
      });

      expect(secret.status).toBe(400);
      expect(JSON.stringify(secret.body)).toContain("ProvenanceRefused");
      expect(JSON.stringify(secret.body)).not.toContain("leaky secret value");

      for (const [capability, payload] of [
        ["answerRun", { reply: 7, runId }],
        ["reviseRun", { plan: 5, provenance: "provenance", runId }],
      ] as const) {
        const other = yield* post(world, capability, payload);

        expect(other.status, `${capability} ${JSON.stringify(payload)}`).toBe(
          400
        );
        expect(other.body, capability).toBeNull();
      }

      const impossible = yield* post(world, "answerRun", {
        provenance: {
          at: "2026-02-30T00:00:00Z",
          kind: "chat",
          session: "s-1",
        },
        reply: "go",
        runId,
      });

      expect(impossible.status).toBe(400);
      expect(JSON.stringify(impossible.body)).toContain("ProvenanceRefused");

      const untouched = yield* post(world, "inspectRun", { runId });

      expect(yield* statusOf(untouched.body)).toBe("waiting-for-joel");

      const provenance = { kind: "message", id: "answer-message-1" };

      const accepted = yield* post(world, "answerRun", {
        provenance: { ...provenance, text: "do not retain chat text" },
        reply: "go",
        runId,
      });

      expect(accepted.status).toBe(200);
      expect(yield* statusOf(accepted.body)).toBe("done");

      const audit = yield* post(world, "readRun", { runId });
      expect(audit.status).toBe(200);
      const auditText = JSON.stringify(audit.body);

      expect(auditText).toContain(
        `{"entry":{"provenance":{"id":"answer-message-1","kind":"message"}},"key":"answer-provenance:gate#1"}`
      );
      expect(auditText).toContain("answer:gate#1");
      expect(JSON.stringify(audit.body)).not.toContain(
        "do not retain chat text"
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  120_000
);

it.live(
  "a desk-shaped caller (peons/desk) answers its own ask with from set to the name derived from its DID, end to end",
  () =>
    Effect.gen(function* peonsDesk() {
      const world = yield* prepare(30_000, [], undefined, {
        driverName: "peons.desk.pi",
        mayMail: ["peons/desk"],
      });

      yield* start(world);

      const submitted = yield* post(world, "submitPlan", {
        plan: askPlanTo("peons/desk"),
        runId: "peons-run",
      });

      expect(submitted.status).toBe(200);

      const own = yield* post(world, "deliverReply", {
        body: "answer",
        from: "peons/desk",
        replyTo: "peons-run/alpha#1",
      });

      expect(own.status).toBe(200);
      expect(yield* statusOf(own.body)).toBe("done");
    }).pipe(Effect.scoped, Effect.provide(services)),
  120_000
);

const compileFixture = Effect.gen(function* compile() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const outfile = path.join(
    yield* fs.makeTempDirectoryScoped(),
    "postbox-deliver-worker.js"
  );

  yield* Effect.tryPromise(
    async () =>
      await build({
        bundle: true,
        conditions: ["workerd", "worker", "browser", "import"],
        entryPoints: [
          path.resolve(
            import.meta.dirname,
            "fixtures/postbox-deliver-worker.ts"
          ),
        ],
        external: ["cloudflare:*"],
        format: "esm",
        mainFields: ["module", "main"],
        outfile,
        platform: "neutral",
      })
  );

  return outfile;
});

it.live(
  "a judge reply mailed to the Postbox, through its real receive path (sender name from the DID, thread lookup, delivery), still settles the parked judge",
  () =>
    Effect.gen(function* viaPostbox() {
      const bundle = yield* compileFixture;
      const world = yield* prepare(30_000, [], undefined, { bundle });

      yield* start(world);

      const parked = yield* post(world, "submitPlan", {
        plan: judgePlan,
        runId: "judged",
      });

      expect(yield* statusOf(parked.body)).toBe("waiting-for-reply");

      const delivered = yield* post(world, "postboxReceive", {
        askId: "judged/gate#1",
        body: '{"choice":"go"}',
        messageId: "msg-1",
        runId: "judged",
        senderDid: "did:web:shadow.judge.pi.ratking-fleet.invalid",
      });

      expect(delivered.body).toStrictEqual({ delivered: 1, parked: 0 });

      const settled = yield* Effect.gen(function* poll() {
        for (let turn = 0; turn < 40; turn += 1) {
          const report = yield* post(world, "inspectRun", { runId: "judged" });
          const status = yield* statusOf(report.body);

          if (status === "done") {
            return status;
          }

          yield* Effect.sleep("250 millis");
        }

        return "never";
      });

      expect(settled).toBe("done");
    }).pipe(Effect.scoped, Effect.provide(services)),
  120_000
);

const lineOf = (line: Schema.Json) => JSON.stringify(line);

it("a body that cannot be decoded as a reply line is refused, whatever the sender claims", () => {
  for (const body of [
    "not json",
    lineOf(null),
    lineOf({ body: "b", from: null, replyTo: "r/a#1" }),
    lineOf({ body: "b", from: 7, replyTo: "r/a#1" }),
    lineOf({ body: "b", from: { name: "desk/alpha" }, replyTo: "r/a#1" }),
    lineOf({ body: "b", from: "desk/alpha", replyTo: 3 }),
  ]) {
    const refusal = replySenderRefusal(DESK_ALPHA, body);

    expect(refusal._tag, body).toBe("Some");
  }

  expect(
    replySenderRefusal(
      DESK_ALPHA,
      lineOf({ body: "b", from: "desk/alpha", replyTo: "r/a#1" })
    )._tag
  ).toBe("None");
});

it("a caller with no fleet name is refused with the reason, even when it names itself", () => {
  const refusal = replySenderRefusal(
    "did:plc:abcdefghijklmnopqrstuvwx",
    lineOf({
      body: "b",
      from: "did:plc:abcdefghijklmnopqrstuvwx",
      replyTo: "r/a#1",
    })
  );

  expect(Option.isSome(refusal)).toBe(true);
  expect(
    Option.match(refusal, {
      onNone: () => "",
      onSome: ({ reason }) => reason,
    })
  ).toContain("has no Rat King name");
});

it("an alias answers as its own identity: the caller's alias matches, another identity's alias is refused", () => {
  const switchboard = "did:web:switchboard.ratking-fleet.invalid";

  const own = replySenderRefusal(
    switchboard,
    lineOf({ body: "b", from: "ernestine", replyTo: "r/a#1" })
  );

  const foreign = replySenderRefusal(
    switchboard,
    lineOf({ body: "b", from: "ship", replyTo: "r/a#1" })
  );

  const foreignToDesk = replySenderRefusal(
    DESK_ALPHA,
    lineOf({ body: "b", from: "ernestine", replyTo: "r/a#1" })
  );

  expect(own._tag).toBe("None");
  expect(foreign._tag).toBe("Some");
  expect(foreignToDesk._tag).toBe("Some");
});

it.prop(
  "the audit line carries issuer, sender, run, comparison and result, and never the reply body",
  {
    body: Schema.String.check(Schema.isMinLength(12)),
    from: Schema.String.check(Schema.isMinLength(1)),
    result: Schema.Literals(["accepted", "already-journaled", "refused"]),
  },
  ({ body, from, result }) => {
    const line = replyAuditLine({
      at: "2026-11-29T00:00:00.000Z",
      comparison: "mismatch",
      from,
      issuer: DESK_ALPHA,
      result,
      runId: "run-1",
    });

    expect(line).toContain(JSON.stringify(result));
    expect(line).toContain(JSON.stringify(from));
    expect(line).toContain('"runId":"run-1"');
    expect(line).toContain(DESK_ALPHA);
    expect(line).not.toContain(JSON.stringify(body).slice(1, -1));
  }
);

const logged = (issuer: string, body: string, status = 200) =>
  Effect.gen(function* capture() {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    const text = yield* Effect.promise(
      // @effect-diagnostics-next-line asyncFunction:off -- auditPublicReply is the Promise API the Worker handler calls.
      async () => {
        await auditPublicReply(
          "deliverReply",
          issuer,
          body,
          new Response("{}", { status })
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

const replyBody = (from: string | undefined) =>
  JSON.stringify({
    body: "SECRET-REPLY-BODY",
    from,
    replyTo: "run-1/alpha#1",
  });

it.live(
  "a logged public reply names route, issuer, sender, comparison, time, run and result, and never the body",
  () =>
    Effect.gen(function* record() {
      const text = yield* logged(DESK_ALPHA, replyBody("desk/alpha"));

      expect(text).toContain('"route":"public"');
      expect(text).toContain(`"issuer":"${DESK_ALPHA}"`);
      expect(text).toContain('"from":"desk/alpha"');
      expect(text).toContain('"comparison":"match"');
      expect(text).toMatch(/"at":"\d{4}-\d\d-\d\dT[\d:.]+Z"/u);
      expect(text).toContain('"runId":"run-1"');
      expect(text).toContain('"result":"accepted"');
      expect(text).not.toContain("SECRET-REPLY-BODY");
    })
);

it.live(
  "the logged comparison is the bind's own: mismatch, no-from, an alias match, no fleet name, and an undecodable body",
  () =>
    Effect.gen(function* comparisons() {
      const mismatch = yield* logged(DESK_ALPHA, replyBody("shadow/judge"));
      const none = yield* logged(DESK_ALPHA, replyBody(undefined));

      const alias = yield* logged(
        "did:web:switchboard.ratking-fleet.invalid",
        replyBody("ernestine")
      );

      const nameless = yield* logged(
        "did:plc:abcdefgh",
        replyBody("desk/alpha")
      );

      const broken = yield* logged(DESK_ALPHA, "not json SECRET-REPLY-BODY");

      expect(mismatch).toContain('"comparison":"mismatch"');
      expect(none).toContain('"comparison":"no-from"');
      expect(alias).toContain('"comparison":"match"');
      expect(nameless).toContain('"comparison":"no-fleet-name"');
      expect(broken).toContain('"comparison":"undecodable"');
      expect(broken).not.toContain("SECRET-REPLY-BODY");
    })
);

it("a did that merely resembles the fleet's cannot claim shadow/judge or a reserved name", () => {
  const crafted = [
    "did:web:shadow.judge.pi.ratking-fleet.invalid.evil.example",
    "did:web:evil.example",
    "did:web:evil.shadow.judge.pi.ratking-fleet.invalid",
    "did:web:shadow.judge.ratking-fleet.invalid",
    "did:web:shadow.judge.pi.ratking-fleet.invalid:extra",
    "did:web:switchboard.pi.ratking-fleet.invalid",
    "did:web:operator.pi.ratking-fleet.invalid",
    "did:web:SHADOW.judge.pi.ratking-fleet.invalid",
  ];

  for (const did of crafted) {
    for (const from of ["shadow/judge", "switchboard", "ernestine", "ship"]) {
      expect(
        Option.isSome(
          replySenderRefusal(did, lineOf({ body: "b", from, replyTo: "r/a#1" }))
        ),
        `${did} as ${from}`
      ).toBe(true);
    }
  }

  expect(
    Option.isNone(
      replySenderRefusal(
        "did:web:shadow.judge.pi.ratking-fleet.invalid",
        lineOf({ body: "b", from: "shadow/judge", replyTo: "r/a#1" })
      )
    )
  ).toBe(true);
});

it.live(
  "the audit reads the same line as the bind, and a refused NO_RUN_ID reply is audited",
  () =>
    Effect.gen(function* aligned() {
      const badReplyTo = yield* logged(
        DESK_ALPHA,
        JSON.stringify({ body: "b", from: "desk/alpha", replyTo: 3 })
      );

      const noRun = yield* logged(
        DESK_ALPHA,
        JSON.stringify({ body: "b", from: "desk/alpha", replyTo: "" }),
        400
      );

      expect(badReplyTo).toContain('"comparison":"undecodable"');
      expect(noRun).toContain('"result":"refused"');
      expect(noRun).toContain('"comparison":"match"');
    })
);

it("a legacy-DID spelling of the caller is accepted for its own name and refused for another", () => {
  const legacy = "did:web:desk-beta.ratking-fleet.invalid";
  const template = "did:web:desk.beta.pi.ratking-fleet.invalid";

  for (const from of ["desk-beta", legacy, "DESK-BETA", "desk-beta/"]) {
    expect(
      replySenderRefusal(legacy, lineOf({ body: "b", from, replyTo: "r/a#1" }))
        ._tag,
      from
    ).toBe("None");
  }

  for (const from of [
    "desk-alpha",
    "desk/beta",
    template,
    "did:web:desk-alpha.ratking-fleet.invalid",
    "did:web:desk.beta.ratking-fleet.invalid",
  ]) {
    expect(
      replySenderRefusal(legacy, lineOf({ body: "b", from, replyTo: "r/a#1" }))
        ._tag,
      from
    ).toBe("Some");
  }

  for (const from of ["desk/beta", template, legacy]) {
    expect(
      replySenderRefusal(
        template,
        lineOf({ body: "b", from, replyTo: "r/a#1" })
      )._tag,
      from
    ).toBe(from === legacy ? "Some" : "None");
  }
});
