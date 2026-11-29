// @effect-diagnostics-next-line nodeBuiltinImport:off -- A loopback Rat King fixture must hold a raw response open to exercise cancellation.
import { createServer } from "node:http";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  authenticateClaims,
  ReplayAuthority,
  staticResolver,
} from "@rat-king/mailbox-client/auth";
import { Clock, Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import { GET_PEER, RESOLVE_NAME } from "../src/fleet-peer.js";
import {
  bearer,
  freshCaller,
  getJson,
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

      if (did === "did:web:lookup-error.ratking-fleet.invalid") {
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
      const mail = yield* mailboxFixture([desk, worker, bare]);

      const world = yield* prepare(30_000, [listed], undefined, {
        fleetAdmission: "on",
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

      const [wrongKey, ...accepted] = yield* Effect.all(
        [
          spec(world, { ...desk, key: worker.key }),
          ...Array.from({ length: 6 }, () => spec(world, desk)),
        ],
        { concurrency: "unbounded" }
      );

      expect(
        wrongKey?.status,
        JSON.stringify([wrongKey?.body, mail.queries])
      ).toBe(401);
      expect(accepted.map(({ status }) => status)).toEqual([
        200, 200, 200, 200, 200, 200,
      ]);
      expect((yield* spec(world, bare)).status).toBe(200);
      expect((yield* postStored(world, "armWatch", own, desk)).status).toBe(
        200
      );
      expect(
        (yield* postStored(
          world,
          "armWatch",
          { ...watch, notify: { cc: [], to: ["example/worker"] } },
          desk
        )).body
      ).toMatchObject({ code: "NotGranted" });
      expect((yield* postStored(world, "armWatch", own, worker)).status).toBe(
        403
      );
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
      ]);
      yield* mail.verifyTokens;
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
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000
);
