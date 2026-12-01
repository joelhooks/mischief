// @effect-diagnostics-next-line nodeBuiltinImport:off -- A loopback Rat King fixture must hold a raw response open to exercise cancellation.
import { createServer } from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The loopback fixture writes a Node HTTP response.
import type { ServerResponse } from "node:http";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { UnknownRun } from "@mischief/core";
import {
  authenticateClaims,
  ReplayAuthority,
  staticResolver,
} from "@rat-king/mailbox-client/auth";
import {
  Clock,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Schedule,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { build } from "esbuild";

import { DEFAULT_FLEET_GRANTS, FleetDefaults } from "../src/fleet-defaults.js";
import { GET_PEER, RESOLVE_NAME } from "../src/fleet-peer.js";
import { OBJECT_HEADER } from "../src/postbox-mail.js";
import cutover from "./fixtures/rat-king-cutover.json" with { type: "json" };
import {
  bearer,
  freshCaller,
  getJson,
  post,
  postStored,
  prepare,
  start,
} from "./workerd.js";
import type { Caller, Workerd } from "./workerd.js";

const services = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

type ReplyFault = null | {
  readonly status: number;
  readonly body: Schema.Json;
};

const respondFault = (
  response: ServerResponse,
  fault: ReplyFault | undefined
) => {
  if (fault === undefined) {
    return false;
  }

  if (fault !== null) {
    response.writeHead(fault.status).end(JSON.stringify(fault.body));
  }

  return true;
};

const probePattern =
  /^did:web:probe-[a-f0-9-]{36}\.pi\.ratking-fleet\.invalid$/u;

const fixtureProbe = () => {
  const calls: string[] = [];
  let fault: ReplyFault = { status: 404, body: cutover.unregistered };

  return {
    calls,
    reply: (did: string, response: ServerResponse) => {
      if (!probePattern.test(did)) {
        return false;
      }

      calls.push(did);

      return respondFault(response, fault);
    },
    set: (value: ReplyFault) => {
      fault = value;
    },
  };
};

const fixtureRoute = (name: string) => {
  if (name === cutover.templateRoute.name) {
    return cutover.templateRoute;
  }

  if (name === "example/redirected") {
    return {
      chain: [name, "example/other"],
      did: "did:web:example.other.pi.ratking-fleet.invalid",
      name: "example/other",
    };
  }

  const host = name.replace("/", ".");

  return {
    chain: [name],
    did: `did:web:${host}${name.includes("/") ? ".pi" : ""}.ratking-fleet.invalid`,
    name,
  };
};

const mailboxFixture = (documents: readonly Caller[]) =>
  Effect.gen(function* fixture() {
    const own = yield* freshCaller("test-service");

    const jwk = yield* Effect.promise(
      // @effect-diagnostics-next-line asyncFunction:off -- WebCrypto exports via Promise.
      async () => await crypto.subtle.exportKey("jwk", own.key)
    );

    const identity = JSON.stringify({
      did: own.did,
      signing: jwk,
      agreement: jwk,
    });

    const queries: string[] = [];
    const probe = fixtureProbe();
    const mailboxWakes: string[] = [];
    const hangingPeers = new Set<string>();
    const sent: string[] = [];
    const retiredNames = new Set(["example/retired"]);

    const peerFailures = new Map<string, ReplyFault>();
    const nameFailures = new Map<string, ReplyFault>();

    const peers = new Map(
      documents.map((caller) => [caller.did, caller.document])
    );

    const authorizations: {
      readonly authorization: string | null;
      readonly nsid: string;
    }[] = [];

    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      response.setHeader("content-type", "application/json");
      const nsid = url.pathname.slice("/xrpc/".length);
      const name = url.searchParams.get("name") ?? "";
      const did = url.searchParams.get("did") ?? "";

      if (nsid === GET_PEER || nsid === RESOLVE_NAME) {
        authorizations.push({
          authorization: request.headers.authorization ?? null,
          nsid,
        });
      }

      if (nsid === RESOLVE_NAME) {
        queries.push(name);

        if (respondFault(response, nameFailures.get(name))) {
          return;
        }

        if (retiredNames.has(name)) {
          response.writeHead(410).end(JSON.stringify(cutover.retired));

          return;
        }

        response.end(JSON.stringify(fixtureRoute(name)));

        return;
      }

      if (nsid.endsWith(".send")) {
        request.setEncoding("utf-8");
        let body = "";
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          sent.push(body);
          response.writeHead(409).end(
            JSON.stringify({
              error: "Conflict",
              message: "Already accepted in the fixture",
            })
          );
        });

        return;
      }

      if (nsid !== GET_PEER) {
        response.writeHead(404).end("{}");

        return;
      }

      if (probe.reply(did, response)) {
        return;
      }

      queries.push(did);

      const document = peers.get(did);

      if (respondFault(response, peerFailures.get(did))) {
        return;
      }

      if (hangingPeers.has(did)) {
        return;
      }

      if (
        did === "did:web:example.lookup-error.pi.ratking-fleet.invalid" &&
        queries.filter((entry) => entry === did).length === 1
      ) {
        response.writeHead(502).end("{}");

        return;
      }

      if (document === undefined) {
        response.writeHead(404).end(JSON.stringify(cutover.unregistered));

        return;
      }

      mailboxWakes.push(document.id);

      if (did === "did:web:example.mismatch.pi.ratking-fleet.invalid") {
        response.end(
          JSON.stringify({ document: { ...document, id: own.did } })
        );

        return;
      }

      if (did === "did:web:example.private.pi.ratking-fleet.invalid") {
        response.end(
          JSON.stringify({
            document: {
              ...document,
              verificationMethod: document.verificationMethod.map((method) => ({
                ...method,
                publicKeyJwk: { ...method.publicKeyJwk, d: "synthetic" },
              })),
            },
          })
        );

        return;
      }

      response.end(
        JSON.stringify({
          document: {
            ...document,
            keyAgreement: [`${document.id}#encryption`],
            verificationMethod: [
              ...document.verificationMethod,
              ...document.verificationMethod.map((method) => ({
                ...method,
                id: `${document.id}#encryption`,
              })),
            ],
          },
        })
      );
    });

    const port = yield* Effect.acquireRelease(
      Effect.callback<number>((resume) => {
        server.listen(0, "127.0.0.1", () => {
          const address = Schema.decodeUnknownSync(
            Schema.Struct({ port: Schema.Int })
          )(server.address());

          resume(Effect.succeed(address.port));
        });
      }),
      () =>
        Effect.sync(() => {
          server.closeAllConnections();
          server.close();
        })
    );

    const verifyTokens = Effect.gen(function* signedLookups() {
      const now = yield* Clock.currentTimeMillis;

      const signed = yield* Effect.all(
        authorizations.map(({ authorization, nsid }) =>
          authenticateClaims({
            audience: "did:web:mail.example.invalid#mailbox",
            authorization,
            now,
            nsid,
          })
        )
      );

      expect(signed.map(({ iss }) => iss)).toEqual(
        authorizations.map(() => own.did)
      );
      expect(new Set(signed.map(({ jti }) => jti)).size).toBe(
        authorizations.length
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          staticResolver([own.document]),
          Layer.succeed(ReplayAuthority, { consume: () => Effect.void })
        )
      )
    );

    return {
      identity,
      port,
      queries,
      probe,
      verifyTokens,
      mailboxWakes,
      hangingPeers,
      retiredNames,
      peers,
      peerFailures,
      nameFailures,
      sent,
    };
  });

