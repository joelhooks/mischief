import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  Path,
  Result,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";

import armVector from "../../worker/test/fixtures/peer-lookup-arm-v1.json" with { type: "json" };
import { buildWorker, INSTANCE } from "../celld-build.ts";
import type { BuildInput } from "../celld-build.ts";

const buildInput: BuildInput = {
  callers: "[]",
  commit: "0123456",
  did: "did:web:mischief.example.invalid",
  judge: "shadow",
  mailbox: {
    did: "did:web:mailbox.example.invalid",
    url: "http://mailbox.example.invalid",
  },
  thinker: { model: "faux" },
  version: "0.1.0",
};

const previousBindings = [
  { class_name: "PlanRun", name: "PLAN_RUN" },
  { class_name: "ServiceTokenLedger", name: "SERVICE_TOKENS" },
  { class_name: "Postbox", name: "POSTBOX" },
  { class_name: "Schedule", name: "SCHEDULE" },
  { class_name: "CallerThinks", name: "CALLER_THINKS" },
  { class_name: "Peon", name: "PEON" },
  { class_name: "PeonTemplates", name: "PEON_TEMPLATES" },
];

const previousMigrations = [
  { new_sqlite_classes: ["PlanRun", "ServiceTokenLedger"], tag: "v1" },
  { new_sqlite_classes: ["Postbox"], tag: "v2" },
  { new_sqlite_classes: ["Schedule"], tag: "v3" },
  { new_sqlite_classes: ["CallerThinks"], tag: "v4" },
  { new_sqlite_classes: ["Peon", "PeonTemplates"], tag: "v5-peons" },
];

const bindingsWithWatch = [
  ...previousBindings,
  { class_name: "WatchObject", name: "WATCH" },
  { class_name: "FleetDirectory", name: "FLEET_DIRECTORY" },
];

const migrationsWithWatch = [
  ...previousMigrations,
  { new_sqlite_classes: ["WatchObject"], tag: "v7-watch" },
  { new_sqlite_classes: ["FleetDirectory"], tag: "v8-fleet-directory" },
];

const ConfigurationSchema = Schema.fromJsonString(
  Schema.Struct({
    durable_objects: Schema.Struct({
      bindings: Schema.Array(
        Schema.Struct({ class_name: Schema.String, name: Schema.String })
      ),
    }),
    main: Schema.String,
    migrations: Schema.Array(
      Schema.Struct({
        new_sqlite_classes: Schema.Array(Schema.String),
        tag: Schema.String,
      })
    ),
    name: Schema.String,
    vars: Schema.Record(Schema.String, Schema.String),
  })
);

const decodeConfiguration = Schema.decodeEffect(ConfigurationSchema);

