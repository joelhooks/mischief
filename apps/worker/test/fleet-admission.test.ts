// @effect-diagnostics-next-line nodeBuiltinImport:off -- A loopback Rat King fixture must hold a raw response open to exercise cancellation.
import { createServer } from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The loopback fixture writes a Node HTTP response.
import type { ServerResponse } from "node:http";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { UnknownRun } from "@mischief/core";
import {
  authenticateClaims,
  base64url,
  sign,
  ReplayAuthority,
  staticResolver,
} from "@rat-king/mailbox-client/auth";
import { Clock, Console, Effect, Fiber, Layer, Schedule, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  FLEET_KEY_MARKERS,
  LOGGED_TEXT_LIMIT,
} from "../src/fleet-credential.js";
import {
  LookupCorrelationId,
  LookupEvidenceInspection,
  tokenDigestOf,
} from "../src/fleet-lookup-evidence.js";
import { FLEET_MAIL_HEADER } from "../src/fleet-mail-policy.js";
import { GET_PEER, RESOLVE_NAME } from "../src/fleet-peer.js";
import { OBJECT_HEADER } from "../src/postbox-mail.js";
import { staticRoutes } from "../src/static-routes.js";
import {
  afterFiller,
  behindNestedJson,
  nestedKey,
} from "./credential-samples.js";
import { fixtureBundle } from "./fixture-bundle.js";
import cutover from "./fixtures/rat-king-cutover.json" with { type: "json" };
import { questionPlan } from "./question-plan.js";
import {
  bearer,
  freshCaller,
  getJson,
  MISCHIEF_DID,
  post,
  postAs,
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

    const traces: {
      did: string;
      nsid: string;
      correlationId: string | string[] | undefined;
      kind: string | string[] | undefined;
    }[] = [];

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
        traces.push({
          correlationId: request.headers["x-ratking-lookup-correlation"],
          did,
          kind: request.headers["x-ratking-lookup-kind"],
          nsid,
        });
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
      serviceDid: own.did,
      traces,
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

const spec = ({ port }: Workerd, caller: Caller) =>
  bearer(caller, "inspectRun").pipe(
    Effect.flatMap((authorization) =>
      HttpClientRequest.post(`http://127.0.0.1:${port}/inspectRun`).pipe(
        HttpClientRequest.setHeader("authorization", authorization),
        HttpClientRequest.bodyJsonUnsafe({ runId: "admission-probe" }),
        HttpClient.execute,
        Effect.flatMap((response) =>
          response.json.pipe(
            Effect.map((body) => ({
              body,
              retryAfter: response.headers["retry-after"],
              status: response.status,
            }))
          )
        )
      )
    )
  );

const admittedProbeStatus = 422;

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
      ]);

      const bundle = yield* mailPolicyBundle;

      const world = yield* prepare(30_000, [listed], undefined, {
        bundle,
        fleetAdmission: "on",
        holdAlarmTo: "sample/desk",
        admissionReservedNames: "fixture-system",
        mailReach: JSON.stringify({ [desk.did]: ["example/worker"] }),
        watchMail: mail,
        watchOwners: [],
      });

      yield* start(world);

      expect((yield* spec(world, listed)).status).toBe(admittedProbeStatus);
      expect(
        (yield* postStored(
          world,
          "armWatch",
          { ...watch, notify: { cc: [], to: ["example/ops-desk2"] } },
          listed
        )).body
      ).toMatchObject({ code: "NotGranted" });
      expect(mail.queries).toEqual([]);

      expect((yield* spec(world, switchboard)).status).toBe(401);
      expect((yield* spec(world, phone)).status).toBe(401);

      for (const caller of reserved) {
        expect((yield* spec(world, caller)).status).toBe(401);
      }

      expect((yield* spec(world, alarmTarget)).status).toBe(401);
      expect(mail.queries).toEqual([]);

      const badAudience = yield* bearer(desk, "inspectRun", {
        aud: "did:web:wrong.example.invalid#mischief",
      });

      expect((yield* postAs(world, "inspectRun", {}, badAudience)).status).toBe(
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

      expect(accepted.map(({ status }) => status)).toEqual(
        Array.from({ length: 6 }, () => admittedProbeStatus)
      );

      for (const capability of [
        "inspectDeskWake",
        "thinkStatus",
        "openApi",
        "armWatch",
        "createSchedule",
      ]) {
        const response = yield* postStored(world, capability, {}, desk);
        expect(response).toMatchObject({
          status: 403,
          body: { error: "NotGranted" },
        });
      }

      expect(
        (yield* postStored(world, "thinkStatus", {}, listed)).body
      ).toMatchObject({ host: { model: "faux", wired: true } });
      expect((yield* spec(world, bare)).status).toBe(401);

      expect((yield* spec(world, bareDeskSuffix)).status).toBe(401);

      for (const caller of [worker, underscore]) {
        const refused = yield* postStored(world, "listWatches", {}, caller);
        expect(refused.body).toMatchObject({ error: "NotGranted" });
      }

      for (const caller of [listed, worker]) {
        expect(
          yield* postStored(world, "notRegistered", { runId: "unused" }, caller)
        ).toMatchObject({ status: 404, body: { error: "UnknownCapability" } });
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

      for (const capability of [
        "reviseRun",
        "extendRun",
        "pauseRun",
        "resumeRun",
        "answerRun",
      ]) {
        expect(
          yield* postStored(world, capability, { runId }, worker)
        ).toMatchObject({
          status: 403,
          body: { error: "NotGranted" },
        });
      }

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

      const foreignMail = yield* postStored(
        world,
        "submitPlan",
        { escalateTo: "example/worker", plan: questionPlan },
        desk
      );

      expect(foreignMail.status).toBe(403);
      expect(JSON.stringify(foreignMail.body)).toContain("outside caller");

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

const mailPolicyBundle = fixtureBundle("fleet-mail-worker.ts");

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
        payload: Schema.Json,
        fleet = false
      ) => {
        const name = `${desk.did}/${id}`;

        const headers = fleet
          ? { [OBJECT_HEADER]: name, [FLEET_MAIL_HEADER]: "self" }
          : { [OBJECT_HEADER]: name };

        return HttpClientRequest.post(
          `http://127.0.0.1:${world.port}/test/${capability}`
        ).pipe(
          HttpClientRequest.setHeaders(headers),
          HttpClientRequest.bodyJsonUnsafe(payload),
          HttpClient.execute,
          Effect.flatMap((response) =>
            response.text.pipe(
              Effect.map((body) => ({ body, status: response.status }))
            )
          )
        );
      };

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
        const stored =
          capability === "submitPlan"
            ? yield* postStored(world, capability, input, desk)
            : yield* objectRequest(capability, "policy", input, true);

        expect(stored.status).toBe(200);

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

it.live.each([
  {
    everyone: ["inspectRun", "deliverReply"],
    desks: [],
    workerStatus: admittedProbeStatus,
    deskStatus: admittedProbeStatus,
  },
  {
    everyone: ["deliverReply"],
    desks: ["inspectRun", "futureRoute"],
    workerStatus: 403,
    deskStatus: admittedProbeStatus,
  },
  {
    everyone: ["futureRoute"],
    desks: ["deliverReply"],
    workerStatus: 403,
    deskStatus: 403,
  },
  {
    everyone: ["inspectRun"],
    desks: ["futureRoute"],
    workerStatus: admittedProbeStatus,
    deskStatus: admittedProbeStatus,
  },
  { everyone: [], desks: [], workerStatus: 403, deskStatus: 403 },
])(
  "directory grants honor only supported names in everyone=$everyone and desks=$desks",
  ({ everyone, desks, workerStatus, deskStatus }) =>
    Effect.gen(function* scopedDefaults() {
      const worker = yield* freshCaller("example.worker.pi");
      const desk = yield* freshCaller("example.desk.pi");

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        fleetDefaults: JSON.stringify({ everyone, desks }),
        watchMail: yield* mailboxFixture([worker, desk]),
      });

      yield* start(world);

      for (const [caller, status] of [
        [worker, workerStatus],
        [desk, deskStatus],
      ] as const) {
        const probe = yield* spec(world, caller);
        expect(probe.status).toBe(status);

        if (status === 403) {
          expect(probe.body).toMatchObject({ error: "NotGranted" });
        }

        expect(
          yield* postStored(world, "deliverReply", {}, caller)
        ).toMatchObject({ status: 403, body: { error: "NotGranted" } });
      }
    }).pipe(Effect.scoped, Effect.provide(services))
);