const spec = (world: Workerd, caller: Caller) =>
  bearer(caller, "openApi").pipe(
    Effect.flatMap((authorization) =>
      getJson(world, "/openapi.json", authorization)
    )
  );

const shippedGrants = Schema.decodeSync(FleetDefaults)(DEFAULT_FLEET_GRANTS);

const explicitControlGrants = JSON.stringify({
  everyone: [
    ...shippedGrants.everyone,
    "answerRun",
    "abortRun",
    "resumeRun",
    "reviseRun",
  ],
  desks: [
    ...shippedGrants.desks,
    "listWatches",
    "inspectWatch",
    "cancelWatch",
    "completeWatch",
  ],
});

const questionPlan = {
  defaults: { agent: {} },
  envelope: {
    maxAgents: 1,
    maxDepth: 3,
    maxSteps: 10,
    maxThinking: "low",
    models: ["sol"],
    names: [],
    thresholds: { judge: 0.8 },
  },
  goal: "Wait for an owner answer",
  id: "owner-question",
  machine: {
    id: "owner-question",
    initial: "question",
    states: {
      done: { type: "final" },
      question: {
        meta: { step: { kind: "ask-joel", question: "Finish the plan?" } },
        on: { no: { target: "done" }, yes: { target: "done" } },
      },
    },
  },
};

const judgePlan = {
  ...questionPlan,
  machine: {
    ...questionPlan.machine,
    states: {
      ...questionPlan.machine.states,
      question: {
        meta: { step: { kind: "judge", question: "Finish the plan?" } },
        on: { no: { target: "done" }, yes: { target: "done" } },
      },
    },
  },
};

const watch = {
  condition: {
    type: "peon",
    peonId: "test-peon",
    expect: { pendingClear: true },
  },
  intervalSeconds: 60,
  kind: "once",
  label: "Test watch",
  message: { body: "Ready", summary: "Ready" },
  requestId: "fleet-watch-test",
  timeoutSeconds: 90,
} as const;