it.effect(
  "the celld deployment builds the PlanRun worker with a SQLite class, plain vars only, and no node: imports",
  () =>
    Effect.gen(function* built() {
      const prepared = yield* buildWorker(buildInput);

      const configuration = yield* decodeConfiguration(prepared.configuration);

      expect(configuration.name).toBe(INSTANCE);
      expect(configuration.durable_objects.bindings).toEqual(bindingsWithWatch);
      expect(configuration.migrations).toEqual(migrationsWithWatch);
      expect(configuration.vars.MISCHIEF_PEON_BOXES).toBe("off");
      expect(configuration.vars.MISCHIEF_FLEET_ADMISSION).toBe("off");
      expect(configuration.vars.MISCHIEF_LISTED_SCAN).toBe("off");
      expect(Object.keys(configuration.vars).toSorted()).toEqual([
        "MISCHIEF_ADMISSION_RESERVED_NAMES",
        "MISCHIEF_CALLERS",
        "MISCHIEF_CALLER_THINKS",
        "MISCHIEF_DID",
        "MISCHIEF_FLEET_ADMISSION",
        "MISCHIEF_FLEET_CALLER_THINKS",
        "MISCHIEF_FLEET_DEFAULTS",
        "MISCHIEF_GUARD_MS",
        "MISCHIEF_HOLD_ALARM_TO",
        "MISCHIEF_JUDGE",
        "MISCHIEF_LISTED_SCAN",
        "MISCHIEF_MAILBOX_DID",
        "MISCHIEF_MAILBOX_URL",
        "MISCHIEF_MAIL_REACH",
        "MISCHIEF_MODEL",
        "MISCHIEF_PEON_BOXES",
        "MISCHIEF_PEON_GRANTS",
        "MISCHIEF_THINK_CONCURRENCY",
      ]);
      expect(configuration.vars.MISCHIEF_THINK_CONCURRENCY).toBe("16");
      expect(configuration.vars.MISCHIEF_CALLER_THINKS).toBe("40");
      expect(configuration.vars.MISCHIEF_FLEET_CALLER_THINKS).toBe("8");
      expect(prepared.bundle).toMatch(/export \{[^}]*\bCallerThinks\b/u);
      expect(prepared.bundle).toMatch(/export \{[^}]*\bPlanRun\b/u);
      expect(prepared.bundle).toMatch(/export \{[^}]*\bServiceTokenLedger\b/u);
      expect(prepared.bundle).toMatch(/export \{[^}]*\bPostbox\b/u);
      expect(prepared.bundle).toMatch(/export \{[^}]*\bSchedule\b/u);
      expect(prepared.bundle).toMatch(/export \{[^}]*\bPeon\b/u);
      expect(prepared.bundle).toMatch(/export \{[^}]*\bPeonTemplates\b/u);
      expect(prepared.bundle).toMatch(/export \{[^}]*\bWatchObject\b/u);
      expect(prepared.bundle).not.toMatch(/from "node:/u);
    }).pipe(Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "an explicit opt-in emits the requested fleet defaults with the same directory migration",
  () =>
    Effect.gen(function* enabled() {
      const defaults = '{"everyone":["inspectRun"],"desks":["abortRun"]}';

      const reserved = "example/control,example/alias";

      const provider = ConfigProvider.fromEnvRecord({
        MISCHIEF_ADMISSION_RESERVED_NAMES: reserved,
        MISCHIEF_FLEET_ADMISSION: "on",
        MISCHIEF_FLEET_DEFAULTS: defaults,
        MISCHIEF_LISTED_SCAN: "log",
        MISCHIEF_LISTED_SCAN_UNTIL: "1970-01-02T00:00:00Z",
      });

      const prepared = yield* buildWorker(buildInput).pipe(
        Effect.provide(ConfigProvider.layer(provider))
      );

      const configuration = yield* decodeConfiguration(prepared.configuration);
      expect(configuration.vars.MISCHIEF_FLEET_ADMISSION).toBe("on");
      expect(configuration.vars.MISCHIEF_LISTED_SCAN).toBe("log");
      expect(configuration.vars.MISCHIEF_LISTED_SCAN_UNTIL).toBe(
        "1970-01-02T00:00:00Z"
      );
      expect(configuration.vars.MISCHIEF_FLEET_DEFAULTS).toBe(defaults);
      expect(configuration.vars.MISCHIEF_ADMISSION_RESERVED_NAMES).toBe(
        reserved
      );
      expect(configuration.durable_objects.bindings).toEqual(bindingsWithWatch);
      expect(configuration.migrations).toEqual(migrationsWithWatch);
      expect(prepared.bundle).toMatch(/export \{[^}]*\bFleetDirectory\b/u);
    }).pipe(Effect.provide(NodeServices.layer)),
  60_000
);

const LOOKUP_OPERATOR_DID = "did:web:operator.ratking-fleet.invalid";

const operatorKey = `${LOOKUP_OPERATOR_DID}#atproto`;

const operatorDocument = {
  authentication: [operatorKey],
  id: LOOKUP_OPERATOR_DID,
  keyAgreement: [],
  verificationMethod: [
    {
      controller: LOOKUP_OPERATOR_DID,
      id: operatorKey,
      publicKeyJwk: armVector.publicKey,
    },
  ],
};

const proofBindings = {
  MISCHIEF_ARM_OPERATOR: LOOKUP_OPERATOR_DID,
  MISCHIEF_LOOKUP_ISSUER_COMMIT: "7fa9fd36e50c4f7a69a91f848535ce9d4244e313",
  MISCHIEF_LOOKUP_OPERATOR_DOCUMENT: JSON.stringify(operatorDocument),
};

const renderWith = (config: Record<string, string>, input = buildInput) =>
  buildWorker(input).pipe(
    Effect.provide([
      ConfigProvider.layer(ConfigProvider.fromEnvRecord(config)),
      NodeServices.layer,
    ])
  );

it.effect(
  "keeps the pinned public configuration byte-identical when off and emits only two nonsecret research vars on",
  () =>
    Effect.gen(function* researchConfig() {
      const sentinel = "fixture-credential-never-stage-this";
      const proxy = "http://127.0.0.1:31890/research";
      const ordinary = yield* renderWith({});

      const off = yield* renderWith({
        MISCHIEF_PEON_TOOLS: "off",
        MISCHIEF_RESEARCH_PROXY_URL: "invalid-ignored-when-off",
        MISCHIEF_BRAVE_KEY: sentinel,
      });

      const on = yield* renderWith({
        MISCHIEF_PEON_TOOLS: "on",
        MISCHIEF_RESEARCH_PROXY_URL: proxy,
        MISCHIEF_BRAVE_KEY: sentinel,
      });

      const without = yield* decodeConfiguration(off.configuration);
      const withResearch = yield* decodeConfiguration(on.configuration);

      const offDigest = yield* Digest.Digest.use((crypto) =>
        crypto.digestHex(
          Digest.sha256,
          new TextEncoder().encode(off.configuration)
        )
      ).pipe(Effect.provide(Digest.layerWebCrypto));

      expect(offDigest).toBe(
        "28abe35e746c83fc1ecbf332ab633eb6a7662a67b97be79fe500eaa47828462c"
      );
      expect(off.configuration).toBe(ordinary.configuration);
      expect(off.bundle).toBe(ordinary.bundle);
      expect(on.bundle).toBe(off.bundle);
      expect(withResearch).toEqual({
        ...without,
        vars: {
          ...without.vars,
          MISCHIEF_PEON_TOOLS: "on",
          MISCHIEF_RESEARCH_PROXY_URL: proxy,
        },
      });
      expect(on.configuration).not.toContain("MISCHIEF_BRAVE_KEY");
      expect(on.configuration).not.toContain(sentinel);
      expect(on.bundle).not.toContain(sentinel);
    }),
  60_000
);

it.effect.each([
  undefined,
  "http://other.example/research",
  "http://127.0.0.1:31890/research?extra",
])(
  "refuses to build with research on and a missing or noncanonical proxy (%s)",
  (endpoint) =>
    Effect.gen(function* badResearchConfig() {
      const exit = yield* Effect.exit(
        renderWith({
          MISCHIEF_PEON_TOOLS: "on",
          MISCHIEF_RESEARCH_PROXY_URL: endpoint ?? "",
        })
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(
        String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "")
      ).toContain("Set MISCHIEF_RESEARCH_PROXY_URL=");
    })
);

it.effect(
  "the proof adds only the dedicated evidence bindings and preserves an off render byte for byte when unset",
  () =>
    Effect.gen(function* proof() {
      const ordinary = yield* renderWith({});

      const schemaDefaults = yield* renderWith({
        MISCHIEF_ARM_OPERATOR: "",
        MISCHIEF_LOOKUP_ISSUER_COMMIT: "",
        MISCHIEF_LOOKUP_OPERATOR_DOCUMENT: "",
      });

      expect(schemaDefaults.configuration).toBe(ordinary.configuration);
      expect(schemaDefaults.bundle).toBe(ordinary.bundle);

      const proofRender = yield* renderWith(proofBindings);
      const baseline = yield* decodeConfiguration(ordinary.configuration);
      const actual = yield* decodeConfiguration(proofRender.configuration);
      expect(proofRender.bundle).toBe(ordinary.bundle);
      const renderedDocument = actual.vars.MISCHIEF_LOOKUP_OPERATOR_DOCUMENT;
      expect(
        yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Unknown)
        )(renderedDocument)
      ).toEqual(operatorDocument);
      expect(actual).toEqual({
        ...baseline,
        vars: {
          ...baseline.vars,
          ...proofBindings,
          MISCHIEF_LOOKUP_OPERATOR_DOCUMENT: renderedDocument,
        },
      });
      expect(actual.vars.MISCHIEF_FLEET_ADMISSION).toBe("off");
      expect(actual.vars.MISCHIEF_CALLERS).toBe("[]");
      expect(actual.vars.MISCHIEF_MAIL_REACH).toBe("{}");
      expect(actual.vars.MISCHIEF_PEON_GRANTS).toBe("{}");
    }),
  60_000
);