it.live.each([
  "",
  "{",
  '{"everyone":[],"desks":"inspectRun"}',
  '{"everyone":[1],"desks":[]}',
  '{"everyone":[],"desks":[],"extra":[]}',
])(
  "directory defaults distinguish an empty setting from malformed config: %s",
  (fleetDefaults) =>
    Effect.gen(function* malformedDefaults() {
      const worker = yield* freshCaller("example.worker.pi");

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        fleetDefaults,
        watchMail: yield* mailboxFixture([worker]),
      });

      yield* start(world);
      expect((yield* spec(world, worker)).status).toBe(
        fleetDefaults === "" ? admittedProbeStatus : 503
      );
    }).pipe(Effect.scoped, Effect.provide(services))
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
        fleetDefaults: '{"everyone":["abortRun"],"desks":[]}',
        watchMail: mail,
      });

      const logs: string[] = [];
      yield* start(custom, logs);
      expect(
        (yield* postStored(custom, "abortRun", { runId: "missing" }, desk))
          .status
      ).toBe(422);
      expect((yield* spec(custom, desk)).status).toBe(403);

      const invalid = yield* prepare(30_000, [], undefined, {
        bundle,
        fleetAdmission: "on",
        fleetDefaults: '{"everyone":["inspectRun"]}',
        watchMail: mail,
      });

      yield* start(invalid);
      expect((yield* spec(invalid, desk)).status).toBe(503);
      expect((yield* spec(invalid, invalid.driver)).status).toBe(
        admittedProbeStatus
      );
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

      expect((yield* spec(world, desk)).status).toBe(admittedProbeStatus);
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

      expect(responses.map(({ status }) => status)).toEqual(
        Array.from({ length: 3 }, () => admittedProbeStatus)
      );

      for (const caller of callers) {
        expect((yield* spec(world, caller)).status).toBe(admittedProbeStatus);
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
        expect((yield* spec(world, listed)).status).toBe(admittedProbeStatus);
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

        expect((yield* spec(world, listed)).status).toBe(admittedProbeStatus);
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
      expect((yield* spec(world, listed)).status).toBe(admittedProbeStatus);
      expect(mail.queries).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

const ConflictTag = Schema.TaggedStruct("LookupEvidenceConflict", {
  code: Schema.String,
});

const missingEvidenceBody = Schema.TaggedStruct(
  "LookupEvidenceNotFound",
  {}
).make({});

const PrepareEvidence = Schema.Struct({
  correlationId: LookupCorrelationId,
  serviceDid: Schema.String,
});

const issuerCommit = "5".repeat(40);

const signedArm = (
  operator: Caller,
  grant: {
    readonly correlationId: string;
    readonly expiresAt: number;
    readonly issuerCommit: string;
    readonly serviceDid: string;
  },
  keyId = `${operator.did}#atproto`
) =>
  sign(
    operator.key,
    new TextEncoder().encode(
      `ratking.peer-lookup-arm.v1\n${JSON.stringify([
        operator.did,
        keyId,
        grant.correlationId,
        grant.serviceDid,
        grant.expiresAt,
        grant.issuerCommit,
      ])}`
    )
  ).pipe(
    Effect.map((signature) => ({
      grant,
      keyId,
      operatorDid: operator.did,
      signature: base64url(signature),
    }))
  );

const evidenceControl = (
  world: Workerd,
  caller: Caller,
  verb: string,
  input: Schema.Json
) => {
  const capability = `${verb}FleetLookupEvidence`;

  return bearer(caller, capability).pipe(
    Effect.flatMap((authorization) =>
      postAs(world, capability, input, authorization)
    )
  );
};

it.live.each(["workerd", "noContext"] as const)(
  "an installed signed arm tags exactly the selected probe and fixture (%s)",
  (handler) =>
    Effect.gen(function* evidenceWire() {
      const operator = yield* freshCaller("operator");
      const fixture = yield* freshCaller("example.unregistered.pi");

      const other = yield* Effect.forEach(
        ["example.second.pi", "example.third.pi"],
        freshCaller
      );

      const mail = yield* mailboxFixture(other);

      const binding =
        handler === "noContext"
          ? { bundle: yield* fixtureBundle("fleet-directory-rpc.ts") }
          : {};

      const world = yield* prepare(30_000, [], undefined, {
        ...binding,
        evidence: {
          issuerCommit,
          operatorDid: operator.did,
          operatorDocument: operator.document,
        },
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);

      const superseded = yield* openEvidence(world, operator);

      const prepareResult = yield* evidenceControl(
        world,
        operator,
        "prepare",
        {}
      );

      expect(prepareResult.status).toBe(200);

      const prepared = yield* Schema.decodeUnknownEffect(PrepareEvidence)(
        prepareResult.body
      );

      expect(prepared.correlationId).not.toBe(superseded.correlationId);
      expect(prepared.serviceDid).toBe(mail.serviceDid);
      expect(prepared.serviceDid).not.toBe(MISCHIEF_DID);
      expect(yield* spec(world, operator)).toMatchObject({ status: 401 });
      const peonToken = yield* bearer(operator, "inspectPeon");
      expect(yield* postAs(world, "inspectPeon", {}, peonToken)).toMatchObject({
        status: 401,
      });
      expect(
        yield* evidenceControl(world, operator, "inspect", {
          correlationId: "00000000-0000-4000-8000-000000000002",
        })
      ).toMatchObject({
        status: 404,
        body: missingEvidenceBody,
      });
      expect(mail.traces).toEqual([]);

      const fixtureToken = yield* bearer(fixture, "openApi");

      const tokenDigest = yield* Effect.promise(
        // @effect-diagnostics-next-line asyncFunction:off -- WebCrypto digest returns a Promise.
        async () => await tokenDigestOf(fixtureToken)
      ).pipe(
        Effect.filterOrFail(
          (digest) => digest !== null,
          () => "Could not hash the fixture token"
        )
      );

      const now = yield* Clock.currentTimeMillis;
      const grant = { ...prepared, expiresAt: now + 30_000, issuerCommit };
      const arm = yield* signedArm(operator, grant);
      const fixtureBinding = { candidateDid: fixture.did, tokenDigest };

      const staleArm = yield* signedArm(operator, {
        ...grant,
        correlationId: superseded.correlationId,
      });

      expect(
        yield* evidenceControl(world, operator, "activate", {
          arm: staleArm,
          fixture: fixtureBinding,
        })
      ).toMatchObject({
        status: 409,
        body: ConflictTag.make({ code: "LookupArmRefused" }),
      });

      const invalidArms = [
        { ...arm, signature: "A".repeat(86) },
        yield* signedArm(operator, { ...grant, serviceDid: operator.did }),
        yield* signedArm(operator, { ...grant, expiresAt: now - 1 }),
        yield* signedArm(operator, { ...grant, issuerCommit: "6".repeat(40) }),
        yield* signedArm(operator, grant, `${operator.did}#other`),
        yield* signedArm(operator, { ...grant, expiresAt: now + 31 * 60_000 }),
      ];

      for (const invalid of invalidArms) {
        const activation = yield* evidenceControl(world, operator, "activate", {
          arm: invalid,
          fixture: fixtureBinding,
        });

        expect(activation).toMatchObject({
          status: 409,
          body: ConflictTag.make({ code: "LookupArmRefused" }),
        });
      }

      const activate = evidenceControl(world, operator, "activate", {
        arm,
        fixture: fixtureBinding,
      });

      const activations = yield* Effect.all([activate, activate], {
        concurrency: 2,
      });

      expect(activations.find(({ status }) => status === 200)).toEqual({
        body: { active: true },
        status: 200,
      });
      expect(activations.find(({ status }) => status === 409)).toMatchObject({
        body: ConflictTag.make({ code: "LookupEvidenceNotPrepared" }),
      });
      expect(
        yield* evidenceControl(world, operator, "prepare", {})
      ).toMatchObject({
        status: 409,
        body: ConflictTag.make({ code: "LookupEvidenceWindowActive" }),
      });
      const { correlationId } = prepared;

      const admitted = yield* Effect.forEach(
        other,
        (caller) => spec(world, caller),
        { concurrency: 2 }
      );

      expect(admitted.map(({ status }) => status)).toEqual([
        admittedProbeStatus,
        admittedProbeStatus,
      ]);
      expect(mail.probe.calls).toHaveLength(1);
      expect(mail.traces[0]).toMatchObject({
        correlationId,
        kind: "freshProbe",
        nsid: GET_PEER,
      });

      const fixtureStarted = yield* Clock.currentTimeMillis;

      const result = yield* HttpClientRequest.get(
        `http://127.0.0.1:${world.port}/openapi.json?correlationId=caller-input${handler === "noContext" ? "&noContext" : ""}`
      ).pipe(
        HttpClientRequest.setHeaders({
          authorization: fixtureToken,
          "x-ratking-lookup-correlation": "caller-input",
          "x-ratking-lookup-kind": "caller-input",
        }),
        HttpClient.execute
      );

      expect(result.status).toBe(401);
      const body = yield* result.json;
      const fixtureFinished = yield* Clock.currentTimeMillis;

      if (handler === "workerd") {
        yield* Console.log(
          `Armed fixture Workerd RTT: ${fixtureFinished - fixtureStarted} ms`
        );
      }

      expect(body).toMatchObject({ code: "NotRegistered" });
      expect(JSON.stringify(body)).not.toContain(correlationId);
      expect(JSON.stringify(body)).not.toContain(fixture.did);

      const inspected = yield* evidenceControl(world, operator, "inspect", {
        correlationId,
      });

      const receipt = yield* Schema.decodeUnknownEffect(
        LookupEvidenceInspection
      )(inspected.body);

      expect(receipt.status).toBe("completed");
      const [probeRecord, fixtureRecord] = receipt.records;
      expect(receipt.records).toHaveLength(2);
      expect(probeRecord?.candidateDid).toMatch(probePattern);

      for (const { t0, t1 } of receipt.records) {
        expect(t0).not.toBeNull();
        expect(t1).not.toBeNull();
        expect(t1 ?? -1).toBeGreaterThanOrEqual(t0 ?? 0);
      }

      expect(probeRecord).toMatchObject({
        cached: false,
        correlationId,
        kind: "freshProbe",
        upstreamStatus: 404,
        upstreamTag: "NotRegistered",
      });
      expect(fixtureRecord).toMatchObject({
        cached: false,
        candidateDid: fixture.did,
        correlationId,
        kind: "fixedFixture",
        upstreamStatus: 404,
        upstreamTag: "NotRegistered",
      });
      expect(
        mail.traces.filter((trace) => trace.correlationId !== undefined)
      ).toEqual([
        {
          correlationId,
          did: receipt.records[0]?.candidateDid,
          kind: "freshProbe",
          nsid: GET_PEER,
        },
        {
          correlationId,
          did: fixture.did,
          kind: "fixedFixture",
          nsid: GET_PEER,
        },
      ]);
      expect(
        mail.traces
          .filter(({ nsid }) => nsid === RESOLVE_NAME)
          .every((trace) => trace.kind === undefined)
      ).toBe(true);
      expect(JSON.stringify(inspected.body)).not.toContain(tokenDigest);
      expect(JSON.stringify(receipt)).not.toContain(fixtureToken.slice(7));
      expect(
        yield* evidenceControl(world, operator, "close", { correlationId })
      ).toEqual({ body: { closed: true }, status: 200 });
      expect(
        (yield* evidenceControl(world, operator, "prepare", {})).status
      ).toBe(200);
      yield* mail.verifyTokens;
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

const openEvidence = (world: Workerd, operator: Caller) =>
  evidenceControl(world, operator, "prepare", {}).pipe(
    Effect.flatMap(({ body }) =>
      Schema.decodeUnknownEffect(PrepareEvidence)(body)
    )
  );

const fixtureArmBinding = (fixture: Caller, authorization: string) =>
  Effect.promise(
    // @effect-diagnostics-next-line asyncFunction:off -- WebCrypto digest returns a Promise.
    async () => await tokenDigestOf(authorization)
  ).pipe(
    Effect.filterOrFail(
      (digest) => digest !== null,
      () => "Could not hash the fixture token"
    ),
    Effect.map((tokenDigest) => ({ candidateDid: fixture.did, tokenDigest }))
  );

it.live(
  "invalidates an existing window when fleet admission switches off",
  () =>
    Effect.gen(function* disabledWhileActive() {
      const operator = yield* freshCaller("operator");
      const fixture = yield* freshCaller("example.unregistered.pi");
      const mail = yield* mailboxFixture([]);
      const bundle = yield* fixtureBundle("fleet-directory-rpc.ts");

      const world = yield* prepare(30_000, [], undefined, {
        bundle,
        evidence: {
          issuerCommit,
          operatorDid: operator.did,
          operatorDocument: operator.document,
        },
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);
      const prepared = yield* openEvidence(world, operator);
      const now = yield* Clock.currentTimeMillis;

      const arm = yield* signedArm(operator, {
        ...prepared,
        issuerCommit,
        expiresAt: now + 30_000,
      });

      const fixtureToken = yield* bearer(fixture, "openApi");
      const expectedFixture = yield* fixtureArmBinding(fixture, fixtureToken);

      const inspect = evidenceControl(world, operator, "inspect", {
        correlationId: prepared.correlationId,
      });

      expect(
        yield* evidenceControl(world, operator, "activate", {
          arm,
          fixture: expectedFixture,
        })
      ).toMatchObject({ status: 200 });
      expect(yield* inspect).toMatchObject({
        status: 200,
        body: { status: "incomplete", reason: null, records: [] },
      });
      expect(yield* getJson(world, "/test/admission-off")).toMatchObject({
        status: 200,
        body: { off: true },
      });
      expect(yield* inspect).toMatchObject({
        status: 200,
        body: {
          status: "invalid",
          reason: "LookupEvidenceAdmissionOff",
          records: [],
        },
      });
      expect(mail.traces).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

const evidenceRoutes = [
  "prepareFleetLookupEvidence",
  "activateFleetLookupEvidence",
  "inspectFleetLookupEvidence",
  "closeFleetLookupEvidence",
] as const;

const assertUnknownRefusal = Effect.fnUntraced(function* unknownRefusal(
  actual: { readonly status: number; readonly body: Schema.Json },
  unknown: { readonly status: number; readonly body: Schema.Json },
  route: (typeof evidenceRoutes)[number]
) {
  const decode = Schema.decodeUnknownEffect(
    Schema.Struct({ error: Schema.String })
  );

  const original = yield* decode(unknown.body);
  const seen = yield* decode(actual.body);

  expect(actual.status).toBe(unknown.status);
  expect(seen.error).toBe(original.error.replace("unknownRoute", route));
});

it.live(
  "unauthenticated and ordinary signed requests see evidence controls as unknown routes",
  () =>
    Effect.gen(function* hiddenControls() {
      const world = yield* prepare(30_000);
      yield* start(world);
      const unknownToken = yield* bearer(world.driver, "unknownRoute");
      const unknown = yield* postAs(world, "unknownRoute", {}, unknownToken);
      const unsigned = yield* postAs(world, "unknownRoute", {}, "");

      for (const route of evidenceRoutes) {
        const token = yield* bearer(world.driver, route);
        expect(yield* postAs(world, route, {}, token)).toEqual(unknown);
        yield* assertUnknownRefusal(
          yield* postAs(world, route, {}, ""),
          unsigned,
          route
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "configured controls give ordinary and admitted callers the generic refusal and consume operator tokens",
  () =>
    Effect.gen(function* privateControls() {
      const operator = yield* freshCaller("operator");
      const fleet = yield* freshCaller("example.allowed.pi");
      const mail = yield* mailboxFixture([fleet]);

      const world = yield* prepare(30_000, [], undefined, {
        evidence: {
          issuerCommit,
          operatorDid: operator.did,
          operatorDocument: operator.document,
        },
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);
      expect(yield* spec(world, fleet)).toMatchObject({
        status: admittedProbeStatus,
      });
      const unsigned = yield* postAs(world, "unknownRoute", {}, "");

      for (const route of evidenceRoutes) {
        for (const caller of [world.driver, fleet]) {
          const token = yield* bearer(caller, route);
          yield* assertUnknownRefusal(
            yield* postAs(world, route, {}, token),
            unsigned,
            route
          );
        }
      }

      const route = "prepareFleetLookupEvidence";
      const token = yield* bearer(operator, route);
      expect(yield* postAs(world, route, {}, token)).toMatchObject({
        status: 200,
      });
      yield* assertUnknownRefusal(
        yield* postAs(world, route, {}, token),
        unsigned,
        route
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live.each([false, true])(
  "forged operator issuer does not disclose evidence (configured: %s)",
  (configured) =>
    Effect.gen(function* checkForgedOperator() {
      const operator = yield* freshCaller("operator");
      const unrelated = yield* freshCaller("ordinary");
      const mail = yield* mailboxFixture([]);

      const evidence = configured
        ? {
            issuerCommit,
            operatorDid: operator.did,
            operatorDocument: operator.document,
          }
        : undefined;

      const world = yield* prepare(30_000, [operator, unrelated], undefined, {
        evidence,
        watchMail: mail,
      });

      yield* start(world);

      const forgedOperator = yield* spec(world, {
        ...operator,
        key: world.driver.key,
      });

      const forgedOrdinary = yield* spec(world, {
        ...unrelated,
        key: world.driver.key,
      });

      expect(forgedOperator).toEqual(forgedOrdinary);
      expect(forgedOperator.status).toBe(401);

      const route = "prepareFleetLookupEvidence";

      const forgedControl = yield* bearer(
        { ...operator, key: world.driver.key },
        route
      );

      expect(yield* postAs(world, route, {}, forgedControl)).toEqual(
        yield* postAs(world, route, {}, "")
      );

      const authentic = yield* spec(world, operator);

      if (configured) {
        expect(authentic).toMatchObject(
          yield* postAs(world, "inspectRun", {}, "")
        );
      } else {
        expect(authentic.status).toBe(admittedProbeStatus);
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live.each(["did", "callers"] as const)(
  "private evidence routes keep the host's original 503 when %s is missing",
  (omitAuthBinding) =>
    Effect.gen(function* missingBinding() {
      const world = yield* prepare(30_000, [], undefined, { omitAuthBinding });
      yield* start(world);
      const original = yield* postAs(world, "inspectRun", {}, "");
      expect(original.status).toBe(503);

      const body = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ error: Schema.String })
      )(original.body);

      expect(body.error).toContain(
        "no MISCHIEF_DID or no valid MISCHIEF_CALLERS"
      );

      for (const route of evidenceRoutes) {
        expect(yield* postAs(world, route, {}, "")).toEqual(original);
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "an authenticated operator cannot activate evidence while fleet admission is off, and the controls are absent from public OpenAPI",
  () =>
    Effect.gen(function* admissionOff() {
      const operator = yield* freshCaller("operator");
      const fixture = yield* freshCaller("example.unregistered.pi");
      const mail = yield* mailboxFixture([]);

      const world = yield* prepare(30_000, [], undefined, {
        evidence: {
          issuerCommit,
          operatorDid: operator.did,
          operatorDocument: operator.document,
        },
        fleetAdmission: "off",
        watchMail: mail,
      });

      yield* start(world);

      const publicSpec = yield* getJson(
        world,
        "/openapi.json",
        yield* bearer(world.driver, "openApi")
      );

      expect(publicSpec.status).toBe(200);

      const specBody = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ paths: Schema.JsonObject })
      )(publicSpec.body);

      expect(Object.keys(specBody.paths)).toContain("/inspectRun");

      for (const name of evidenceRoutes) {
        expect(Object.keys(specBody.paths)).not.toContain(`/${name}`);
      }

      const prepared = yield* openEvidence(world, operator);
      const now = yield* Clock.currentTimeMillis;

      const arm = yield* signedArm(operator, {
        ...prepared,
        expiresAt: now + 30_000,
        issuerCommit,
      });

      const token = yield* bearer(fixture, "openApi");
      const bound = yield* fixtureArmBinding(fixture, token);
      expect(
        yield* evidenceControl(world, operator, "activate", {
          arm,
          fixture: bound,
        })
      ).toMatchObject({
        status: 409,
        body: ConflictTag.make({ code: "LookupEvidenceAdmissionOff" }),
      });
      expect(
        yield* evidenceControl(world, operator, "inspect", {
          correlationId: prepared.correlationId,
        })
      ).toMatchObject({ status: 404, body: missingEvidenceBody });
      expect(mail.traces).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "unarmed Directory RPC preserves d24552e probe timeout, peer timeout and lookup failure",
  () =>
    Effect.gen(function* originalDirectory() {
      const mail = yield* mailboxFixture([]);
      const fixture = yield* freshCaller("example.unregistered.pi");
      const bundle = yield* fixtureBundle("fleet-directory-rpc.ts");

      const options = {
        bundle,
        fleetAdmission: "on",
        watchMail: mail,
      } as const;

      const route = `/test/peer?did=${encodeURIComponent(fixture.did)}&name=example%2Funregistered`;

      const stalledProbe = yield* prepare(30_000, [], undefined, options);
      yield* start(stalledProbe);
      mail.probe.set(null);

      expect(yield* getJson(stalledProbe, route)).toMatchObject({
        status: 200,
        body: {
          source: "directory",
          peer: {
            code: "FleetDirectoryUnconfirmed",
            reason:
              "Rat King's projected directory is unconfirmed; ask the Mischief desk to check directory mode",
            status: 503,
            retryAfter: 10,
          },
        },
      });

      const workingProbe = yield* prepare(30_000, [], undefined, options);
      yield* start(workingProbe);
      mail.probe.set({ status: 404, body: cutover.unregistered });
      mail.hangingPeers.add(fixture.did);
      expect(yield* getJson(workingProbe, route)).toMatchObject({
        status: 200,
        body: {
          source: "lookup",
          peer: { reason: "Rat King lookup timed out", status: 503 },
        },
      });

      mail.hangingPeers.delete(fixture.did);
      mail.peerFailures.set(fixture.did, {
        status: 502,
        body: { error: "Unavailable" },
      });
      expect(yield* getJson(workingProbe, route)).toMatchObject({
        status: 200,
        body: {
          source: "lookup",
          peer: { reason: "Rat King lookup failed", status: 503 },
        },
      });
      expect(
        mail.traces.every(
          ({ kind, correlationId }) =>
            kind === undefined && correlationId === undefined
        )
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

const evidenceScenarios = [
  "wrong service",
  "expired grant",
  "prepared only",
  "closed",
  "digest mismatch",
  "probe timeout",
  "writer rejection",
] as const;

const assertScenarioRead = Effect.fnUntraced(function* assertRead(
  scenario: (typeof evidenceScenarios)[number],
  read: { readonly status: number; readonly body: Schema.Json }
) {
  if (
    scenario === "wrong service" ||
    scenario === "expired grant" ||
    scenario === "prepared only"
  ) {
    expect(read).toMatchObject({ status: 404, body: missingEvidenceBody });

    return;
  }

  const expected = {
    closed: { reason: "WindowClosed", status: "invalid" },
    "digest mismatch": {
      digestMismatch: 1,
      reason: null,
      status: "incomplete",
    },
    "probe timeout": { reason: "sendFailed:freshProbe", status: "invalid" },
    "writer rejection": { reason: "EvidenceWriteFailed", status: "invalid" },
  };

  expect(read).toMatchObject({ status: 200, body: expected[scenario] });

  const evidence = yield* Schema.decodeUnknownEffect(LookupEvidenceInspection)(
    read.body
  );

  expect(evidence.records.map(({ kind }) => kind)).toEqual(
    scenario === "digest mismatch" || scenario === "writer rejection"
      ? ["freshProbe"]
      : []
  );
});

it.live.each(evidenceScenarios)(
  "lookup evidence window: %s preserves the typed admission path",
  (scenario) =>
    Effect.gen(function* evidenceScenario() {
      const operator = yield* freshCaller("operator");
      const fixture = yield* freshCaller("example.unregistered.pi");
      const mail = yield* mailboxFixture([]);

      const bundle =
        scenario === "writer rejection"
          ? yield* fixtureBundle("fleet-evidence-write-fault.ts")
          : undefined;

      const world = yield* prepare(30_000, [], undefined, {
        bundle,
        evidence: {
          issuerCommit,
          operatorDid: operator.did,
          operatorDocument: operator.document,
        },
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);

      const fixtureToken = yield* bearer(fixture, "openApi");
      const bound = yield* fixtureArmBinding(fixture, fixtureToken);
      const now = yield* Clock.currentTimeMillis;

      const unknown = yield* signedArm(operator, {
        correlationId: "00000000-0000-4000-8000-000000000009",
        expiresAt: now + 30_000,
        issuerCommit,
        serviceDid: mail.serviceDid,
      });

      expect(
        yield* evidenceControl(world, operator, "activate", {
          arm: unknown,
          fixture: bound,
        })
      ).toMatchObject({
        status: 409,
        body: ConflictTag.make({ code: "LookupEvidenceNotPrepared" }),
      });
      const prepared = yield* openEvidence(world, operator);
      const { correlationId } = prepared;

      const rejected =
        scenario === "wrong service" || scenario === "expired grant";

      const expiresAt = scenario === "expired grant" ? now - 1 : now + 30_000;

      const arm = yield* signedArm(operator, {
        ...prepared,
        expiresAt,
        issuerCommit,
        serviceDid:
          scenario === "wrong service" ? MISCHIEF_DID : prepared.serviceDid,
      });

      const activated =
        scenario === "prepared only"
          ? null
          : yield* evidenceControl(world, operator, "activate", {
              arm,
              fixture: bound,
            });

      if (rejected) {
        expect(activated).toMatchObject({
          status: 409,
          body: ConflictTag.make({ code: "LookupArmRefused" }),
        });
      } else if (activated !== null) {
        expect(activated).toEqual({ status: 200, body: { active: true } });
      }

      if (scenario === "closed") {
        expect(
          yield* evidenceControl(world, operator, "close", { correlationId })
        ).toEqual({ status: 200, body: { closed: true } });
      }

      if (scenario === "probe timeout") {
        mail.probe.set(null);
      }

      const authorization =
        scenario === "digest mismatch"
          ? yield* bearer(fixture, "openApi")
          : fixtureToken;

      const response = yield* getJson(world, "/openapi.json", authorization);
      const stalled = scenario === "probe timeout";
      expect(response).toMatchObject({
        status: stalled ? 503 : 401,
        body: { code: stalled ? "FleetDirectoryUnconfirmed" : "NotRegistered" },
      });

      const read = yield* evidenceControl(world, operator, "inspect", {
        correlationId,
      });

      yield* assertScenarioRead(scenario, read);

      expect(mail.traces.map(({ nsid }) => nsid)).toEqual(
        stalled ? [GET_PEER] : [GET_PEER, RESOLVE_NAME, GET_PEER]
      );

      const tags = mail.traces.flatMap(({ kind }) =>
        kind === undefined ? [] : [kind]
      );

      const failedWriteTags = {
        "writer rejection": ["freshProbe", "fixedFixture"],
        "probe timeout": ["freshProbe"],
        "digest mismatch": ["freshProbe"],
        "wrong service": [],
        "expired grant": [],
        "prepared only": [],
        closed: [],
      };

      expect(tags).toEqual(failedWriteTags[scenario]);
      yield* mail.verifyTokens;
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "only an authenticated pinned operator can see configuration refusals; invalid static key documents cannot authenticate",
  () =>
    Effect.gen(function* missingOperator() {
      const operator = yield* freshCaller("operator");
      const mail = yield* mailboxFixture([]);

      const noAuthKey = {
        ...operator,
        document: { ...operator.document, authentication: [] },
      };

      const wrongController = {
        ...operator,
        document: {
          ...operator.document,
          verificationMethod: operator.document.verificationMethod.map(
            (key) => ({ ...key, controller: MISCHIEF_DID })
          ),
        },
      };

      const enabled = {
        issuerCommit,
        operatorDid: operator.did,
        operatorDocument: operator.document,
      };

      const missingAuth = null;

      for (const options of [
        {
          evidence: { issuerCommit, operatorDid: operator.did },
          error: missingAuth,
        },
        {
          evidence: { ...enabled, operatorDocument: noAuthKey.document },
          error: missingAuth,
        },
        {
          evidence: { ...enabled, operatorDocument: wrongController.document },
          error: missingAuth,
        },
        { evidence: undefined, error: missingAuth },
        { evidence: { ...enabled, operatorDid: "" }, error: missingAuth },
        { evidence: { ...enabled, issuerCommit: "" }, error: missingAuth },
        {
          evidence: { ...enabled, operatorDid: MISCHIEF_DID },
          error: "LookupEvidenceWrongOperator",
        },
        {
          evidence: { ...enabled, issuerCommit: issuerCommit.slice(0, 12) },
          error: "LookupEvidenceNotConfigured",
        },
      ]) {
        const world = yield* prepare(30_000, [], undefined, {
          evidence: options.evidence,
          fleetAdmission: "on",
          watchMail: mail,
        });

        yield* start(world);

        const prepareResult = yield* evidenceControl(
          world,
          operator,
          "prepare",
          {}
        );

        if (options.error === null) {
          const unknown = yield* bearer(operator, "unknownRoute");
          const original = yield* postAs(world, "unknownRoute", {}, unknown);
          yield* assertUnknownRefusal(
            prepareResult,
            original,
            "prepareFleetLookupEvidence"
          );
        } else {
          expect(prepareResult).toMatchObject({
            body: { error: options.error },
            status: 403,
          });
        }
      }

      expect(mail.traces).toEqual([]);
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
      expect(
        mail.traces.every(
          ({ correlationId, kind }) =>
            correlationId === undefined && kind === undefined
        )
      ).toBe(true);
      mail.peers.set(first.did, first.document);
      expect((yield* spec(world, first)).status).toBe(admittedProbeStatus);
      expect((yield* spec(world, next)).status).toBe(admittedProbeStatus);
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
        expect((yield* spec(world, desk)).status).toBe(admittedProbeStatus);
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
        expect((yield* spec(world, desk)).status).toBe(admittedProbeStatus);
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
      expect((yield* spec(world, desk)).status).toBe(admittedProbeStatus);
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
                expect(status).toBe(admittedProbeStatus);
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
  "default fleet inspection cannot settle its own ask-joel gate or revise its run",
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
  "the listed scan never runs on a directory caller's submission",
  () =>
    Effect.gen(function* listedOnly() {
      const caller = yield* freshCaller("example.scanned-once.pi");
      const mail = yield* mailboxFixture([caller]);
      const bundle = yield* fixtureBundle("listed-throw-worker.ts");

      const world = yield* prepare(30_000, [], undefined, {
        bundle,
        fleetAdmission: "on",
        listedScan: "log",
        watchMail: mail,
      });

      const logs: string[] = [];
      yield* start(world, logs);

      const input = { plan: questionPlan, runId: "scanned-once" };

      expect(
        (yield* postStored(world, "submitPlan", input, caller)).status
      ).toBe(200);
      expect((yield* postStored(world, "submitPlan", input)).status).toBe(200);

      const lines = yield* Effect.sync(() =>
        logs
          .join("")
          .split("\n")
          .filter((line) => line.includes("Listed submission scan"))
      ).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("10 millis"),
          while: (found) => !found.some((line) => line.includes('"driver"')),
        }),
        Effect.timeout("10 seconds")
      );

      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('"outcome":"failed"');
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live.each(["off", "log"] as const)(
  "directory mutation refuses Rat King credential matches before writing, while static callers are unchanged (listed scan %s)",
  (listedScan) =>
    Effect.gen(function* scanFleetSubmission() {
      const caller = yield* freshCaller("example.credential-proof.pi");
      const mail = yield* mailboxFixture([caller]);
      const bundle = yield* mailPolicyBundle;

      const world = yield* prepare(30_000, [], undefined, {
        bundle,
        fleetAdmission: "on",
        listedScan,
        watchMail: mail,
      });

      const logs: string[] = [];
      yield* start(world, logs);

      const credential = `ghp_${"a".repeat(36)}`;
      const runId = "credential-proof";
      const input = { plan: questionPlan, runId };

      const credentialBody = `Do not store ${credential}`;
      const dashes = "-".repeat(5);
      const label = ["PRIVATE", "KEY"].join(" ");
      const beginMarker = `${dashes}BEGIN ${label}${dashes}`;
      const endMarker = `${dashes}END ${label}${dashes}`;
      const quotedKey = `> ${"A".repeat(64)}`;
      const carrying = { ...input, docs: { brief: credentialBody } };

      for (const [capability, payload, error] of [
        ["submitPlan", carrying, "FleetSubmissionRefused"],
        [
          "reviseRun",
          { ...input, plan: { ...questionPlan, goal: credential } },
          "NotGranted",
        ],
        [
          "createSchedule",
          { ...input, event: { data: [{ auth: credential }] } },
          "NotGranted",
        ],
      ] as const) {
        const refusal = yield* postStored(world, capability, payload, caller);

        expect(refusal).toMatchObject({
          status: 403,
          body: {
            error,
          },
        });
        expect(JSON.stringify(refusal.body)).not.toContain(credential);
      }

      for (const brief of [
        afterFiller(LOGGED_TEXT_LIMIT, credential),
        behindNestedJson(nestedKey(71)),
      ]) {
        expect(
          yield* postStored(
            world,
            "submitPlan",
            { ...input, docs: { brief } },
            caller
          )
        ).toMatchObject({
          status: 403,
          body: { error: "FleetSubmissionRefused" },
        });
      }

      expect(
        (yield* postStored(world, "inspectRun", { runId }, caller)).status
      ).toBe(422);
      expect(
        (yield* postStored(
          world,
          "submitPlan",
          {
            ...input,
            docs: {
              brief: `Lease build_api_key from the secret store. Refuse ${beginMarker} and ${endMarker} lines.`,
            },
          },
          caller
        )).status
      ).toBe(200);
      const nested = `${'{"child":'.repeat(8)}${JSON.stringify("x".repeat(24_000))}${"}".repeat(8)}`;

      const scanBody = "private scan limit fixture";

      const brief = Array.from(
        { length: 6 },
        (_, index) => `${scanBody}: ${nested} (${index})`
      );

      expect(
        yield* postStored(
          world,
          "submitPlan",
          { ...input, docs: { brief } },
          caller
        )
      ).toMatchObject({
        status: 403,
        body: { error: "FleetCredentialScanLimit" },
      });
      expect(
        yield* postStored(
          world,
          "submitPlan",
          { ...input, docs: { brief: `${beginMarker}\n${quotedKey}` } },
          caller
        )
      ).toMatchObject({
        status: 403,
        body: { error: "FleetCredentialScanLimit", message: FLEET_KEY_MARKERS },
      });
      expect((yield* postStored(world, "submitPlan", carrying)).status).toBe(
        200
      );
      const oversizedBody = "private oversized fixture";
      const token = yield* bearer(caller, "submitPlan");

      expect(
        yield* postAs(
          world,
          "test/body/submitPlan?oversized",
          { ...input, docs: { brief: oversizedBody } },
          token
        )
      ).toMatchObject({
        status: 413,
        body: { bodyUsed: false, result: { error: "FleetBodyTooLarge" } },
      });

      const output = logs.join("");

      const audits = output
        .split("\n")
        .filter((line) => line.includes("Fleet request body refused"));

      expect(audits).toHaveLength(6);
      expect(output.split("Listed submission scan")).toHaveLength(
        listedScan === "log" ? 2 : 1
      );
      expect(output).not.toContain(
        'Listed submission scan {"name":"example/credential-proof"'
      );

      for (const [index, kind] of [
        "FleetSubmissionRefused",
        "FleetSubmissionRefused",
        "FleetSubmissionRefused",
        "FleetCredentialScanLimit",
        "FleetCredentialScanLimit",
        "FleetBodyTooLarge",
      ].entries()) {
        expect(audits[index]).toContain(
          `Fleet request body refused {"name":"example/credential-proof","capability":"submitPlan","kind":"${kind}"}`
        );
      }

      for (const bodyText of [
        credential,
        credentialBody,
        scanBody,
        quotedKey,
        oversizedBody,
      ]) {
        expect(output).not.toContain(bodyText);
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "directory submission allows model-only templates but not repository or host execution",
  () =>
    Effect.gen(function* classifyTemplate() {
      const caller = yield* freshCaller("example.sandbox-proof.pi");
      const mail = yield* mailboxFixture([caller]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        stepKinds: "call",
        watchMail: mail,
      });

      yield* start(world);

      const think = {
        kind: "think",
        prompt: "Read the supplied brief and summarize it.",
      } as const;

      const done = { type: "final" } as const;
      const next = { done: { target: "done" } };

      const plan = {
        ...questionPlan,
        machine: {
          ...questionPlan.machine,
          states: { done, question: { meta: { step: think }, on: next } },
        },
      };

      const workspace = { repo: "example/project", sha: "a".repeat(40) };

      const overrides = [
        { ...plan, defaults: { agent: { workspace } } },
        {
          ...plan,
          machine: {
            ...plan.machine,
            states: {
              done,
              question: {
                meta: {
                  step: {
                    kind: "parallel",
                    join: "allSettled",
                    branches: {
                      repo: {
                        initial: "open",
                        states: {
                          open: {
                            meta: { step: { ...think, agent: { workspace } } },
                            on: next,
                          },
                          done,
                        },
                      },
                    },
                  },
                },
                on: next,
              },
            },
          },
        },
        {
          ...plan,
          machine: {
            ...plan.machine,
            states: {
              done,
              question: {
                meta: { step: { kind: "call", capability: "clone-peon" } },
                on: next,
              },
            },
          },
        },
      ] as const;

      const runId = "sandbox-proof";

      for (const blocked of overrides) {
        expect(
          yield* postStored(
            world,
            "submitPlan",
            { runId, plan: blocked },
            caller
          )
        ).toMatchObject({
          status: 403,
          body: { error: "SandboxTemplatesDeskOnly" },
        });
      }

      expect(yield* postStored(world, "spawnPeon", {}, caller)).toMatchObject({
        status: 403,
        body: {
          error: "NotGranted",
          message:
            "sandbox templates are desk-only until the sandbox fence review; ask your desk",
        },
      });
      expect(
        yield* post(world, "submitPlan", { runId, plan }, caller)
      ).toMatchObject({
        status: 200,
        body: { status: "done" },
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "directory callers in the same project cannot inspect, read or abort each other's runs",
  () =>
    Effect.gen(function* isolatedRuns() {
      const owner = yield* freshCaller("example.owner-a.pi");
      const other = yield* freshCaller("example.owner-b.pi");
      const mail = yield* mailboxFixture([owner, other]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);

      const runId = "same-run-id";
      const original = { ...questionPlan, goal: "Owner A only" };

      expect(
        yield* post(
          world,
          "submitPlan",
          {
            runId,
            plan: original,
            docs: { brief: "Owner A only" },
          },
          owner
        )
      ).toMatchObject({ status: 200, body: { status: "waiting-for-joel" } });

      const missing = yield* Schema.encodeEffect(UnknownRun)(
        new UnknownRun({ runId })
      );

      for (const capability of ["inspectRun", "readRun", "abortRun"]) {
        expect(
          yield* postStored(world, capability, { runId }, other)
        ).toMatchObject({
          status: 422,
          body: missing,
        });
      }

      const collision = { ...questionPlan, goal: "Owner B only" };

      expect(
        yield* post(
          world,
          "submitPlan",
          {
            runId,
            plan: collision,
            docs: { brief: "Owner B only" },
          },
          other
        )
      ).toMatchObject({ status: 200, body: { status: "waiting-for-joel" } });
      expect(
        yield* postStored(world, "readRun", { runId }, other)
      ).toMatchObject({
        status: 200,
        body: { plan: { goal: "Owner B only" } },
      });
      expect(
        yield* postStored(world, "abortRun", { runId }, other)
      ).toMatchObject({
        status: 200,
        body: { status: "aborted" },
      });
      expect(
        yield* postStored(world, "readRun", { runId }, owner)
      ).toMatchObject({
        status: 200,
        body: { plan: { goal: "Owner A only" } },
      });
      expect(
        yield* postStored(world, "inspectRun", { runId }, owner)
      ).toMatchObject({
        status: 200,
        body: { docs: { brief: "Owner A only" }, status: "waiting-for-joel" },
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "directory admission never grants watch routes, even to desk names",
  () =>
    Effect.gen(function* deskCannotWatch() {
      const desk = yield* freshCaller("example.desk.pi");
      const mail = yield* mailboxFixture([desk]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);

      for (const capability of [
        "armWatch",
        "listWatches",
        "inspectWatch",
        "cancelWatch",
        "completeWatch",
      ]) {
        expect(yield* postStored(world, capability, {}, desk)).toMatchObject({
          status: 403,
          body: { error: "NotGranted" },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "every ungranted static route, including public replies, refuses before reading a directory caller's body",
  () =>
    Effect.gen(function* replyAudit() {
      const caller = yield* freshCaller("example.worker.pi");
      const mail = yield* mailboxFixture([caller]);
      const bundle = yield* mailPolicyBundle;

      const world = yield* prepare(30_000, [], undefined, {
        bundle,
        fleetAdmission: "on",
        watchMail: mail,
      });

      const logs: string[] = [];
      yield* start(world, logs);

      const granted = new Set([
        "submitPlan",
        "inspectRun",
        "abortRun",
        "readRun",
      ]);

      for (const capability of staticRoutes.keys()) {
        if (granted.has(capability)) {
          continue;
        }

        const token = yield* bearer(caller, capability);

        const refused = yield* postAs(
          world,
          `test/body/${capability}`,
          {
            body: "audit fixture private content",
            from: "shadow/judge",
            replyTo: "audit-run/judge#1",
          },
          token
        );

        expect(refused, capability).toMatchObject({
          status: 403,
          body: { bodyUsed: false, result: { error: "NotGranted" } },
        });
      }

      const audit = logs
        .join("")
        .split("\n")
        .find((line) => line.includes("deliverReply {"));

      expect(audit).toContain('"route":"public"');
      expect(audit).toContain(
        '"reason":"Fleet callers cannot use deliverReply.'
      );
      expect(audit).toContain('"result":"refused"');
      expect(audit).not.toContain('"runId":"audit-run"');
      expect(logs.join("")).not.toContain("audit fixture private content");
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "a malformed directory think share refuses granted requests before reading their bodies",
  () =>
    Effect.gen(function* invalidShare() {
      const caller = yield* freshCaller("example.bad-share.pi");
      const mail = yield* mailboxFixture([caller]);
      const bundle = yield* mailPolicyBundle;

      const world = yield* prepare(30_000, [], undefined, {
        bundle,
        fleetAdmission: "on",
        fleetCallerThinks: "0",
        watchMail: mail,
      });

      yield* start(world);

      const body = { plan: questionPlan, runId: "invalid-share" };
      const token = yield* bearer(caller, "submitPlan");

      expect(
        yield* postAs(world, "test/body/submitPlan", body, token)
      ).toMatchObject({
        status: 503,
        body: { bodyUsed: false, result: { error: "InvalidFleetCallerShare" } },
      });
      expect((yield* postStored(world, "submitPlan", body)).status).toBe(200);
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
      expect((yield* spec(world, listed)).status).toBe(admittedProbeStatus);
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
  ["unscoped Pi keys", ["pi-724da1d0dc4f134c0747.pi"]],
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
      expect((yield* spec(world, desk)).status).toBe(admittedProbeStatus);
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
      expect((yield* spec(world, rotated)).status).toBe(admittedProbeStatus);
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
      expect((yield* spec(world, caller)).status).toBe(admittedProbeStatus);
      mail.peers.set(rotated.did, rotated.document);
      expect((yield* spec(world, rotated)).status).toBe(admittedProbeStatus);
      expect((yield* spec(world, rotated)).status).toBe(admittedProbeStatus);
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

      expect((yield* spec(world, rotated)).status).toBe(admittedProbeStatus);
      expect(mail.queries).toEqual([
        "rotate/desk",
        caller.did,
        "rotate/desk",
        rotated.did,
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live.each(["egghead.canary-fix.pi", "example.pi-724da1d0dc4f134c0747.pi"])(
  "the Worker admits an unlisted registered caller with the DID label %s",
  (label) =>
    Effect.gen(function* admitNamedCaller() {
      const caller = yield* freshCaller(label);
      const mail = yield* mailboxFixture([caller]);

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);

      const response = yield* spec(world, caller);
      expect(response.status, JSON.stringify(response.body)).toBe(
        admittedProbeStatus
      );
      expect(mail.queries).toContain(caller.did);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "fixture-like callers still get the directory's unregistered and retired refusals",
  () =>
    Effect.gen(function* refusesFixtureLikeCaller() {
      const unregistered = yield* freshCaller("egghead.canary-fix.pi");
      const retired = yield* freshCaller("egghead.canary-fixtures.pi");
      const mail = yield* mailboxFixture([retired]);
      mail.retiredNames.add("egghead/canary-fixtures");

      const world = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "on",
        watchMail: mail,
      });

      yield* start(world);

      expect(yield* spec(world, unregistered)).toMatchObject({
        body: { code: "NotRegistered" },
        status: 401,
      });

      const refusal = yield* spec(world, retired);
      expect(refusal.status).toBe(401);
      expect(refusal.body).toStrictEqual({
        error:
          "the Rat King name is retired. Use a registered fleet identity and retry with a fresh signed request.",
      });

      expect(mail.queries).toEqual([
        "egghead/canary-fix",
        unregistered.did,
        "egghead/canary-fixtures",
      ]);
      expect(mail.mailboxWakes).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);

it.live(
  "the Worker fails closed on unavailable, invalid, unknown and retired peers; unscoped and flag-off requests never look up a peer",
  () =>
    Effect.gen(function* refuses() {
      const retired = yield* freshCaller("example.retired.pi");
      const redirected = yield* freshCaller("example.redirected.pi");
      const unknown = yield* freshCaller("example.unknown.pi");
      const mismatch = yield* freshCaller("example.mismatch.pi");
      const privateKey = yield* freshCaller("example.private.pi");
      const failing = yield* freshCaller("example.lookup-error.pi");
      const timeout = yield* freshCaller("example.timeout.pi");
      const unscoped = yield* freshCaller("pi-deadbeef.pi");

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
      expect((yield* spec(on, unscoped)).status).toBe(401);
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
      expect((yield* spec(on, failing)).status).toBe(admittedProbeStatus);
      expect(mail.queries.slice(count)).toEqual([
        "example/unknown",
        unknown.did,
        "example/lookup-error",
        failing.did,
      ]);
      mail.hangingPeers.delete(timeout.did);
      expect((yield* spec(on, timeout)).status).toBe(admittedProbeStatus);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);