it.live(
  "admission uses listed callers first, authenticates with the peer key, and grants only the name class and self mail",
  () =>
    Effect.gen(function* admits() {
      const desk = yield* freshCaller("example.ops-desk2.pi");
      const listed = yield* freshCaller("listed.desk.pi");
      const worker = yield* freshCaller("example.worker.pi");
      const bare = yield* freshCaller("reserved-test");
      const bareDeskSuffix = yield* freshCaller("worker-desk");
      const underscore = yield* freshCaller("example.ops_team-desk.pi");
      const switchboard = yield* freshCaller("switchboard");
      const phone = yield* freshCaller("joel-iphone");

      const reserved = yield* Effect.forEach(
        ["operator", "ship", "mischief.worker.pi", "fixture-system"],
        (name) => freshCaller(name)
      );

      const alarmTarget = yield* freshCaller("sample.desk.pi");
      const otherDesk = yield* freshCaller("another.desk.pi");

      const mail = yield* mailboxFixture([
        desk,
        worker,
        bare,
        bareDeskSuffix,
        underscore,
        switchboard,
        phone,
        ...reserved,
        alarmTarget,
        otherDesk,
      ]);

      const bundle = yield* mailPolicyBundle;

      const world = yield* prepare(30_000, [listed], undefined, {
        bundle,
        fleetAdmission: "on",
        fleetDefaults: explicitControlGrants,
        holdAlarmTo: "sample/desk",
        admissionReservedNames: "fixture-system",
        mailReach: JSON.stringify({ [desk.did]: ["example/worker"] }),
        watchMail: mail,
        watchOwners: [],
      });

      yield* start(world);

      expect((yield* spec(world, listed)).status).toBe(200);
      const own = { ...watch, notify: { cc: [], to: ["example/ops-desk2"] } };
      expect(
        (yield* postStored(world, "armWatch", own, listed)).body
      ).toMatchObject({ code: "NotGranted" });
      expect(mail.queries).toEqual([]);

      expect((yield* spec(world, switchboard)).status).toBe(401);
      expect((yield* spec(world, phone)).status).toBe(401);

      for (const caller of reserved) {
        expect((yield* spec(world, caller)).status).toBe(401);
      }

      expect((yield* spec(world, alarmTarget)).status).toBe(401);
      expect(mail.queries).toEqual([]);

      const badAudience = yield* bearer(desk, "openApi", {
        aud: "did:web:wrong.example.invalid#mischief",
      });

      expect((yield* getJson(world, "/openapi.json", badAudience)).status).toBe(
        401
      );
      expect(mail.queries).toEqual([]);
      const forged = { ...desk, key: worker.key };
      expect((yield* spec(world, forged)).status).toBe(401);
      expect(yield* spec(world, forged)).toMatchObject({
        status: 503,
        body: { code: "FleetKeyRefreshCoolingDown" },
      });
      expect(mail.queries).toEqual(["example/ops-desk2", desk.did]);

      const accepted = yield* Effect.all(
        Array.from({ length: 6 }, () => spec(world, desk)),
        { concurrency: "unbounded" }
      );

      expect(accepted.map(({ status }) => status)).toEqual([
        200, 200, 200, 200, 200, 200,
      ]);
      expect(
        (yield* postStored(
          world,
          "inspectDeskWake",
          { name: "another/desk" },
          desk
        )).status
      ).toBe(403);
      expect(
        (yield* postStored(
          world,
          "inspectDeskWake",
          { name: "example/ops-desk2" },
          desk
        )).body
      ).toMatchObject({ state: "asleep" });
      expect(
        (yield* postStored(world, "thinkStatus", {}, desk)).body
      ).toMatchObject({ host: { model: "redacted", wired: false } });
      expect(
        (yield* postStored(world, "thinkStatus", {}, listed)).body
      ).toMatchObject({ host: { model: "faux", wired: true } });
      expect((yield* spec(world, bare)).status).toBe(401);
      const armed = yield* postStored(world, "armWatch", own, desk);
      expect(armed.status).toBe(200);

      const { watchId } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ watchId: Schema.String })
      )(armed.body);

      expect(
        (yield* postStored(world, "listWatches", {}, desk)).body
      ).toMatchObject({ watches: [{ watchId }] });
      expect(
        (yield* postStored(world, "inspectWatch", { watchId }, desk)).status
      ).toBe(200);

      const other = yield* postStored(
        world,
        "armWatch",
        { ...watch, notify: { to: ["another/desk"], cc: [] } },
        otherDesk
      );

      const otherId = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ watchId: Schema.String })
      )(other.body);

      expect(
        (yield* postStored(
          world,
          "listWatches",
          { owner: otherDesk.did },
          desk
        )).body
      ).toMatchObject({ watches: [{ watchId }] });
      expect(
        (yield* postStored(world, "inspectWatch", otherId, desk)).body
      ).toMatchObject({ code: "NotOwner" });
      expect(
        (yield* postStored(
          world,
          "cancelWatch",
          { watchId, requestId: "cancel-fleet" },
          desk
        )).status
      ).toBe(200);

      const second = yield* postStored(
        world,
        "armWatch",
        { ...own, requestId: "fleet-watch-complete" },
        desk
      );

      const complete = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ watchId: Schema.String })
      )(second.body);

      expect(
        (yield* postStored(
          world,
          "completeWatch",
          { ...complete, requestId: "complete-fleet" },
          desk
        )).status
      ).toBe(200);
      expect(
        (yield* postStored(
          world,
          "armWatch",
          { ...watch, notify: { cc: [], to: ["example/worker"] } },
          desk
        )).body
      ).toMatchObject({ code: "NotGranted" });

      expect((yield* spec(world, bareDeskSuffix)).status).toBe(401);

      for (const caller of [worker, underscore]) {
        const refused = yield* postStored(world, "listWatches", {}, caller);
        expect(refused.body).toMatchObject({ error: "NotGranted" });
      }

      const runId = "fleet-owner-run";
      expect(
        (yield* post(
          world,
          "submitPlan",
          { runId, plan: questionPlan },
          worker
        )).status
      ).toBe(200);

      const revision = { runId, plan: questionPlan, dryRun: true };
      expect(
        (yield* postStored(world, "reviseRun", revision, worker)).status
      ).toBe(200);
      expect(
        (yield* postStored(world, "reviseRun", revision, desk)).status
      ).toBe(422);

      const foreignRevision = {
        ...revision,
        plan: {
          ...questionPlan,
          envelope: { ...questionPlan.envelope, names: ["another/desk"] },
        },
      };

      const refusedRevision = yield* postStored(
        world,
        "reviseRun",
        foreignRevision,
        worker
      );

      expect(refusedRevision.status).toBe(403);
      expect(JSON.stringify(refusedRevision.body)).toContain("outside caller");
      expect(
        (yield* postStored(world, "extendRun", { runId, maxSteps: 99 }, worker))
          .status
      ).toBe(403);
      expect(
        (yield* postStored(world, "pauseRun", { runId }, worker)).status
      ).toBe(403);
      expect((yield* post(world, "resumeRun", { runId }, worker)).status).toBe(
        200
      );
      expect(
        (yield* postStored(world, "resumeRun", { runId }, desk)).status
      ).toBe(422);

      const foreignAnswer = yield* postStored(
        world,
        "answerRun",
        { runId, reply: "yes" },
        desk
      );

      const foreignAbort = yield* postStored(
        world,
        "abortRun",
        { runId },
        desk
      );

      expect(
        (yield* Schema.decodeUnknownEffect(UnknownRun)(foreignAnswer.body))
          .runId
      ).toBe(runId);
      expect(
        (yield* Schema.decodeUnknownEffect(UnknownRun)(foreignAbort.body)).runId
      ).toBe(runId);
      expect(
        (yield* post(world, "answerRun", { runId, reply: "yes" }, worker)).body
      ).toMatchObject({ status: "done" });
      const aborted = "fleet-owner-abort";
      expect(
        (yield* post(
          world,
          "submitPlan",
          { runId: aborted, plan: questionPlan },
          worker
        )).status
      ).toBe(200);
      expect(
        (yield* postStored(world, "abortRun", { runId: aborted }, worker))
          .status
      ).toBe(200);
      expect((yield* postStored(world, "spawnPeon", {}, worker)).status).toBe(
        403
      );
      expect((yield* postStored(world, "spawnPeon", {}, desk)).status).toBe(
        403
      );

      for (const capability of ["submitPlan", "createSchedule"]) {
        const response = yield* postStored(
          world,
          capability,
          { escalateTo: "example/worker", plan: questionPlan },
          desk
        );

        expect(response.status).toBe(403);
        expect(JSON.stringify(response.body)).toContain("outside caller");
      }

      const judgeRun = "fleet-shadow-judge";
      expect(
        (yield* post(
          world,
          "submitPlan",
          { plan: judgePlan, judge: "shadow", runId: judgeRun },
          worker
        )).body
      ).toMatchObject({
        status: "waiting-for-reply",
        awaiting: [{ to: "shadow/judge" }],
      });

      const verdict = {
        body: '{"choice":"yes"}',
        from: "shadow/judge",
        replyTo: `${judgeRun}/question#1`,
      };

      expect(
        (yield* postStored(world, "deliverReply", verdict, desk)).status
      ).toBe(403);
      expect(
        (yield* postStored(world, "deliverReply", verdict, worker)).status
      ).toBe(403);
      expect(
        (yield* postStored(world, "inspectRun", { runId: judgeRun }, worker))
          .body
      ).toMatchObject({ status: "waiting-for-reply" });

      const malformed = yield* postStored(
        world,
        "submitPlan",
        { runId: "null-recipient", plan: questionPlan, escalateTo: null },
        desk
      );

      expect(malformed.status).toBe(403);
      expect(JSON.stringify(malformed.body)).toContain(
        "recipients are malformed"
      );

      expect(mail.queries).toEqual([
        "example/ops-desk2",
        desk.did,
        "another/desk",
        otherDesk.did,
        "example/worker",
        worker.did,
        "example/ops_team-desk",
        underscore.did,
      ]);
      yield* mail.verifyTokens;
      expect(mail.sent).toEqual([]);
      const to = "example/ops-desk2";

      const askPlan = {
        ...questionPlan,
        envelope: { ...questionPlan.envelope, names: [to] },
        machine: {
          ...questionPlan.machine,
          states: {
            ...questionPlan.machine.states,
            question: {
              meta: {
                step: {
                  kind: "ask",
                  to,
                  message: "Is this ready?",
                  writes: "reply",
                },
              },
              on: { replied: { target: "done" } },
            },
          },
        },
      };

      const ask = yield* post(
        world,
        "submitPlan",
        { runId: "self-ask", plan: askPlan },
        desk
      );

      expect(
        ask.body,
        JSON.stringify([ask.body, mail.queries, mail.sent.length])
      ).toMatchObject({
        status: "waiting-for-reply",
        awaiting: [{ to }],
      });
      expect(mail.sent).toHaveLength(1);
      expect(mail.sent[0]).toContain(desk.did);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