const proofKeys = Object.keys(proofBindings);

const bindingPairs = Object.entries(proofBindings);

it.effect.each(proofKeys)("refuses a partial proof without %s", (missing) =>
  Effect.gen(function* partial() {
    const result = yield* renderWith(
      Object.fromEntries(bindingPairs.filter(([key]) => key !== missing))
    ).pipe(Effect.result);

    expect(Result.isFailure(result)).toBe(true);

    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("LookupEvidenceConfigRefused");
      expect(result.failure).toHaveProperty(
        "reason",
        "Set all three lookup evidence bindings together, or leave all three unset."
      );
    }
  })
);

const invalidBindings: readonly (readonly [
  string,
  Partial<typeof proofBindings>,
])[] = [
  ["short commit", { MISCHIEF_LOOKUP_ISSUER_COMMIT: "7fa9fd3" }],
  [
    "other operator",
    { MISCHIEF_ARM_OPERATOR: "did:web:unrelated.example.invalid" },
  ],
  [
    "wrong document",
    {
      MISCHIEF_LOOKUP_OPERATOR_DOCUMENT: JSON.stringify({
        ...operatorDocument,
        id: "did:web:unrelated.example.invalid",
      }),
    },
  ],
  [
    "private document",
    {
      MISCHIEF_LOOKUP_OPERATOR_DOCUMENT: JSON.stringify({
        ...operatorDocument,
        verificationMethod: operatorDocument.verificationMethod.map(
          (method) => ({
            ...method,
            publicKeyJwk: {
              ...method.publicKeyJwk,
              d: "synthetic-must-not-leak",
            },
          })
        ),
      }),
    },
  ],
  [
    "unusable key",
    {
      MISCHIEF_LOOKUP_OPERATOR_DOCUMENT: JSON.stringify({
        ...operatorDocument,
        verificationMethod: operatorDocument.verificationMethod.map(
          (method) => ({
            ...method,
            publicKeyJwk: { ...method.publicKeyJwk, x: "not-a-point" },
          })
        ),
      }),
    },
  ],
];

