// @effect-diagnostics-next-line nodeBuiltinImport:off -- A loopback Rat King fixture must hold a raw response open to exercise cancellation.
import { createServer } from "node:http";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { UnknownRun } from "@mischief/core";
import {
  authenticateClaims,
  ReplayAuthority,
  staticResolver,
} from "@rat-king/mailbox-client/auth";
import { Clock, Effect, FileSystem, Layer, Path, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { build } from "esbuild";

import { GET_PEER, RESOLVE_NAME } from "../src/fleet-peer.js";
import { OBJECT_HEADER } from "../src/postbox-mail.js";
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

    const authorizations: {
      readonly authorization: string | null;
      readonly nsid: string;
    }[] = [];

    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      response.setHeader("content-type", "application/json");
      const nsid = url.pathname.slice("/xrpc/".length);
      const name = url.searchParams.get("name") ?? "";
      const did = url.searchParams.get("did");

      if (nsid === GET_PEER || nsid === RESOLVE_NAME) {
        authorizations.push({
          authorization: request.headers.authorization ?? null,
          nsid,
        });
      }

      if (nsid === RESOLVE_NAME) {
        queries.push(name);

        if (name === "retired") {
          response.writeHead(410).end(JSON.stringify({ error: "Retired" }));

          return;
        }

        if (name === "redirected") {
          response.end(
            JSON.stringify({
              chain: [name, "other"],
              did: "did:web:other.ratking-fleet.invalid",
              name: "other",
            })
          );

          return;
        }

        const host = name.replace("/", ".");
        response.end(
          JSON.stringify({
            chain: [name],
            did: `did:web:${host}${name.includes("/") ? ".pi" : ""}.ratking-fleet.invalid`,
            name,
          })
        );

        return;
      }

      if (nsid !== GET_PEER) {
        response.writeHead(404).end("{}");

        return;
      }

      queries.push(did ?? "");

      const document = documents.find(
        (candidate) => candidate.did === did
      )?.document;

      if (did === "did:web:timeout.ratking-fleet.invalid") {
        return;
      }

      if (
        did === "did:web:lookup-error.ratking-fleet.invalid" &&
        queries.filter((entry) => entry === did).length === 1
      ) {
        response.writeHead(502).end("{}");

        return;
      }

      if (document === undefined) {
        response
          .writeHead(404)
          .end(JSON.stringify({ error: "DocumentNotFound" }));

        return;
      }

      if (did === "did:web:mismatch.ratking-fleet.invalid") {
        response.end(
          JSON.stringify({ document: { ...document, id: own.did } })
        );

        return;
      }

      if (did === "did:web:private.ratking-fleet.invalid") {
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

      response.end(JSON.stringify({ document }));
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

    return { identity, port, queries, verifyTokens };
  });

const spec = (world: Workerd, caller: Caller) =>
  bearer(caller, "openApi").pipe(
    Effect.flatMap((authorization) =>
      getJson(world, "/openapi.json", authorization)
    )
  );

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

      const mail = yield* mailboxFixture([
        desk,
        worker,
        bare,
        bareDeskSuffix,
        underscore,
        switchboard,
      ]);

      const world = yield* prepare(30_000, [listed], undefined, {
        fleetAdmission: "on",
        fleetDefaults: "",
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
      expect((yield* spec(world, forged)).status).toBe(401);
      expect(mail.queries).toEqual([
        "example/ops-desk2",
        desk.did,
        "example/ops-desk2",
        desk.did,
      ]);
      mail.queries.length = 0;

      const accepted = yield* Effect.all(
        Array.from({ length: 6 }, () => spec(world, desk)),
        { concurrency: "unbounded" }
      );

      expect(accepted.map(({ status }) => status)).toEqual([
        200, 200, 200, 200, 200, 200,
      ]);
      expect((yield* spec(world, bare)).status).toBe(200);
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

      for (const caller of [worker, bareDeskSuffix, underscore]) {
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
          { escalateTo: "example/worker" },
          desk
        );

        expect(response.status).toBe(403);
        expect(JSON.stringify(response.body)).toContain("outside caller");
      }

      expect(mail.queries).toEqual([
        "example/ops-desk2",
        desk.did,
        "reserved-test",
        bare.did,
        "example/worker",
        worker.did,
        "worker-desk",
        bareDeskSuffix.did,
        "example/ops_team-desk",
        underscore.did,
      ]);
      yield* mail.verifyTokens;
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
  "the Worker fails closed on unavailable, invalid, unknown and retired peers; ephemeral and flag-off requests never look up a peer",
  () =>
    Effect.gen(function* refuses() {
      const retired = yield* freshCaller("retired");
      const redirected = yield* freshCaller("redirected");
      const unknown = yield* freshCaller("unknown");
      const mismatch = yield* freshCaller("mismatch");
      const privateKey = yield* freshCaller("private");
      const failing = yield* freshCaller("lookup-error");
      const timeout = yield* freshCaller("timeout");
      const probe = yield* freshCaller("example.probe-desk.pi");
      const session = yield* freshCaller("pi-deadbeef.pi");

      const mail = yield* mailboxFixture([
        retired,
        failing,
        redirected,
        mismatch,
        privateKey,
      ]);

      const off = yield* prepare(30_000, [], undefined, {
        fleetAdmission: "off",
        watchMail: mail,
      });

      const on = yield* prepare(30_000, [], undefined, {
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
        [mismatch, 401, "does not match"],
        [privateKey, 401, "private members"],
        [failing, 503, "lookup failed"],
        [timeout, 503, "timed out"],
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
      const count = mail.queries.length;
      expect((yield* spec(on, unknown)).status).toBe(401);
      expect(mail.queries).toHaveLength(count);
      expect((yield* spec(on, failing)).status).toBe(200);
      expect(mail.queries.slice(count)).toEqual(["lookup-error", failing.did]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);
