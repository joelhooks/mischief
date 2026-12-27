import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { base64url, unbase64url } from "@rat-king/mailbox-client/auth";
import { Clock, Effect, FileSystem, Layer, Path, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { build } from "esbuild";

import {
  AuthRefused,
  CachedKeyRejected,
  serviceAuthRefusal,
} from "../src/service-auth.js";
import { RuntimeCallerDocuments } from "../src/static-caller-config.js";
import { openApi as apiRoute, staticRoutes } from "../src/static-routes.js";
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

it("classifies verification failures by phase and error code, not their prose", () => {
  const request = {
    audience: "synthetic",
    authorization: null,
    lxm: "synthetic",
  };

  const failure = {
    error: "AuthRequired",
    message: "signature bytes did not verify",
    status: 401,
  };

  expect(serviceAuthRefusal(request, true, failure)).toBeInstanceOf(
    CachedKeyRejected
  );
  expect(serviceAuthRefusal(request, false, failure)).toBeInstanceOf(
    AuthRefused
  );
});

const P256_ORDER =
  0xff_ff_ff_ff_00_00_00_00_ff_ff_ff_ff_ff_ff_ff_ff_bc_e6_fa_ad_a7_17_9e_84_f3_b9_ca_c2_fc_63_25_51n;

const FAULTS = [
  "valid",
  "replayed",
  "foreign key",
  "unknown caller",
  "listed without key",
  "other audience",
  "bare audience",
  "other capability",
  "expired",
  "issued later",
  "clock a little ahead",
  "lives too long",
  "high S",
  "no token",
  "not a JWT",
] as const;

type Fault = (typeof FAULTS)[number];

const ACCEPTED = new Set<Fault>(["valid", "replayed", "clock a little ahead"]);

const services = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const staticScopeBundle = Effect.gen(function* buildFixture() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const outfile = path.join(dir, "static-scope-worker.js");

  yield* Effect.promise(
    // @effect-diagnostics-next-line asyncFunction:off -- esbuild exposes a Promise API.
    async () =>
      await build({
        bundle: true,
        conditions: ["workerd", "worker", "browser", "import"],
        entryPoints: [
          path.resolve(
            import.meta.dirname,
            "fixtures",
            "static-scope-worker.ts"
          ),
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

const countedPost = (world: Workerd, route: string, caller: Caller) =>
  Effect.gen(function* counted() {
    const authorization = yield* bearer(caller, route);

    return yield* HttpClientRequest.post(
      `http://127.0.0.1:${world.port}/${route}`
    ).pipe(
      HttpClientRequest.setHeader("authorization", authorization),
      HttpClientRequest.bodyJsonUnsafe({ runId: "not-a-real-run" }),
      HttpClient.execute
    );
  });

const scopedCaller = (name: string, lxms: readonly string[]) =>
  freshCaller(name).pipe(
    Effect.map((caller) => ({
      ...caller,
      document: { ...caller.document, mischief: { lxms } },
    }))
  );

const futureLxm = "sh.mschf.mischief.futureRoute";

it.effect(
  "the runtime decoder drops future names but retains an explicit deny-all scope",
  () =>
    Effect.gen(function* scopes() {
      const denied = yield* scopedCaller("denied", [futureLxm]);

      const mixed = yield* scopedCaller("mixed", [
        futureLxm,
        "sh.mschf.mischief.openApi",
      ]);

      const callers = yield* Schema.decodeEffect(RuntimeCallerDocuments)(
        JSON.stringify([denied.document, mixed.document])
      );

      expect(callers.map(({ mischief }) => mischief?.lxms)).toEqual([
        [],
        ["sh.mschf.mischief.openApi"],
      ]);
    })
);

it.live(
  "unknown-only and empty static lists deny every route, including openApi",
  () =>
    Effect.gen(function* deniedLists() {
      const unknown = yield* scopedCaller("unknown-only", [futureLxm]);
      const empty = yield* scopedCaller("empty", []);
      const world = yield* prepare(30_000, [unknown, empty]);
      yield* start(world);

      for (const caller of [unknown, empty]) {
        for (const route of staticRoutes.keys()) {
          const result =
            route === apiRoute.name
              ? yield* getJson(
                  world,
                  apiRoute.path,
                  yield* bearer(caller, route)
                )
              : yield* postStored(world, route, {}, caller);

          expect(result.status, route).toBe(403);
          expect(result.body).toMatchObject({ error: "NotGranted" });
        }
      }
    }).pipe(Effect.scoped, Effect.provide(services))
);

it.live("a future lxm leaves the same caller's known routes intact", () =>
  Effect.gen(function* mixedList() {
    const reader = yield* scopedCaller("mixed", [
      futureLxm,
      "sh.mschf.mischief.openApi",
    ]);

    const world = yield* prepare(30_000, [reader]);
    yield* start(world);

    const api = yield* getJson(
      world,
      apiRoute.path,
      yield* bearer(reader, apiRoute.name)
    );

    expect(api.status).toBe(200);
    const denied = yield* postStored(world, "inspectRun", {}, reader);
    expect(denied).toMatchObject({
      status: 403,
      body: { error: "NotGranted" },
    });
    const unknown = yield* postStored(world, "futureRoute", {}, reader);
    expect(unknown).toMatchObject({
      status: 404,
      body: { error: "UnknownCapability" },
    });
  }).pipe(Effect.scoped, Effect.provide(services))
);

it.live("a future lxm leaves an unscoped caller's routes intact", () =>
  Effect.gen(function* unrestricted() {
    const scoped = yield* scopedCaller("future", [futureLxm]);
    const world = yield* prepare(30_000, [scoped]);
    yield* start(world);

    const api = yield* getJson(
      world,
      apiRoute.path,
      yield* bearer(world.driver, apiRoute.name)
    );

    expect(api.status).toBe(200);

    const submitted = yield* postStored(world, "submitPlan", {
      plan: thinkPlan,
      runId: "unscoped",
    });

    expect(submitted.status).toBe(200);
  }).pipe(Effect.scoped, Effect.provide(services))
);

it.live.each([
  "broken JSON",
  "string",
  "non-string element",
  "broken document",
] as const)(
  "a malformed static caller setting (%s) still fails closed for all callers",
  (fault) =>
    Effect.gen(function* malformed() {
      const other = yield* freshCaller("other");

      const world = yield* prepare(30_000, [other], undefined, {
        callerConfig: (documents) => {
          if (fault === "broken JSON") {
            return JSON.stringify(documents).slice(0, -1);
          }

          const invalid =
            fault === "broken document"
              ? { id: 123 }
              : {
                  ...other.document,
                  mischief: {
                    lxms: fault === "string" ? futureLxm : [futureLxm, 1],
                  },
                };

          return JSON.stringify([documents[0], invalid]);
        },
      });

      yield* start(world);

      for (const caller of [world.driver, other]) {
        const api = yield* getJson(
          world,
          apiRoute.path,
          yield* bearer(caller, apiRoute.name)
        );

        expect(api.status).toBe(503);
      }
    }).pipe(Effect.scoped, Effect.provide(services))
);

it.live(
  "static caller grants admit exactly their listed routes without calling PlanRun on refusal",
  () =>
    Effect.gen(function* scope() {
      const operator = yield* freshCaller("operator");

      const scoped = {
        ...operator,
        document: {
          ...operator.document,
          mischief: { lxms: ["sh.mschf.mischief.inspectDeskWake"] },
        },
      };

      const reader = yield* freshCaller("scoped-reader");

      const scopedReader = {
        ...reader,
        document: {
          ...reader.document,
          mischief: {
            lxms: ["sh.mschf.mischief.submitPlan", "sh.mschf.mischief.openApi"],
          },
        },
      };

      const bundle = yield* staticScopeBundle;

      const world = yield* prepare(30_000, [scoped, scopedReader], undefined, {
        bundle,
        deskWakeSender: operator.did,
        fleetAdmission: "off",
      });

      yield* start(world);

      const wake = yield* postStored(
        world,
        "inspectDeskWake",
        { name: "sample/desk" },
        operator
      );

      expect(wake.status, JSON.stringify(wake.body)).toBe(200);

      for (const route of ["submitPlan", "spawnPeon"]) {
        const response = yield* countedPost(world, route, operator);

        expect(response.headers["x-test-plan-run-calls"]).toBe("0");
        expect(response.status).toBe(403);
        expect(yield* response.json).toMatchObject({ error: "NotGranted" });
      }

      for (const route of ["planRun", "unknownCapability"]) {
        const response = yield* countedPost(world, route, operator);

        expect(response.headers["x-test-plan-run-calls"]).toBe("0");
        expect(response.status).toBe(404);
        expect(yield* response.json).toMatchObject({
          error: "UnknownCapability",
        });
      }

      const operatorOpenApi = yield* bearer(operator, "openApi");

      expect(
        yield* getJson(world, "/openapi.json", operatorOpenApi)
      ).toMatchObject({
        body: { error: "NotGranted" },
        status: 403,
      });

      const readerOpenApi = yield* bearer(reader, "openApi");

      expect(
        (yield* getJson(world, "/openapi.json", readerOpenApi)).status
      ).toBe(200);

      const submitted = yield* postStored(
        world,
        "submitPlan",
        { plan: thinkPlan, runId: "scoped" },
        reader
      );

      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);

      const denied = yield* countedPost(world, "inspectRun", reader);

      expect(denied.headers["x-test-plan-run-calls"]).toBe("0");
      expect(denied.status).toBe(403);
      expect(yield* denied.json).toMatchObject({ error: "NotGranted" });

      const openApi = yield* bearer(world.driver, "openApi");

      expect((yield* getJson(world, "/openapi.json", openApi)).status).toBe(
        200
      );

      const ordinary = yield* countedPost(world, "inspectRun", world.driver);

      expect(ordinary.headers["x-test-plan-run-calls"]).toBe("2");
    }).pipe(Effect.scoped, Effect.provide(services))
);

const highS = (authorization: string) => {
  const [header = "", claims = "", signature = ""] = authorization
    .replace("Bearer ", "")
    .split(".");

  const bytes = unbase64url(signature);

  const s = BigInt(
    `0x${Array.from(bytes.subarray(32), (byte) => byte.toString(16).padStart(2, "0")).join("")}`
  );

  const flipped = (P256_ORDER - s).toString(16).padStart(64, "0");

  const high = Uint8Array.from([
    ...bytes.subarray(0, 32),
    ...(flipped.match(/../gu) ?? []).map((pair) => Number.parseInt(pair, 16)),
  ]);

  return `Bearer ${header}.${claims}.${base64url(high)}`;
};

interface Cast {
  readonly alice: Caller;
  readonly carol: Caller;
  readonly mallory: Caller;
}

const AUTHORIZATIONS: Record<
  Fault,
  (cast: Cast, now: number) => Effect.Effect<string>
> = {
  "bare audience": ({ alice }) =>
    bearer(alice, "inspectRun", { aud: MISCHIEF_DID }),
  "clock a little ahead": ({ alice }, now) =>
    bearer(alice, "inspectRun", { exp: now + 34, iat: now + 4 }),
  expired: ({ alice }, now) =>
    bearer(alice, "inspectRun", { exp: now - 1, iat: now - 31 }),
  "foreign key": ({ alice, mallory }) =>
    bearer({ ...alice, key: mallory.key }, "inspectRun"),
  "high S": ({ alice }) => bearer(alice, "inspectRun").pipe(Effect.map(highS)),
  "issued later": ({ alice }, now) =>
    bearer(alice, "inspectRun", { exp: now + 37, iat: now + 7 }),
  "listed without key": ({ carol }) => bearer(carol, "inspectRun"),
  "lives too long": ({ alice }, now) =>
    bearer(alice, "inspectRun", { exp: now + 61, iat: now }),
  "no token": () => Effect.succeed(""),
  "not a JWT": () => Effect.succeed("Bearer not-a-token"),
  "other audience": ({ alice }) =>
    bearer(alice, "inspectRun", {
      aud: "did:web:other.ratking-fleet.invalid#mischief",
    }),
  "other capability": ({ alice }) =>
    bearer(alice, "inspectRun", { lxm: "sh.mschf.mischief.submitPlan" }),
  replayed: ({ alice }) => bearer(alice, "inspectRun"),
  "unknown caller": ({ mallory }) => bearer(mallory, "inspectRun"),
  valid: ({ alice }) => bearer(alice, "inspectRun"),
};

const inspect = (world: Workerd, authorization: string) =>
  postAs(world, "inspectRun", { runId: "line" }, authorization).pipe(
    Effect.map(({ status }) => status)
  );

it.live.prop(
  "the Worker serves a Rat King service token once, from a listed caller, signed by its key in low-S form, for this host and this capability, inside its window",
  {
    faults: Arbitrary.schema(
      Schema.Array(Schema.Literals(FAULTS)).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(6)
      )
    ),
  },
  ({ faults }) =>
    Effect.gen(function* property() {
      const alice = yield* freshCaller("alice");
      const mallory = yield* freshCaller("mallory");
      const carol = yield* freshCaller("carol");

      const world = yield* prepare(30_000, [
        alice,
        { ...carol, document: { ...carol.document, authentication: [] } },
      ]);

      yield* start(world);

      for (const fault of faults) {
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

        const authorization = yield* AUTHORIZATIONS[fault](
          { alice, carol, mallory },
          now
        );

        const first = yield* inspect(world, authorization);

        if (ACCEPTED.has(fault)) {
          expect(first).not.toBe(401);
        } else {
          expect([fault, first]).toStrictEqual([fault, 401]);
        }

        if (fault === "replayed") {
          expect(yield* inspect(world, authorization)).toBe(401);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  { arbitrary: { runs: 8 }, timeout: 180_000 }
);

it.live(
  "a caller within the clock tolerance is served, and an unlisted caller is directed to the operator",
  () =>
    Effect.gen(function* skew() {
      const alice = yield* freshCaller("alice");
      const mallory = yield* freshCaller("mallory");
      const carol = yield* freshCaller("carol");
      const world = yield* prepare(30_000, [alice]);

      yield* start(world);

      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const cast = { alice, carol, mallory };

      const ahead = yield* inspect(
        world,
        yield* AUTHORIZATIONS["clock a little ahead"](cast, now)
      );

      const later = yield* inspect(
        world,
        yield* AUTHORIZATIONS["issued later"](cast, now)
      );

      expect(ahead).not.toBe(401);

      expect(later).toBe(401);

      const unlisted = yield* postAs(
        world,
        "inspectRun",
        { runId: "line" },
        yield* AUTHORIZATIONS["unknown caller"](cast, now)
      );

      expect(unlisted.status).toBe(401);

      const { error } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ error: Schema.String })
      )(unlisted.body);

      expect(error).toContain(
        "ask the Mischief operator to add your DID document."
      );
      expect(error).not.toContain("pi-durable/desk");
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "a token is served once: the same token again is refused",
  () =>
    Effect.gen(function* replay() {
      const alice = yield* freshCaller("alice");
      const world = yield* prepare(30_000, [alice]);

      yield* start(world);

      const authorization = yield* bearer(alice, "inspectRun");

      expect(yield* inspect(world, authorization)).not.toBe(401);

      expect(yield* inspect(world, authorization)).toBe(401);
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

const PlanSchema = Schema.Struct({
  plan: Schema.Struct({ id: Schema.String }),
});

const thinkPlan = {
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
  goal: "Think once",
  id: "alices-plan",
  machine: {
    id: "alices-plan",
    initial: "think",
    states: {
      done: { type: "final" },
      think: {
        meta: { step: { kind: "think", prompt: "think", writes: "thought" } },
        on: { done: { target: "done" } },
      },
    },
  },
};

it.live(
  "one caller's run is invisible to another caller under the same run id, and each caller can run its own",
  () =>
    Effect.gen(function* desks() {
      const alice = yield* freshCaller("alice");
      const bob = yield* freshCaller("bob");
      const world = yield* prepare(30_000, [alice, bob]);

      yield* start(world);

      const submitted = yield* post(
        world,
        "submitPlan",
        { plan: thinkPlan, runId: "shared" },
        alice
      );

      expect(submitted.status).toBe(200);

      const own = yield* post(world, "readRun", { runId: "shared" }, alice);

      const read = yield* Schema.decodeUnknownEffect(PlanSchema)(own.body);

      expect(read.plan.id).toBe("alices-plan");

      const other = yield* post(world, "readRun", { runId: "shared" }, bob);

      expect(other.status).not.toBe(200);

      expect(JSON.stringify(other.body)).not.toContain("alices-plan");

      const bobs = yield* post(
        world,
        "submitPlan",
        {
          plan: {
            ...thinkPlan,
            id: "bobs-plan",
            machine: { ...thinkPlan.machine, id: "bobs-plan" },
          },
          runId: "shared",
        },
        bob
      );

      expect(bobs.status).toBe(200);
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);