it.effect.each(invalidBindings)(
  "refuses %s without echoing document bytes",
  ([, overrides]) =>
    Effect.gen(function* refusedBinding() {
      const result = yield* renderWith({ ...proofBindings, ...overrides }).pipe(
        Effect.result
      );

      expect(Result.isFailure(result)).toBe(true);

      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("LookupEvidenceConfigRefused");
        expect(JSON.stringify(result.failure)).not.toContain(
          "synthetic-must-not-leak"
        );
      }
    })
);

const overlaps: readonly (readonly [string, Partial<BuildInput>])[] = [
  ["callers", { callers: JSON.stringify([operatorDocument]) }],
  [
    "peon grants",
    { peonGrants: JSON.stringify({ [LOOKUP_OPERATOR_DID]: ["armWatch"] }) },
  ],
  [
    "mail grants",
    { mailReach: JSON.stringify({ [LOOKUP_OPERATOR_DID]: ["example/desk"] }) },
  ],
  ["desk wake", { deskWakeSender: LOOKUP_OPERATOR_DID }],
];

it.effect.each(overlaps)(
  "refuses proof bindings when the operator is in %s",
  ([, input]) =>
    Effect.gen(function* overlap() {
      const result = yield* renderWith(proofBindings, {
        ...buildInput,
        ...input,
      }).pipe(Effect.result);

      expect(Result.isFailure(result)).toBe(true);

      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("LookupEvidenceConfigRefused");
        expect(result.failure).toHaveProperty(
          "reason",
          "Keep the lookup operator out of ordinary callers, peon grants, mail grants and desk-wake authority."
        );
      }
    })
);