const mailPolicyBundle = Effect.gen(function* buildMailFixture() {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const outfile = path.join(dir, "mail-worker.js");
  yield* Effect.promise(
    // @effect-diagnostics-next-line asyncFunction:off -- esbuild exposes a Promise API.
    async () =>
      await build({
        bundle: true,
        conditions: ["workerd", "worker", "browser", "import"],
        define: { __BUNDLE_COMMIT__: '"test"', __BUNDLE_VERSION__: '"test"' },
        entryPoints: [
          path.resolve(import.meta.dirname, "fixtures/fleet-mail-worker.ts"),
        ],
        external: ["cloudflare:*", "node:*"],
        format: "esm",
        logLevel: "warning",
        mainFields: ["module", "main"],
        outfile,
        platform: "neutral",
      })
  );

  return outfile;
});

it.live(
  "fleet-created runs and schedules keep self-only mail inside their objects without an admission header",
  () =>
    Effect.gen(function* selfOnlyObjects() {
      const desk = yield* freshCaller("example.desk.pi");
      const mail = yield* mailboxFixture([desk]);
      const bundle = yield* mailPolicyBundle;

      const world = yield* prepare(30_000, [], undefined, {
        bundle,
        fleetAdmission: "on",
        watchMail: mail,
        mailReach: JSON.stringify({
          [desk.did]: ["example/desk", "example/worker"],
        }),
      });

      yield* start(world);

      const objectRequest = (
        capability: string,
        id: string,
        payload: Schema.Json
      ) =>
        HttpClientRequest.post(
          `http://127.0.0.1:${world.port}/test/${capability}`
        ).pipe(
          HttpClientRequest.setHeader(OBJECT_HEADER, `${desk.did}/${id}`),
          HttpClientRequest.bodyJsonUnsafe(payload),
          HttpClient.execute,
          Effect.flatMap((response) =>
            response.text.pipe(
              Effect.map((body) => ({ body, status: response.status }))
            )
          )
        );

      for (const [capability, input] of [
        ["submitPlan", { plan: questionPlan, runId: "policy" }],
        [
          "createSchedule",
          {
            plan: questionPlan,
            scheduleId: "policy",
            every: "1 minute",
            maxWakes: 1,
          },
        ],
      ] as const) {
        expect((yield* postStored(world, capability, input, desk)).status).toBe(
          200
        );

        for (const recipient of ["example/worker", "shadow/judge"]) {
          const direct = yield* objectRequest(capability, "policy", {
            ...input,
            escalateTo: recipient,
          });

          expect(direct.status).toBe(403);
          expect(direct.body).toContain(
            "Fleet admission permits only the caller's own name"
          );
        }
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "custom fleet defaults replace built-ins; invalid defaults fail closed",
  () =>
    Effect.gen(function* customDefaults() {
      const desk = yield* freshCaller("custom.desk.pi");
      const mail = yield* mailboxFixture([desk]);
      const bundle = yield* mailPolicyBundle;

      const custom = yield* prepare(30_000, [], undefined, {
        bundle,
        fleetAdmission: "on",
        fleetDefaults: '{"everyone":["openApi"],"desks":[]}',
        watchMail: mail,
      });

      const logs: string[] = [];
      yield* start(custom, logs);
      expect((yield* spec(custom, desk)).status).toBe(200);
      expect((yield* postStored(custom, "thinkStatus", {}, desk)).status).toBe(
        403
      );

      const invalid = yield* prepare(30_000, [], undefined, {
        bundle,
        fleetAdmission: "on",
        fleetDefaults: '{"everyone":["deliverReply"],"desks":[]}',
        watchMail: mail,
      });

      yield* start(invalid);
      expect((yield* spec(invalid, desk)).status).toBe(503);
      expect((yield* spec(invalid, invalid.driver)).status).toBe(200);
      const captured = logs.join("");
      expect(captured).toMatch(
        /Fleet caller admitted[^\n]*name: 'custom\/desk'[^\n]*reason: 'verified and granted'/u
      );
      expect(captured).toMatch(
        /Fleet caller refused[^\n]*name: 'custom\/desk'[^\n]*reason: 'not granted'/u
      );
      expect(captured).not.toContain("publicKeyJwk");
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "production adapter admits a registered desk with its grants",
  () =>
    Effect.gen(function* registered() {
      const desk = yield* freshCaller("example.desk.pi");
      const mail = yield* mailboxFixture([desk]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
        watchOwners: [],
      });

      yield* start(world);

      expect((yield* spec(world, desk)).status).toBe(200);
      expect(
        (yield* postStored(
          world,
          "armWatch",
          { ...watch, notify: { to: ["example/desk"], cc: [] } },
          desk
        )).status
      ).toBe(200);
      expect(mail.queries).toEqual(["example/desk", desk.did]);
      expect(mail.mailboxWakes).toEqual([desk.did]);
      yield* mail.verifyTokens;
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "cold eligible callers share one signed projected-directory probe",
  () =>
    Effect.gen(function* sharedProbe() {
      const callers = yield* Effect.forEach(
        ["example.one.pi", "example.two.pi", "example.three.pi"],
        (name) => freshCaller(name)
      );

      const mail = yield* mailboxFixture(callers);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);

      const responses = yield* Effect.forEach(
        callers,
        (caller) => spec(world, caller),
        { concurrency: "unbounded" }
      );

      expect(responses.map(({ status }) => status)).toEqual([200, 200, 200]);

      for (const caller of callers) {
        expect((yield* spec(world, caller)).status).toBe(200);
      }

      expect(mail.probe.calls).toHaveLength(1);
      expect(mail.mailboxWakes.toSorted()).toEqual(
        callers.map(({ did }) => did).toSorted()
      );
      yield* mail.verifyTokens;
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

const unconfirmedProbes: readonly (readonly [string, ReplyFault, number])[] = [
  ["bootstrap 404", { status: 404, body: { error: "DocumentNotFound" } }, 60],
  [
    "bootstrap 200",
    {
      status: 200,
      body: {
        document: {
          id: "did:web:template.invalid",
          authentication: [],
          keyAgreement: [],
          verificationMethod: [],
        },
      },
    },
    60,
  ],
  [
    "issuer unavailable",
    { status: 503, body: { error: "MailboxUnavailable" } },
    10,
  ],
  ["unregistered signer", { status: 401, body: cutover.unregistered }, 60],
  ["timeout", null, 10],
];

for (const [label, fault, hold] of unconfirmedProbes) {
  it.live(
    `the ${label} probe blocks unlisted peer I/O and leaves listed callers working`,
    () =>
      Effect.gen(function* unconfirmedProbe() {
        const listed = yield* freshCaller("listed.desk.pi");
        const unlisted = yield* freshCaller("example.desk.pi");
        const mail = yield* mailboxFixture([unlisted]);
        mail.probe.set(fault);

        const world = yield* prepare(30_000, [listed], undefined, {
          fleetAdmission: "on",
          watchMail: mail,
        });

        yield* start(world);
        expect((yield* spec(world, listed)).status).toBe(200);
        expect(mail.probe.calls).toEqual([]);

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const refusal = yield* spec(world, unlisted);
          expect(refusal).toMatchObject({
            status: 503,
            body: { code: "FleetDirectoryUnconfirmed" },
          });
          const retryAfter = Number(refusal.retryAfter);
          expect(retryAfter).toBeGreaterThanOrEqual(1);
          expect(retryAfter).toBeLessThanOrEqual(hold);

          if (attempt === 0) {
            expect(retryAfter).toBe(hold);
          }
        }

        expect((yield* spec(world, listed)).status).toBe(200);
        expect(mail.probe.calls).toHaveLength(1);
        expect(mail.queries).toEqual([]);
        expect(mail.mailboxWakes).toEqual([]);
        yield* mail.verifyTokens;
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000
  );
}

it.live(
  "a listed caller bypasses the production provider even if its published document differs",
  () =>
    Effect.gen(function* listedPrecedence() {
      const listed = yield* freshCaller("listed.desk.pi");
      const differentKey = yield* freshCaller("listed.desk.pi");
      const mail = yield* mailboxFixture([differentKey]);

      const world = yield* prepare(30_000, [listed], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);
      expect((yield* spec(world, listed)).status).toBe(200);
      expect(mail.queries).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "the cutover template route yields typed NotRegistered without waking or caching the miss",
  () =>
    Effect.gen(function* registration() {
      const first = yield* freshCaller("example.unregistered.pi");
      const next = yield* freshCaller("example.registered.pi");
      const mail = yield* mailboxFixture([next]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);
      const refusal = yield* spec(world, first);
      expect(refusal.status).toBe(401);
      expect(refusal.body).toMatchObject({ code: "NotRegistered" });
      expect(mail.mailboxWakes).toEqual([]);

      expect(mail.queries).toEqual([cutover.templateRoute.name, first.did]);
      mail.peers.set(first.did, first.document);
      expect((yield* spec(world, first)).status).toBe(200);
      expect((yield* spec(world, next)).status).toBe(200);
      expect(mail.mailboxWakes).toEqual([first.did, next.did]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

for (const [status, error] of [
  [404, "DocumentNotFound"],
  [503, "NotRegistered"],
  [401, "NotRegistered"],
] as const) {
  it.live(
    `a Rat King ${status} ${error} is transient and does not poison the next attempt`,
    () =>
      Effect.gen(function* transient() {
        const desk = yield* freshCaller("example.desk.pi");
        const mail = yield* mailboxFixture([desk]);
        mail.peerFailures.set(desk.did, { status, body: { error } });

        const world = yield* prepare(30_000, [], undefined, {
          fleetAdmission: "on",
          watchMail: mail,
        });

        yield* start(world);
        expect((yield* spec(world, desk)).status).toBe(503);
        expect(mail.mailboxWakes).toEqual([]);

        mail.peerFailures.delete(desk.did);
        expect((yield* spec(world, desk)).status).toBe(200);
        expect(mail.mailboxWakes).toEqual([desk.did]);
        expect(mail.queries).toEqual([
          "example/desk",
          desk.did,
          "example/desk",
          desk.did,
        ]);
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000
  );
}

for (const [label, fault] of [
  ["404", { status: 404, body: { error: "NotRegistered" } }],
  ["5xx", { status: 503, body: { error: "MailboxUnavailable" } }],
  ["timeout", null],
  ["200 missing chain", { status: 200, body: { name: "example/desk" } }],
] as const) {
  it.live(
    `the resolveRecipient ${label} does not reach getPeerDocument or poison a retry`,
    () =>
      Effect.gen(function* nameFault() {
        const desk = yield* freshCaller("example.desk.pi");
        const mail = yield* mailboxFixture([desk]);
        mail.nameFailures.set("example/desk", fault);

        const world = yield* prepare(30_000, [], undefined, {
          fleetAdmission: "on",
          watchMail: mail,
        });

        yield* start(world);
        expect((yield* spec(world, desk)).status).toBe(503);
        expect(mail.queries).toEqual(["example/desk"]);
        expect(mail.mailboxWakes).toEqual([]);

        mail.nameFailures.delete("example/desk");
        expect((yield* spec(world, desk)).status).toBe(200);
        expect(mail.queries).toEqual([
          "example/desk",
          "example/desk",
          desk.did,
        ]);
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000
  );
}

it.live(
  "a malformed peer 200 is transient and the same caller can retry",
  () =>
    Effect.gen(function* malformedDocument() {
      const desk = yield* freshCaller("example.desk.pi");
      const mail = yield* mailboxFixture([desk]);
      mail.peerFailures.set(desk.did, {
        status: 200,
        body: { document: { id: desk.did } },
      });

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);
      expect((yield* spec(world, desk)).status).toBe(503);

      mail.peerFailures.delete(desk.did);
      expect((yield* spec(world, desk)).status).toBe(200);
      expect(mail.queries).toEqual([
        "example/desk",
        desk.did,
        "example/desk",
        desk.did,
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "forged waves reuse fetched keys and leave capacity for an unrelated cold admission",
  () =>
    Effect.gen(function* forgedWaves() {
      const victims = yield* Effect.all([
        freshCaller("example.victim-one.pi"),
        freshCaller("example.victim-two.pi"),
      ]);

      const legitimate = yield* freshCaller("example.new-desk.pi");
      const mail = yield* mailboxFixture([...victims, legitimate]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);

      const forged = victims.map((victim) => ({
        ...victim,
        key: legitimate.key,
      }));

      const flood = (caller: Caller) =>
        Effect.gen(function* wave() {
          for (let index = 0; index < 12; index += 1) {
            expect(yield* spec(world, caller)).toMatchObject({
              status: 503,
              body: { code: "FleetKeyRefreshCoolingDown" },
            });
          }
        });

      for (const caller of forged) {
        expect((yield* spec(world, caller)).status).toBe(401);
      }

      yield* Effect.all(
        [
          Effect.forEach(forged, flood, { concurrency: "unbounded" }),
          spec(world, legitimate).pipe(
            Effect.tap(({ status }) =>
              Effect.sync(() => {
                expect(status).toBe(200);
              })
            )
          ),
        ],
        { concurrency: "unbounded" }
      );

      expect(mail.mailboxWakes.toSorted()).toEqual(
        [...victims.map(({ did }) => did), legitimate.did].toSorted()
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "default fleet inspection cannot settle its own ask-joel gate or control its run",
  () =>
    Effect.gen(function* defaultGrants() {
      const caller = yield* freshCaller("example.worker.pi");
      const mail = yield* mailboxFixture([caller]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);
      const runId = "fleet-ask-joel";
      expect(
        (yield* post(
          world,
          "submitPlan",
          { runId, plan: questionPlan },
          caller
        )).body
      ).toMatchObject({ status: "waiting-for-joel" });

      for (const [capability, body] of [
        ["answerRun", { runId, reply: "yes" }],
        ["abortRun", { runId }],
        ["resumeRun", { runId }],
        ["reviseRun", { runId, plan: questionPlan, dryRun: true }],
      ] as const) {
        expect(
          (yield* postStored(world, capability, body, caller)).status
        ).toBe(403);
      }

      expect(
        (yield* postStored(world, "inspectRun", { runId }, caller)).body
      ).toMatchObject({ status: "waiting-for-joel" });
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "the default fleet desk grant arms watches without granting their management",
  () =>
    Effect.gen(function* armOnly() {
      const desk = yield* freshCaller("example.desk.pi");
      const mail = yield* mailboxFixture([desk]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
        watchOwners: [],
      });

      yield* start(world);

      const armed = yield* postStored(
        world,
        "armWatch",
        { ...watch, notify: { to: ["example/desk"], cc: [] } },
        desk
      );

      expect(armed.status).toBe(200);

      const { watchId } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ watchId: Schema.String })
      )(armed.body);

      expect((yield* postStored(world, "listWatches", {}, desk)).status).toBe(
        403
      );

      for (const capability of [
        "inspectWatch",
        "cancelWatch",
        "completeWatch",
      ]) {
        expect(
          (yield* postStored(
            world,
            capability,
            { watchId, requestId: "proof" },
            desk
          )).status
        ).toBe(403);
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "a refused fleet reply uses the public reply audit with a reason and no reply text",
  () =>
    Effect.gen(function* replyAudit() {
      const caller = yield* freshCaller("example.worker.pi");
      const mail = yield* mailboxFixture([caller]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      const logs: string[] = [];
      yield* start(world, logs);

      const refused = yield* postStored(
        world,
        "deliverReply",
        {
          body: "audit fixture private content",
          from: "shadow/judge",
          replyTo: "audit-run/judge#1",
        },
        caller
      );

      expect(refused.status).toBe(403);

      const audit = logs
        .join("")
        .split("\n")
        .find((line) => line.includes("deliverReply {"));

      expect(audit).toContain('"route":"public"');
      expect(audit).toContain(
        '"reason":"Fleet callers cannot use deliverReply.'
      );
      expect(audit).toContain('"result":"refused"');
      expect(audit).toContain('"runId":"audit-run"');
      expect(audit).toContain('"comparison":"mismatch"');
      expect(logs.join("")).not.toContain("audit fixture private content");
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "listed callers retain run, watch, schedule, telemetry and desk wake operations with the bound flag off",
  () =>
    Effect.gen(function* offParity() {
      const listed = yield* freshCaller("listed.desk.pi");
      const unlisted = yield* freshCaller("example.desk.pi");
      const mail = yield* mailboxFixture([unlisted]);

      const world = yield* prepare(30_000, [listed], undefined, {
        deskWakeSender: listed.did,
        fleetAdmission: "off",
        watchMail: mail,
        watchOwners: [listed.did],
      });

      yield* start(world);
      expect((yield* spec(world, listed)).status).toBe(200);
      expect((yield* spec(world, unlisted)).status).toBe(401);
      const runId = "listed-off-parity";
      expect(
        (yield* post(
          world,
          "submitPlan",
          { runId, plan: questionPlan },
          listed
        )).status
      ).toBe(200);
      expect(
        (yield* postStored(world, "inspectRun", { runId }, listed)).body
      ).toMatchObject({ status: "waiting-for-joel" });
      expect(
        (yield* post(world, "answerRun", { runId, reply: "yes" }, listed)).body
      ).toMatchObject({ status: "done" });

      const armed = yield* postStored(
        world,
        "armWatch",
        { ...watch, notify: { to: ["listed/desk"], cc: [] } },
        listed
      );

      expect(armed.status).toBe(200);

      const { watchId } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ watchId: Schema.String })
      )(armed.body);

      expect(
        (yield* postStored(world, "listWatches", {}, listed)).body
      ).toMatchObject({ watches: [{ watchId }] });
      expect(
        (yield* postStored(world, "inspectWatch", { watchId }, listed)).status
      ).toBe(200);
      expect(
        (yield* postStored(
          world,
          "cancelWatch",
          { watchId, requestId: "off-parity" },
          listed
        )).status
      ).toBe(200);
      expect(
        (yield* postStored(world, "thinkStatus", {}, listed)).body
      ).toMatchObject({ host: { model: "faux", wired: true } });
      expect(
        yield* postStored(
          world,
          "inspectDeskWake",
          { name: "another/desk" },
          listed
        )
      ).toMatchObject({ status: 200, body: { state: "asleep" } });
      const scheduleId = "listed-off-schedule";
      expect(
        (yield* postStored(
          world,
          "createSchedule",
          { scheduleId, plan: questionPlan, every: "1 minute", maxWakes: 5 },
          listed
        )).status
      ).toBe(200);
      expect(
        (yield* postStored(world, "inspectSchedule", { scheduleId }, listed))
          .status
      ).toBe(200);
      expect(
        (yield* postStored(world, "completeSchedule", { scheduleId }, listed))
          .body
      ).toMatchObject({ ended: { reason: "completed" } });
      expect(mail.queries).toEqual([]);
      expect(mail.probe.calls).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "the bound flag-off Worker still spawns and inspects peons for a listed driver",
  () =>
    Effect.gen(function* peonParity() {
      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "off",
        peons: true,
      });

      yield* start(world);
      const peonId = "off-mode-peon";
      expect(
        (yield* post(world, "spawnPeon", {
          peonId,
          template: "full",
          overrides: {
            workspace: { repo: "example/project", sha: "a".repeat(40) },
          },
        })).status
      ).toBe(200);
      expect(yield* post(world, "inspectPeon", { peonId })).toMatchObject({
        status: 200,
        body: { peonId, state: "idle" },
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "a scoped configured reserved name is refused before lookup",
  () =>
    Effect.gen(function* configuredReserve() {
      const desk = yield* freshCaller("example.policy-desk.pi");
      const mail = yield* mailboxFixture([desk]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        admissionReservedNames: "example/policy-desk",
        watchMail: mail,
      });

      yield* start(world);
      expect((yield* spec(world, desk)).status).toBe(401);
      expect(mail.queries).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

for (const [label, names] of [
  ["host keys", ["fixture.host", "fixture-host"]],
  ["phone keys", ["joel-iphone"]],
  [
    "auto-named Pi keys",
    ["example.pi-724da1d0dc4f134c0747.pi", "pi-724da1d0dc4f134c0747.pi"],
  ],
  ["Mischief's own key", ["mischief.worker.pi"]],
  [
    "Muster owner keys",
    ["rubicon-fitness-owner.muster", "fixture-owner.muster"],
  ],
] as const) {
  it.live(
    `refuses registered ${label} before lookup`,
    () =>
      Effect.gen(function* refusesIdentity() {
        const callers = yield* Effect.all(
          names.map((name) => freshCaller(name))
        );

        const mail = yield* mailboxFixture(callers);

        const world = yield* prepare(30_000, [], undefined, {
          fleetAdmission: "on",
          watchMail: mail,
        });

        yield* start(world);

        for (const caller of callers) {
          expect((yield* spec(world, caller)).status).toBe(401);
        }

        expect(mail.queries).toEqual([]);
        expect(mail.mailboxWakes).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000
  );
}

it.live(
  "a verified desk rotates and authenticates while distinct cold lookups are outstanding",
  () =>
    Effect.gen(function* priorityRefresh() {
      const desk = yield* freshCaller("known.desk.pi");
      const rotated = yield* freshCaller("known.desk.pi");

      const cold = yield* Effect.forEach(
        ["example.cold-one.pi", "example.cold-two.pi", "example.cold-three.pi"],
        (name) => freshCaller(name)
      );

      const mail = yield* mailboxFixture([desk]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);
      expect((yield* spec(world, desk)).status).toBe(200);
      mail.peers.set(desk.did, rotated.document);

      for (const caller of cold) {
        mail.hangingPeers.add(caller.did);
      }

      const flooding = yield* Effect.forEach(
        cold,
        (caller) => spec(world, caller),
        { concurrency: "unbounded" }
      ).pipe(Effect.forkScoped);

      yield* Effect.sync(() =>
        cold.every(({ did }) => mail.queries.includes(did))
      ).pipe(
        Effect.filterOrFail(
          (started) => started,
          () => "cold peer requests have not crossed the fixture boundary"
        ),
        Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 200 })
      );
      const blocked = yield* freshCaller("example.cold-four.pi");
      expect(yield* spec(world, blocked)).toMatchObject({
        status: 503,
        retryAfter: "1",
      });
      expect((yield* spec(world, rotated)).status).toBe(200);
      expect(mail.mailboxWakes).toEqual([desk.did, desk.did]);
      expect((yield* Fiber.join(flooding)).map(({ status }) => status)).toEqual(
        [503, 503, 503]
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "a rotated key refetches once and rejected signatures cannot spend another lookup",
  () =>
    Effect.gen(function* rotation() {
      const caller = yield* freshCaller("rotate.desk.pi");
      const rotated = yield* freshCaller("rotate.desk.pi");
      const rejected = yield* freshCaller("rotate.desk.pi");
      const mail = yield* mailboxFixture([caller]);
      const bundle = yield* mailPolicyBundle;

      const world = yield* prepare(30_000, [], undefined, {
        bundle,
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);
      expect((yield* spec(world, caller)).status).toBe(200);
      mail.peers.set(rotated.did, rotated.document);
      expect((yield* spec(world, rotated)).status).toBe(200);
      expect((yield* spec(world, rotated)).status).toBe(200);
      expect(mail.mailboxWakes).toEqual([caller.did, rotated.did]);

      for (let i = 0; i < 12; i += 1) {
        const refusal = yield* spec(world, rejected);
        expect(refusal).toMatchObject({
          status: 503,
          body: { code: "FleetKeyRefreshCoolingDown" },
        });
        expect(Number(refusal.retryAfter)).toBeGreaterThanOrEqual(1);
        expect(Number(refusal.retryAfter)).toBeLessThanOrEqual(60);
      }

      expect((yield* spec(world, rotated)).status).toBe(200);
      expect(mail.queries).toEqual([
        "rotate/desk",
        caller.did,
        "rotate/desk",
        rotated.did,
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "the Worker fails closed on unavailable, invalid, unknown and retired peers; ephemeral and flag-off requests never look up a peer",
  () =>
    Effect.gen(function* refuses() {
      const retired = yield* freshCaller("example.retired.pi");
      const redirected = yield* freshCaller("example.redirected.pi");
      const unknown = yield* freshCaller("example.unknown.pi");
      const mismatch = yield* freshCaller("example.mismatch.pi");
      const privateKey = yield* freshCaller("example.private.pi");
      const failing = yield* freshCaller("example.lookup-error.pi");
      const timeout = yield* freshCaller("example.timeout.pi");
      const probe = yield* freshCaller("example.probe-desk.pi");
      const session = yield* freshCaller("pi-deadbeef.pi");

      const mail = yield* mailboxFixture([
        retired,
        failing,
        redirected,
        mismatch,
        privateKey,
        timeout,
      ]);

      mail.hangingPeers.add(timeout.did);

      const off = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "off",
        watchMail: mail,
      });

      const bundle = yield* mailPolicyBundle;

      const on = yield* prepare(30_000, [], undefined, {
        bundle,
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(off);
      yield* start(on);

      expect((yield* spec(off, mismatch)).status).toBe(401);
      expect((yield* spec(on, probe)).status).toBe(401);
      expect((yield* spec(on, session)).status).toBe(401);
      expect(mail.queries).toEqual([]);

      for (const [caller, status, reason] of [
        [retired, 401, "retired"],
        [redirected, 401, "does not resolve directly"],
        [unknown, 401, "did not find"],
        [mismatch, 503, "does not match"],
        [privateKey, 503, "private members"],
        [timeout, 503, "timed out"],
        [failing, 503, "lookup failed"],
      ] as const) {
        const refusal = yield* spec(on, caller);
        expect(
          refusal.status,
          JSON.stringify([reason, refusal.body, mail.queries])
        ).toBe(status);

        const { error } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ error: Schema.String })
        )(refusal.body);

        expect(error).toContain(reason);
        expect(error).toContain("retry with a fresh signed request");
      }

      expect(mail.queries).not.toContain(retired.did);
      expect(mail.mailboxWakes).not.toContain(unknown.did);
      expect(mail.mailboxWakes).toContain(mismatch.did);
      const count = mail.queries.length;
      expect((yield* spec(on, unknown)).status).toBe(401);
      expect((yield* spec(on, failing)).status).toBe(200);
      expect(mail.queries.slice(count)).toEqual([
        "example/unknown",
        unknown.did,
        "example/lookup-error",
        failing.did,
      ]);
      mail.hangingPeers.delete(timeout.did);
      expect((yield* spec(on, timeout)).status).toBe(200);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);