it.effect(
  "a custom consumer entry builds for workerd without changing bindings, migrations or default flags",
  () =>
    Effect.gen(function* customEntry() {
      const path = yield* Path.Path;

      const prepared = yield* buildWorker({
        ...buildInput,
        entry: path.resolve(
          import.meta.dirname,
          "../../worker/test/fixtures/call-worker.ts"
        ),
      });

      const configuration = yield* decodeConfiguration(prepared.configuration);

      expect(configuration.durable_objects.bindings).toEqual(bindingsWithWatch);
      expect(configuration.migrations).toEqual(migrationsWithWatch);
      expect(configuration.vars.MISCHIEF_STEP_KINDS).toBeUndefined();
      expect(configuration.vars.MISCHIEF_CALL_CONCURRENCY).toBeUndefined();
      expect(prepared.bundle).toContain("count-refs");
      expect(prepared.bundle).not.toMatch(/from "node:/u);
    }).pipe(Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "desk wake keeps its existing binding and migration before the watch additions",
  () =>
    Effect.gen(function* deskWake() {
      const prepared = yield* buildWorker({
        ...buildInput,
        deskWakeSender: "did:web:operator.example.invalid",
      });

      const configuration = yield* decodeConfiguration(prepared.configuration);

      expect(configuration.durable_objects.bindings).toEqual([
        ...previousBindings,
        { class_name: "DeskWaker", name: "DESK_WAKER" },
        { class_name: "WatchObject", name: "WATCH" },
        { class_name: "FleetDirectory", name: "FLEET_DIRECTORY" },
      ]);
      expect(configuration.migrations).toEqual([
        ...previousMigrations,
        { new_sqlite_classes: ["DeskWaker"], tag: "v6-desk-waker" },
        { new_sqlite_classes: ["WatchObject"], tag: "v7-watch" },
        { new_sqlite_classes: ["FleetDirectory"], tag: "v8-fleet-directory" },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  60_000
);

it.effect("refuses malformed watch host lists before building", () =>
  Effect.forEach(
    [
      "169.254.169.254",
      "127.0.0.1",
      "10.0.0.1",
      "localhost",
      "",
      "*.example.invalid",
      "https://example.invalid",
      "example.invalid:443",
      "example.invalid/path",
      "Example.invalid",
      "one.invalid,,two.invalid",
      "one.invalid, two.invalid",
      "-example.invalid",
      "example..invalid",
      "example.invalid\n",
    ],
    (watchHttpHosts) =>
      Effect.gen(function* refused() {
        const result = yield* buildWorker({
          ...buildInput,
          watchHttpHosts,
        }).pipe(Effect.exit);

        expect(Exit.isFailure(result), watchHttpHosts).toBe(true);

        if (Exit.isFailure(result)) {
          expect(Cause.pretty(result.cause)).toContain(
            "Set MISCHIEF_WATCH_HTTP_HOSTS to a comma-separated list of exact lowercase hostnames"
          );
        }
      }),
    { discard: true }
  ).pipe(Effect.provide(NodeServices.layer))
);
