import { expect, it } from "@effect/vitest";
import type { PeonReport } from "@mischief/core";
import { emptyPeonUsage, fullPeonTemplate, PeonRefused } from "@mischief/core";
import { Claims, unbase64url } from "@rat-king/mailbox-client/auth";
import { Clock, Console, Duration, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { vi } from "vitest";

import { linkFailure } from "../src/box-link.js";
import type {
  PeonBox,
  PeonBoxRequest,
  PeonBoxOperation,
} from "../src/peon-box.js";
import { peonBox, requireSuccess } from "../src/peon-box.js";
import { fetchPeonBundle } from "../src/peon-bundle.js";
import { hashPeonText } from "../src/peon-crypto.js";
import { peonHost } from "../src/peon-host.js";
import type { PeonHostOptions } from "../src/peon-host.js";
import { PeonRequestReceipt, PeonStored } from "../src/peon-state.js";
import type { PeonStoredValue } from "../src/peon-state.js";
import { fetchPeonTail } from "../src/peon-tail.js";

const template = {
  ...fullPeonTemplate,
  workspace: { repo: "example/project", sha: "a".repeat(40) },
};

const entry = {
  owner: "did:web:driver.example.invalid",
  peonId: "peon-a",
  state: "spawned",
  template: { name: "full", version: 1 },
  updatedAt: 0,
} as const;

const turn = {
  exit: 0,
  model: "opus",
  output: "Wrote the file and ran the test",
  thinking: "medium",
  toolCalls: ["edit", "bash"],
  usage: { cacheRead: 10, cacheWrite: 3, input: 20, output: 4, total: 37 },
  wallMs: 12,
};

const signedBox = Effect.gen(function* signedBox() {
  const pair = yield* Effect.promise(
    crypto.subtle.generateKey.bind(
      crypto.subtle,
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"]
    )
  );

  if (!("privateKey" in pair)) {
    return yield* Effect.die("ECDSA fixture did not generate a key pair");
  }

  const key = yield* Effect.promise(
    crypto.subtle.exportKey.bind(crypto.subtle, "jwk", pair.privateKey)
  );

  const { crv, d, kty, x, y } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      crv: Schema.String,
      d: Schema.String,
      kty: Schema.String,
      x: Schema.String,
      y: Schema.String,
    })
  )(key);

  return {
    mode: "signed",
    url: "https://boxes.test.invalid",
    signer: JSON.stringify({
      issuer: "did:web:worker.test.invalid",
      key: { crv, d, kty, x, y },
    }),
  } as const;
});

const fixture = (guardMs = 30_000) => {
  let stored: PeonStoredValue | undefined;
  let alarm: number | null = null;
  let crashOnCompletion = false;
  let nextFault: PeonRefused | undefined;
  let boxState = "idle";
  const results = new Map<string, typeof PeonRequestReceipt.Type>();
  const boxResults = new Map<string, unknown>();
  const writes: string[] = [];

  const calls: {
    readonly operation: string;
    readonly body: PeonBoxRequest | undefined;
  }[] = [];

  const replies: string[] = [];

  const resultStates = {
    clone: "suspended",
    destroy: "destroyed",
    hibernate: "hibernated",
    resume: "idle",
    suspend: "suspended",
  } satisfies Record<
    Exclude<PeonBoxOperation, "spawn" | "prompt" | "inspect">,
    string
  >;

  const expectedStates = {
    clone: ["idle", "suspended", "hibernated"],
    destroy: ["idle", "suspended", "hibernated"],
    hibernate: ["hibernated"],
    prompt: ["running"],
    resume: ["attaching"],
    spawn: ["attaching"],
    suspend: ["suspended"],
  } satisfies Record<Exclude<PeonBoxOperation, "inspect">, readonly string[]>;

  const box: PeonBox = {
    call: (peonId, operation, body, schema) =>
      Effect.gen(function* call() {
        if (operation !== "inspect") {
          const pending = stored?.pending;

          const expectedRequestId = pending?.boxRequestId;

          expect(pending).not.toBeNull();
          expect(body?.requestId).toBe(expectedRequestId);
          expect(alarm).not.toBeNull();
          expect(expectedStates[operation]).toContain(stored?.report.state);
        }

        calls.push({ body, operation });

        if (nextFault !== undefined) {
          const fault = nextFault;
          nextFault = undefined;

          return yield* fault;
        }

        const key = `${operation}/${body?.requestId}`;
        let value = operation === "inspect" ? undefined : boxResults.get(key);

        if (value === undefined) {
          if (operation === "prompt") {
            value = { ...turn, resumeMs: boxState === "idle" ? 0 : 25 };
            boxState = "idle";
          } else if (operation === "spawn") {
            value = {
              image: "example/image@sha256:abc",
              peonId,
              state: "idle",
              workspace: template.workspace,
            };
          } else if (operation === "inspect") {
            value = {
              bytes: {
                home: boxState === "hibernated" ? 0 : 20,
                snapshot: boxState === "hibernated" ? 30 : 0,
                work: boxState === "hibernated" ? 0 : 10,
              },
              container: "box",
              lastPromptAt: null,
              processes: boxState === "idle" ? 1 : 0,
              state: boxState,
            };
          } else {
            boxState = resultStates[operation];
            value = {
              state: boxState,
            };
          }

          boxResults.set(key, value);
        }

        return yield* Schema.decodeUnknownEffect(schema)(value).pipe(
          Effect.orDie
        );
      }),
  };

  const options: PeonHostOptions = {
    box,
    clone: (id: string, source: typeof PeonReport.Type) =>
      Effect.succeed({
        ...source,
        peonId: id,
        state: "suspended",
        usage: emptyPeonUsage,
      }),
    guardMs,
    publish: () => Effect.void,
    reply: (_to: string, messageId: string) =>
      Effect.sync(() => {
        replies.push(messageId);
      }),
    reserveClone: () => Effect.void,
    storage: {
      commit: (
        next: PeonStoredValue,
        at: number | null,
        completed?: {
          readonly requestId: string;
          readonly value: typeof PeonRequestReceipt.Type;
        }
      ) =>
        Effect.gen(function* commit() {
          if (completed !== undefined && crashOnCompletion) {
            crashOnCompletion = false;

            return yield* Effect.interrupt;
          }

          writes.push(JSON.stringify([next, at, completed]));
          stored = structuredClone(next);
          alarm = at;

          if (completed !== undefined) {
            results.set(completed.requestId, structuredClone(completed.value));
          }

          return yield* Effect.void;
        }),
      receipt: (requestId: string) =>
        Effect.suspend(() => {
          const receipt = results.get(requestId);

          return receipt === undefined
            ? Effect.succeed(undefined)
            : Schema.decodeEffect(PeonRequestReceipt)(
                structuredClone(receipt)
              ).pipe(Effect.orDie);
        }),
      load: Effect.suspend(() =>
        stored === undefined
          ? Effect.succeed(undefined)
          : Schema.decodeEffect(PeonStored)(structuredClone(stored)).pipe(
              Effect.orDie
            )
      ),
    },
  };

  return {
    alarm: () => alarm,
    calls,
    crash: () => {
      crashOnCompletion = true;
    },
    fail: (
      fault = new PeonRefused({
        reason: "Box disappeared; inspectPeon before retrying",
      })
    ) => {
      nextFault = fault;
    },
    host: (transport = box) => peonHost({ ...options, box: transport }),
    read: () => stored,
    seed: (requestId: string, receipt: typeof PeonRequestReceipt.Type) => {
      results.set(requestId, receipt);
    },
    checkpoint: options.storage.commit,
    seedStored: (row: PeonStoredValue) => {
      stored = row;
    },
    replies,
    restoreLegacyPending: () => {
      if (stored?.pending === undefined || stored.pending === null) {
        throw new Error("legacy fixture needs a pending command");
      }

      const pending = { ...stored.pending };
      delete pending.failures;
      delete pending.retryAt;
      stored = { ...stored, pending };
    },
    writes,
  };
};

it.effect.each([
  { model: "opus", expected: "claude-opus-5-6" },
  { model: "claude-opus-5-5", expected: "claude-opus-5-5" },
  { model: "claude-opus-5-6", expected: "claude-opus-5-6" },
  { model: "sol", expected: "gpt-6.2-sol" },
  { model: "astra", expected: "gpt-6.3-astra" },
  { model: "gpt-6.1-sol", expected: "gpt-6.1-sol" },
  { model: "gpt-6.2-sol", expected: "gpt-6.2-sol" },
  { model: "gpt-6.3-astra", expected: "gpt-6.3-astra" },
])(
  "fresh recipes freeze $model before dispatch while clones inherit the stored model",
  ({ model, expected }) =>
    Effect.gen(function* freeze() {
      const world = fixture();
      const recipe = { ...template, model };

      const report = yield* world
        .host()
        .initialize(
          { ...entry, template: { name: "saved", version: 2 } },
          recipe,
          false
        );

      expect(report.resolvedTemplate.model).toBe(expected);
      expect(world.calls[0]?.body?.template?.model).toBe(expected);
      expect(recipe.model).toBe(model);
      const clone = fixture();
      const copied = yield* clone.host().initialize(entry, recipe, true);
      expect(copied.resolvedTemplate.model).toBe(model);

      const resumed = yield* clone
        .host()
        .command("resume", "restore", "RESUME");

      expect(resumed.resolvedTemplate.model).toBe(model);
    })
);

for (const state of [
  "idle",
  "running",
  "suspended",
  "pending",
  "retryable",
] as const) {
  it.effect.each([
    {
      stored: "opus",
      honest: ["opus", "claude-opus-5-5"],
      conflicts: ["claude-opus-5-6", "sol"],
    },
    {
      stored: "claude-opus-5-6",
      honest: ["opus", "claude-opus-5-6"],
      conflicts: ["claude-opus-5-5", "sol"],
    },
    {
      stored: "claude-opus-5-5",
      honest: ["claude-opus-5-5"],
      conflicts: ["opus", "claude-opus-5-6", "sol"],
    },
    {
      stored: "sol",
      honest: ["sol", "gpt-6.1-sol"],
      conflicts: ["opus", "gpt-6.2-sol", "astra"],
    },
    {
      stored: "gpt-6.1-sol",
      honest: ["gpt-6.1-sol"],
      conflicts: ["sol", "gpt-6.2-sol", "astra"],
    },
    {
      stored: "gpt-6.2-sol",
      honest: ["sol", "gpt-6.2-sol"],
      conflicts: ["gpt-6.1-sol", "astra"],
    },
    {
      stored: "gpt-6.3-astra",
      honest: ["astra", "gpt-6.3-astra"],
      conflicts: ["sol", "gpt-6.2-sol", "opus"],
    },
  ])(
    `spawn replay while ${state} preserves $stored and refuses changes before recovery`,
    ({ stored, honest, conflicts }) =>
      Effect.gen(function* replayIdentity() {
        for (const model of honest) {
          const world = fixture();
          const host = world.host();

          const report = yield* host.initialize(
            entry,
            { ...template, model: stored },
            false
          );

          const requestId = `spawn/${entry.peonId}`;
          const retryable = state === "retryable";

          const checkpoint = {
            idle: "idle",
            running: "idle",
            suspended: "suspended",
            pending: "attaching",
            retryable: "suspended",
          } as const;

          world.seedStored({
            idleAt: 0,
            report: {
              ...report,
              resolvedTemplate: { ...template, model: stored },
              state: checkpoint[state],
            },
            pending:
              state === "pending"
                ? {
                    kind: "spawn",
                    requestId,
                    boxRequestId: "pending",
                    inputHash: "hash",
                    resumeRequestId: "resume",
                  }
                : null,
          });

          if (retryable) {
            world.seed(requestId, {
              hash: yield* hashPeonText(JSON.stringify({ kind: "spawn" })),
              retryable: true,
            });
          }

          if (state === "running") {
            world.crash();
            yield* host
              .command("prompt", "active", "PROMPT", { text: "original" })
              .pipe(Effect.exit);
            expect(world.read()?.report.state).toBe("running");
          }

          const before = structuredClone(world.read());
          const calls = world.calls.length;
          const writes = world.writes.length;
          const alarm = world.alarm();

          for (const different of conflicts) {
            const failure = yield* host
              .initialize(entry, { ...template, model: different }, false)
              .pipe(Effect.flip);

            expect(failure.reason).toContain("model");
            expect(failure.reason).toContain("fresh peonId");
          }

          const changed = {
            ...template,
            model,
            limits: { ...template.limits, cpus: template.limits.cpus + 1 },
          };

          if (stored !== "opus" && stored !== "sol") {
            const failure = yield* host
              .initialize(entry, changed, false)
              .pipe(Effect.flip);

            expect(failure.reason).toContain("limits");
          }

          expect(world.read()).toEqual(before);
          expect(world.calls).toHaveLength(calls);
          expect(world.writes).toHaveLength(writes);
          expect(world.alarm()).toBe(alarm);

          const resumed = yield* host.initialize(
            entry,
            stored === "opus" || stored === "sol"
              ? changed
              : { ...template, model },
            false
          );

          expect(resumed.resolvedTemplate).toEqual({
            ...template,
            model: stored,
          });
          expect(resumed.state).toBe(
            state === "suspended" ? "suspended" : "idle"
          );
        }
      })
  );
}

it.effect("pre-B rows replay the byte trace recorded on 32e68c9", () =>
  Effect.gen(function* legacyTrace() {
    const test = fixture();

    const resumed = () =>
      test.host().command("resume", "legacy-resume", "RESUME");

    yield* test.checkpoint(
      {
        idleAt: 0,
        pending: {
          boxRequestId:
            "3360a22ad6acb3a1830d488b443f5acb2ec035c4eaf96e13f3553f452b10cefc",
          inputHash:
            "2b6261e974f28314ab9d1d2610ba7d3b9388754fd376a865369fba3d2fc1d35e",
          kind: "spawn",
          requestId: "spawn/peon-a",
          resumeRequestId:
            "2abab672076c9f62237cb2dcf3ca9afc8bafe24b3d0400b8a23c1b9cdf98ca6e",
        },
        report: {
          ...entry,
          state: "attaching",
          bytes: null,
          fault: null,
          lastTurn: null,
          resolvedTemplate: { ...template, model: "opus" },
          usage: emptyPeonUsage,
        },
      },
      30_000
    );
    yield* test.host().initialize(entry, template, false);
    expect(test.calls[0]?.body?.template?.model).toBe("opus");
    yield* TestClock.adjust("60 seconds");
    yield* test.host().idle();
    test.fail(
      new PeonRefused({
        code: "BoxNetworkStale",
        reason: "Stale attachment",
        boxState: "suspended",
      })
    );
    const refused = yield* resumed().pipe(Effect.flip);
    const replayed = yield* resumed().pipe(Effect.flip);
    expect(refused.code).toBe("BoxNetworkStale");
    expect(replayed.code).toBe("BoxNetworkStale");

    yield* TestClock.adjust("2 days");
    yield* test.host().idle();
    yield* test.host().command("prompt", "legacy-prompt", "PROMPT", {
      text: "Read the workspace",
    });

    const trace = JSON.stringify({ writes: test.writes, calls: test.calls });
    expect(yield* hashPeonText(trace)).toBe(
      "17bbea6bae5b0824c6341ff386d59e4eb016fa1e18f01797b143aea524cc810d"
    );
  })
);

it.effect("decodes B's pending retry fields and terminal faults", () =>
  Effect.gen(function* rollbackState() {
    const test = fixture();
    yield* test.host().initialize(entry, template, false);
    test.fail();
    yield* test
      .host()
      .command("prompt", "pending-prompt", "PROMPT", {
        text: "Read the workspace",
      })
      .pipe(Effect.flip);

    const row = test.read();
    const pending = { ...row?.pending, failures: 3, retryAt: 120_000 };

    const terminalFault = {
      attempts: 6,
      code: "RetryExhausted",
      httpStatus: 503,
      kind: "resume",
      managerCode: "BoxCapacity",
      requestId: "old-resume",
    };

    const stored = {
      ...row,
      pending,
      report: { ...row?.report, terminalFault },
    };

    expect(yield* Schema.decodeUnknownEffect(PeonStored)(stored)).toMatchObject(
      { pending, report: { terminalFault } }
    );
  })
);

it.effect.each(["BoxSpawnRejected", "RetryExhausted"] as const)(
  "replays a B-written %s completion including manager metadata",
  (code) =>
    Effect.gen(function* rollbackRefusal() {
      const test = fixture();
      const report = yield* test.host().initialize(entry, template, false);
      const requestId = `spawn/${entry.peonId}`;
      const hash = yield* hashPeonText(JSON.stringify({ kind: "spawn" }));

      const refusal = {
        code,
        httpStatus: 400,
        managerCode: "BoxCapacity",
        reason: "Stored manager refusal",
      } as const;

      test.seed(requestId, {
        hash,
        refusal,
        report: {
          ...report,
          terminalFault: { attempts: 1, code, kind: "spawn", requestId },
        },
      });

      const before = test.calls.length;

      const mismatch = yield* test
        .host()
        .initialize(entry, { ...template, model: "sol" }, false)
        .pipe(Effect.flip);

      expect(mismatch.reason).toContain("different spawn input for model");
      expect(
        yield* test.host().initialize(entry, template, false).pipe(Effect.flip)
      ).toMatchObject(refusal);
      expect(test.calls).toHaveLength(before);
    })
);

it.effect(
  "a B-written retryable receipt binds input but does not replay a result",
  () =>
    Effect.gen(function* rollbackRetry() {
      const test = fixture();
      yield* test.host().initialize(entry, template, false);

      const requestId = "old-prompt";
      const text = "Read the workspace";

      const hash = yield* hashPeonText(
        JSON.stringify({ kind: "prompt", text })
      );

      test.seed(requestId, { hash, retryable: true });

      const prompt = (input: string) =>
        test.host().command("prompt", requestId, "PROMPT", { text: input });

      const before = test.calls.length;
      expect(
        (yield* prompt("Changed input").pipe(Effect.flip)).reason
      ).toContain("different input");
      expect(test.calls).toHaveLength(before);
      expect((yield* prompt(text)).lastTurn?.output).toBe(turn.output);
      expect(
        test.calls.slice(before).map(({ operation }) => operation)
      ).toContain("prompt");
    })
);

it.effect(
  "a stored retryable spawn binds its template and can drive again",
  () =>
    Effect.gen(function* rollbackSpawn() {
      const test = fixture();
      const report = yield* test.host().initialize(entry, template, false);
      const requestId = `spawn/${entry.peonId}`;
      const hash = yield* hashPeonText(JSON.stringify({ kind: "spawn" }));
      test.seedStored({
        idleAt: 0,
        pending: null,
        report: {
          ...report,
          state: "suspended",
          fault: "RetryExhausted",
          terminalFault: {
            attempts: 6,
            code: "RetryExhausted",
            kind: "spawn",
            requestId,
          },
        },
      });
      test.seed(requestId, { hash, retryable: true });

      const before = test.calls.length;

      const conflict = yield* test
        .host()
        .initialize(
          entry,
          { ...template, hibernateAfter: template.hibernateAfter + 1 },
          false
        )
        .pipe(Effect.flip);

      expect(conflict.reason).toContain("different spawn input");
      expect(test.calls).toHaveLength(before);

      expect(
        (yield* test.host().initialize(entry, template, false)).state
      ).toBe("idle");

      const requests = test.calls.filter(
        ({ operation }) => operation === "spawn"
      );

      expect(requests).toHaveLength(2);
      expect(new Set(requests.map(({ body }) => body?.requestId)).size).toBe(1);
      expect(test.writes.join("\n")).not.toMatch(
        /"(?:failures|retryAt|retryable)":/u
      );
    })
);

const capacityFault = (boxState: "spawned" | "hibernated") =>
  new PeonRefused({
    code: "BoxCapacity",
    boxState,
    reason: "All browser slots are occupied",
  });

it.effect(
  "a coded capacity refusal clears pending and lets the same spawn and resume retry",
  () =>
    Effect.gen(function* capacity() {
      const test = fixture();

      test.fail(capacityFault("spawned"));
      const spawn = () => test.host().initialize(entry, template, false);
      expect((yield* Effect.flip(spawn())).code).toBe("BoxCapacity");
      expect(test.read()?.report.state).toBe("spawned");
      expect(test.read()?.pending).toBeNull();
      expect((yield* spawn()).state).toBe("idle");

      yield* test.host().command("hibernate", "hibernate", "HIBERNATE");
      test.fail(capacityFault("hibernated"));
      const wake = () => test.host().command("resume", "resume", "RESUME");
      expect((yield* Effect.flip(wake())).code).toBe("BoxCapacity");
      expect(test.read()?.report.state).toBe("hibernated");
      expect(test.read()?.pending).toBeNull();
      expect((yield* wake()).state).toBe("idle");
    })
);

it.effect(
  "inspect reconciles the legacy stale resume without replaying it",
  () =>
    Effect.gen(function* legacyStaleResume() {
      const test = fixture();
      yield* test.host().initialize(entry, template, false);
      yield* test.host().command("suspend", "setup-suspend", "SUSPEND");

      const raw = JSON.stringify({
        error: {
          code: "BoxNetworkStale",
          message:
            "A browser box must be attached only to the browser network. Recreate or destroy this browser box before retrying.",
        },
      });

      const call = (requestId: string) =>
        test.host().command("resume", requestId, "RESUME");

      const legacyFault = (body: string) =>
        new PeonRefused({
          reason: `Box ${entry.peonId} resume returned HTTP 409: ${body}. Call inspectPeon before retrying.`,
        });

      test.fail(legacyFault(raw.slice(0, -1)));
      yield* call("legacy-resume").pipe(Effect.flip);
      expect((yield* test.host().inspect).pending).toEqual({
        kind: "resume",
        requestId: "legacy-resume",
      });
      test.fail(legacyFault(raw));
      yield* call("legacy-resume").pipe(Effect.flip);
      test.restoreLegacyPending();

      const parked = yield* test.host().inspectStored;
      expect(parked.fault).toContain("BoxNetworkStale");
      expect(parked).toMatchObject({
        pending: { kind: "resume", requestId: "legacy-resume" },
        state: "suspended",
      });

      const beforeInspect = test.calls.length;

      const settled = {
        fault: null,
        lastSettled: {
          at: yield* Clock.currentTimeMillis,
          code: "BoxNetworkStale",
          kind: "resume",
          requestId: "legacy-resume",
          settledBy: "inspect",
        },
        pending: null,
        state: "suspended",
      };

      expect(yield* test.host().inspect).toMatchObject(settled);
      expect(yield* test.host().inspectStored).toMatchObject(settled);
      expect(
        test.calls.slice(beforeInspect).map(({ operation }) => operation)
      ).toEqual(["inspect"]);
      expect(test.alarm()).toBe(template.hibernateAfter);

      const replay = yield* call("legacy-resume").pipe(Effect.flip);
      expect(replay.code).toBe("BoxNetworkStale");
      expect(test.calls).toHaveLength(beforeInspect + 1);
    })
);

it.effect.prop(
  "retry alarms back off across host restarts and stop after six failed drives",
  { guardMs: Schema.Literals([1000, 30_000, 60_000]) },
  ({ guardMs }) =>
    Effect.gen(function* retryBudget() {
      const test = fixture(guardMs);
      const requestId = "bounded-resume";
      const resume = () => test.host().command("resume", requestId, "RESUME");

      yield* test.host().initialize(entry, template, false);
      yield* test.host().command("suspend", "setup-suspend", "SUSPEND");
      test.fail();
      yield* resume().pipe(Effect.flip);

      for (const multiple of [1, 2, 4, 4, 4]) {
        const delay = multiple * guardMs;
        const now = yield* Clock.currentTimeMillis;
        expect(test.alarm()).toBe(now + delay);

        yield* TestClock.adjust(`${delay - 1} millis`);
        const before = test.calls.length;
        yield* test.host().idle("alarm");
        expect(test.calls).toHaveLength(before);
        expect(test.alarm()).toBe(now + delay);

        yield* TestClock.adjust("1 millis");
        test.fail();
        yield* test.host().idle("alarm");
        expect(test.calls).toHaveLength(before + 1);
      }

      const calls = test.calls.filter(
        ({ operation }) => operation === "resume"
      );

      expect(calls).toHaveLength(6);
      expect(new Set(calls.map(({ body }) => body?.requestId)).size).toBe(1);

      const exhausted = yield* test.host().inspectStored;
      expect(exhausted.fault).toContain("RetryExhausted");
      expect(exhausted).toMatchObject({
        pending: null,
        state: "suspended",
        terminalFault: {
          attempts: 6,
          code: "RetryExhausted",
          kind: "resume",
          requestId,
        },
      });
      expect(test.alarm()).toBe(template.hibernateAfter);

      yield* TestClock.adjust("2 days");
      expect((yield* test.host().idle("alarm")).state).toBe("hibernated");
      expect(
        test.calls.filter(({ operation }) => operation === "resume")
      ).toEqual(calls);

      const resumed = yield* resume();
      expect(resumed.state).toBe("idle");
      expect(resumed).not.toHaveProperty("terminalFault");

      const afterRetry = test.calls.filter(
        ({ operation }) => operation === "resume"
      );

      expect(afterRetry).toHaveLength(7);
      expect(new Set(afterRetry.map(({ body }) => body?.requestId)).size).toBe(
        1
      );
    })
);

it.effect(
  "an exhausted prompt still binds the request ID to its original text after hibernation",
  () =>
    Effect.gen(function* retryPrompt() {
      const test = fixture(1000);
      const requestId = "retryable-prompt";

      const prompt = (text: string) =>
        test.host().command("prompt", requestId, "PROMPT", { text });

      yield* test.host().initialize(entry, template, false);
      test.fail();
      yield* prompt("Original text").pipe(Effect.flip);

      for (const delay of [1, 2, 4, 4, 4]) {
        yield* TestClock.adjust(`${delay} seconds`);
        test.fail();
        yield* test.host().idle("alarm");
      }

      yield* TestClock.adjust("2 days");
      expect((yield* test.host().idle("alarm")).state).toBe("hibernated");

      const before = test.calls.length;
      const conflict = yield* prompt("Different text").pipe(Effect.flip);
      expect(conflict.reason).toContain("different input");
      expect(test.calls).toHaveLength(before);

      expect((yield* prompt("Original text")).lastTurn?.output).toBe(
        turn.output
      );

      const calls = test.calls.filter(
        ({ operation }) => operation === "prompt"
      );

      expect(calls).toHaveLength(7);
      expect(new Set(calls.map(({ body }) => body?.requestId)).size).toBe(1);
    })
);

it.effect.each([401, 403])(
  "a spawn refused with HTTP %s can retry its fixed ID after exhaustion",
  (status) =>
    Effect.gen(function* restartSpawn() {
      const test = fixture(1000);
      const spawn = () => test.host().initialize(entry, template, false);

      const denial = yield* requireSuccess(entry.peonId, "spawn", {
        status,
        text: "Host configuration denied spawn",
      }).pipe(Effect.flip);

      test.fail(denial);
      expect((yield* spawn().pipe(Effect.flip)).code).toBeUndefined();

      for (const delay of [1, 2, 4, 4, 4]) {
        yield* TestClock.adjust(`${delay} seconds`);
        test.fail(denial);
        yield* test.host().idle("alarm");
      }

      const exhausted = yield* test.host().inspectStored;
      expect(exhausted.terminalFault).toMatchObject({
        code: "RetryExhausted",
        attempts: 6,
        httpStatus: status,
        kind: "spawn",
      });
      expect(exhausted.pending).toBeNull();
      expect(test.alarm()).toBeNull();

      const conflict = yield* test
        .host()
        .initialize(
          entry,
          { ...template, hibernateAfter: template.hibernateAfter + 1 },
          false
        )
        .pipe(Effect.flip);

      expect(conflict.reason).toContain("different spawn input");
      expect(
        test.calls.filter(({ operation }) => operation === "spawn")
      ).toHaveLength(6);

      test.fail(denial);
      const refused = yield* spawn().pipe(Effect.flip);
      expect(refused.code).toBeUndefined();
      expect((yield* test.host().inspectStored).pending).toMatchObject({
        kind: "spawn",
        requestId: `spawn/${entry.peonId}`,
      });
      expect(test.alarm()).toBe((yield* Clock.currentTimeMillis) + 1000);

      yield* TestClock.adjust("1 second");
      expect((yield* test.host().idle("alarm")).state).toBe("idle");
      const calls = test.calls.filter(({ operation }) => operation === "spawn");
      expect(calls).toHaveLength(8);
      expect(new Set(calls.map(({ body }) => body?.requestId)).size).toBe(1);
    })
);

it.effect(
  "a failed idle suspend keeps the original alarm and gives the prompt its retry time",
  () =>
    Effect.gen(function* failedIdleSuspend() {
      const test = fixture(1000);
      yield* test.host().initialize(entry, template, false);
      yield* TestClock.adjust("60 seconds");
      test.fail();
      yield* test.host().idle("alarm").pipe(Effect.flip);
      const pending = test.read()?.pending;

      const prompt = () =>
        test.host().command("prompt", "review", "PROMPT", { text: "review" });

      expect(yield* prompt().pipe(Effect.flip)).toMatchObject({
        code: "IdleSuspendPending",
        retryAt: 61_000,
      });
      expect(test.alarm()).toBe(61_000);
      expect(test.read()?.pending).toEqual(pending);
      yield* TestClock.adjust("1 second");
      yield* test.host().idle("alarm");
      const report = yield* prompt();
      expect(report.state).toBe("idle");
      expect(yield* prompt()).toEqual(report);
      expect(
        test.calls.filter(({ operation }) => operation === "prompt")
      ).toHaveLength(1);
    })
);

it.effect(
  "exhausting automatic suspension leaves no timer that could restart it",
  () =>
    Effect.gen(function* exhaustedSuspend() {
      const test = fixture(1000);
      yield* test.host().initialize(entry, template, false);
      yield* TestClock.adjust("60 seconds");
      test.fail();
      yield* test.host().idle("alarm").pipe(Effect.flip);

      for (const delay of [1, 2, 4, 4, 4]) {
        yield* TestClock.adjust(`${delay} seconds`);
        test.fail();
        yield* test.host().idle("alarm");
      }

      expect((yield* test.host().inspectStored).terminalFault).toMatchObject({
        code: "RetryExhausted",
        kind: "suspend",
      });
      expect(test.alarm()).toBeNull();
      const before = test.calls.length;
      yield* TestClock.adjust("2 days");
      yield* test.host().idle("alarm");
      expect(test.calls).toHaveLength(before);
    })
);

const PromptRequest = Schema.fromJsonString(
  Schema.Struct({ requestId: Schema.String, text: Schema.String })
);

const SignedClaims = Schema.fromJsonString(Claims);

it("manager and ingress markers take precedence over transient proxy statuses", () => {
  for (const status of [408, 429]) {
    expect(
      linkFailure(
        status,
        { "x-mischief-box-manager-response": "true" },
        "manager reply"
      )
    ).toBeNull();
    expect(
      linkFailure(
        status,
        { "x-mischief-box-link-refusal": "refused" },
        "ingress refused"
      )
    ).toMatchObject({ linkFailure: "rejected", httpStatus: status });
  }

  for (const status of [307, 401, 403]) {
    expect(linkFailure(status, {}, "proxy refused")).toMatchObject({
      linkFailure: "rejected",
      httpStatus: status,
    });
  }
});

for (const direction of ["request", "response", "proxy 429"] as const) {
  it.effect(
    `the same receipt resumes automatically after three minutes of ${direction} loss`,
    () =>
      Effect.gen(function* wanPartition() {
        const test = fixture(1000);
        yield* test.host().initialize(entry, template, false);
        const transport = peonBox(yield* signedBox);
        const issued: { readonly id: string; readonly nonce: string }[] = [];

        const receipts = new Map<
          string,
          typeof turn & { readonly resumeMs: number }
        >();

        const now = yield* Clock.currentTimeMillis;
        let partitioned = true;
        let effects = 0;

        // @effect-diagnostics-next-line asyncFunction:off -- The fake implements the Fetch API Promise boundary.
        const fetchBox: typeof fetch = async (url, init) => {
          const request = new Request(url, init);

          if (request.method === "GET") {
            return Response.json({
              bytes: null,
              container: "example-box",
              lastPromptAt: null,
              state: "idle",
            });
          }

          return await request.text().then((json) => {
            const body = Schema.decodeSync(PromptRequest)(json);

            const claims = Schema.decodeSync(SignedClaims)(
              new TextDecoder().decode(
                unbase64url(
                  request.headers.get("authorization")?.split(".")[1] ?? ""
                )
              )
            );

            issued.push({ id: body.requestId, nonce: claims.jti });
            expect(
              new TextDecoder().decode(
                unbase64url(
                  request.headers.get("x-mischief-box-operation") ?? ""
                )
              )
            ).toBe(body.requestId);

            if (partitioned && direction === "proxy 429") {
              return new Response(null, { status: 429 });
            }

            if (partitioned && direction === "request") {
              throw new TypeError(
                "connection timed out before manager received request"
              );
            }

            let receipt = receipts.get(body.requestId);

            if (receipt === undefined) {
              effects += 1;
              receipt = {
                ...turn,
                output: `committed receipt ${effects}`,
                resumeMs: 0,
              };
              receipts.set(body.requestId, receipt);
            }

            if (partitioned) {
              return new Response(
                new ReadableStream({
                  start: (controller) => {
                    controller.error(
                      new TypeError(
                        "connection reset after the manager committed"
                      )
                    );
                  },
                })
              );
            }

            return Response.json(receipt);
          });
        };

        yield* Effect.gen(function* driveThroughPartition() {
          const first = yield* test
            .host(transport)
            .command("prompt", "wan-turn", "PROMPT", { text: "test" });

          expect(first.pending?.requestId).toBe("wan-turn");
          const pending = test.read()?.pending;
          expect(pending?.linkWait?._tag).toBe("lost");
          expect(pending?.failures).toBeUndefined();
          const id = pending?.boxRequestId;

          for (
            let at = test.alarm();
            at !== null && at < now + 180_000;
            at = test.alarm()
          ) {
            yield* TestClock.setTime(at);
            const report = yield* test.host(transport).idle("alarm");
            expect(report.pending?.requestId).toBe("wan-turn");
            expect(report.terminalFault).toBeUndefined();
          }

          expect(issued.length).toBeGreaterThan(6);
          expect(effects).toBe(direction === "response" ? 1 : 0);
          partitioned = false;
          yield* TestClock.setTime(test.alarm() ?? 0);
          const resumed = yield* test.host(transport).idle("alarm");
          expect(test.read()?.pending).toBeNull();
          expect(resumed.lastTurn?.output).toBe("committed receipt 1");
          expect(resumed.usage.total).toBe(turn.usage.total);
          expect(effects).toBe(1);
          expect(new Set(issued.map((call) => call.id))).toEqual(new Set([id]));
          expect(new Set(issued.map((call) => call.nonce)).size).toBe(
            issued.length
          );
        }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchBox));
      })
  );
}

it.effect(
  "signed authentication fails once, while a begun receipt holds the original intent without an alarm",
  () =>
    Effect.gen(function* decisions() {
      const transport = peonBox(yield* signedBox);
      const rejected = fixture();
      yield* rejected.host().initialize(entry, template, false);

      const reject = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 401 }));

      const result = yield* rejected
        .host(transport)
        .command("prompt", "bad-signature", "PROMPT", { text: "test" })
        .pipe(
          Effect.provideService(FetchHttpClient.Fetch, reject),
          Effect.flip
        );

      expect(result.httpStatus).toBe(401);
      expect(rejected.read()?.pending).toBeNull();
      expect(reject).toHaveBeenCalledOnce();

      const held = fixture();
      yield* held.host().initialize(entry, template, false);

      const hold = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(null, {
          status: 409,
          headers: { "x-mischief-box-operation-held": "true" },
        })
      );

      const prompt = () =>
        held
          .host(transport)
          .command("prompt", "begun", "PROMPT", { text: "test" })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, hold));

      const pending = yield* prompt();
      expect(pending.pending?.requestId).toBe("begun");
      expect(held.alarm()).toBeNull();
      expect(yield* prompt()).toEqual(pending);
      expect(hold).toHaveBeenCalledOnce();

      const blocked = yield* held
        .host(transport)
        .command("destroy", "different", "DESTROY", { discardWorkspace: true })
        .pipe(Effect.flip);

      expect(blocked.reason).toContain("already has pending prompt");
    })
);

const custodyMismatch = () =>
  Response.json({ error: { code: "ReceiptMismatch" } }, { status: 409 });

it.effect(
  "signed destroy keeps a separate stable custody export ID across reply loss",
  () =>
    Effect.gen(function* custodyExportId() {
      const transport = peonBox(yield* signedBox);

      const receipt = {
        id: "peon/pinned",
        location: "/primary",
        mirror: "/mirror",
        sha256: "a".repeat(64),
      };

      const fetchBox = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(custodyMismatch())
        .mockRejectedValueOnce(new TypeError("Lost export reply"))
        .mockResolvedValueOnce(custodyMismatch())
        .mockResolvedValueOnce(Response.json({ exportReceipt: receipt }))
        .mockResolvedValueOnce(Response.json({ state: "destroyed" }));

      const destroy = transport
        .call(
          "peon-a",
          "destroy",
          {
            requestId: "destroy-intent",
            discardWorkspace: true,
          },
          Schema.Struct({ state: Schema.Literal("destroyed") })
        )
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fetchBox));

      expect((yield* destroy.pipe(Effect.flip)).reason).toContain("export");
      expect(yield* destroy).toEqual({ state: "destroyed" });

      const calls = fetchBox.mock.calls.map(([input, init]) => {
        const request = new Request(input, init);
        const header = request.headers.get("x-mischief-box-operation") ?? "";

        return {
          path: new URL(request.url).pathname,
          id: new TextDecoder().decode(unbase64url(header)),
        };
      });

      const exportId = calls[1]?.id;
      expect(exportId).toMatch(/^[a-f0-9]{64}$/u);
      expect(calls).toEqual([
        { path: "/v1/boxes/peon-a", id: "destroy-intent" },
        { path: "/v1/boxes/peon-a/export", id: exportId },
        { path: "/v1/boxes/peon-a", id: "destroy-intent" },
        { path: "/v1/boxes/peon-a/export", id: exportId },
        { path: "/v1/boxes/peon-a", id: "destroy-intent" },
      ]);
    })
);

it.effect(
  "inspection auth failure after a committed prompt surfaces once and holds the operation",
  () =>
    Effect.gen(function* inspectRejected() {
      const world = fixture();
      yield* world.host().initialize(entry, template, false);
      const transport = peonBox(yield* signedBox);

      const fetchBox = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ ...turn, resumeMs: 0 }))
        .mockResolvedValueOnce(new Response(null, { status: 401 }));

      const fault = yield* world
        .host(transport)
        .command("prompt", "receipt-before-auth", "PROMPT", { text: "test" })
        .pipe(
          Effect.provideService(FetchHttpClient.Fetch, fetchBox),
          Effect.flip
        );

      expect(fault.httpStatus).toBe(401);
      expect(world.read()?.pending?.requestId).toBe("receipt-before-auth");
      expect(world.read()?.report.lastTurn).toBeNull();
      expect(world.alarm()).toBeNull();
      yield* world
        .host(transport)
        .idle("alarm")
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fetchBox));
      expect(fetchBox).toHaveBeenCalledTimes(2);
    })
);

it.effect.each(["signed", "local"] as const)(
  "bundle reads preserve coded refusals and distinguish old %s managers",
  (mode) =>
    Effect.gen(function* bundleErrors() {
      const link = yield* signedBox;

      const env = {
        MISCHIEF_BOX_LINK: mode,
        MISCHIEF_BOX_LINK_SIGNER: link.signer,
        MISCHIEF_BOX_URL: link.url,
        MISCHIEF_BOX_KEY: "fixture",
      };

      const fetchBox = vi.fn<typeof fetch>();

      const fail = () =>
        fetchPeonBundle(env, { peonId: "example-peon" }).pipe(
          Effect.provideService(FetchHttpClient.Fetch, fetchBox),
          Effect.flip
        );

      for (const [code, status, reason] of [
        ["BundleMissing", 404, "No packet.bundle"],
        ["BundleBoxMissing", 404, "does not exist"],
        ["BundleUnsafe", 503, "safely"],
        ["BundleNotRegular", 409, "not a regular file"],
        ["BundleTooLarge", 413, "7340032 bytes"],
        ["BundleChanged", 409, "changed"],
        ["BundleBoxRunning", 409, "running prompt"],
        ["BundleBoxHibernated", 409, "resumePeon"],
        ["BundleBoxUnavailable", 409, "busy"],
      ] as const) {
        fetchBox.mockResolvedValueOnce(
          Response.json(
            {
              error: {
                code,
                message: "untrusted",
                size: code === "BundleTooLarge" ? 7_340_032 : undefined,
              },
            },
            { status, headers: { "x-mischief-box-manager-response": "true" } }
          )
        );
        const result = yield* fail();
        expect(result.bundleCode).toBe(code);
        expect(result.reason).toContain(reason);
        expect(result.reason).not.toContain("untrusted");
      }

      fetchBox.mockResolvedValueOnce(
        new Response("not found", {
          status: 404,
          headers: { "x-mischief-box-link-refusal": "route" },
        })
      );
      expect((yield* fail()).reason).toContain("Restart");
    })
);

it.live(
  "a lost signed bundle response retries the same operation with a fresh signature",
  () =>
    Effect.gen(function* bundleRetry() {
      const link = yield* signedBox;

      const env = {
        MISCHIEF_BOX_LINK: "signed",
        MISCHIEF_BOX_LINK_SIGNER: link.signer,
        MISCHIEF_BOX_URL: link.url,
      };

      const receipt = { size: 1, bytes: "YQ==", sha256: "a".repeat(64) };

      const fetchBox = vi
        .fn<typeof fetch>()
        .mockRejectedValueOnce(new TypeError("dropped"))
        .mockResolvedValueOnce(Response.json(receipt));

      const result = yield* fetchPeonBundle(env, {
        peonId: "example-peon",
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchBox));

      expect(result).toEqual(receipt);

      const headers = fetchBox.mock.calls.map(
        ([url, init]) => new Request(url, init).headers
      );

      const operations = headers.map((h) => h.get("x-mischief-box-operation"));
      expect(operations).toHaveLength(2);
      expect(operations[0]).toBeTruthy();
      expect(operations[0]).toBe(operations[1]);
      expect(headers[0]?.get("authorization")).not.toBe(
        headers[1]?.get("authorization")
      );
    })
);

it.effect("flag-off tail rejects redirects without following a Location", () =>
  Effect.gen(function* localRedirect() {
    const fetchBox = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 307,
        headers: { location: "http://example.invalid/redirect" },
      })
    );

    yield* fetchPeonTail(
      {
        MISCHIEF_BOX_URL: "http://127.0.0.1:28014",
        MISCHIEF_BOX_KEY: "fixture",
      },
      { peonId: "example-peon" }
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchBox), Effect.flip);
    expect(fetchBox).toHaveBeenCalledOnce();
    expect(fetchBox.mock.calls[0]?.[1]?.redirect).toBe("manual");
  })
);

it.effect(
  "signed tail reconnects after a proxy 408 with the same cursor and stops on auth rejection",
  () =>
    Effect.gen(function* tailPartition() {
      const link = yield* signedBox;

      const env = {
        MISCHIEF_BOX_LINK: "signed",
        MISCHIEF_BOX_LINK_SIGNER: link.signer,
        MISCHIEF_BOX_URL: link.url,
      };

      const query = { peonId: "example-peon", sinceId: "b10.1.2.3" };

      const page = {
        status: "tail",
        truncated: false,
        entries: [{ bytes: 9, id: "b20.1.2.3", type: "assistant" }],
      };

      const requests: string[] = [];
      const operationIds = new Set<string | null>();
      let now = 0;
      const millis = () => now;
      const nanos = () => BigInt(now) * 1_000_000n;

      const clock: Clock.Clock = {
        currentTimeMillis: Effect.sync(millis),
        currentTimeMillisUnsafe: millis,
        currentTimeNanos: Effect.sync(nanos),
        currentTimeNanosUnsafe: nanos,
        monotonicTimeNanos: Effect.sync(nanos),
        monotonicTimeNanosUnsafe: nanos,
        sleep: (duration) => {
          const ms = Duration.toMillis(duration);

          return ms === 10_000 || ms >= 60_000
            ? Effect.never
            : Effect.sync(() => {
                now += ms;
              });
        },
      };

      // @effect-diagnostics-next-line asyncFunction:off -- The fake implements the Fetch API Promise boundary.
      const fetchBox: typeof fetch = async (url, init) => {
        const request = new Request(url, init);
        requests.push(await request.text());
        operationIds.add(request.headers.get("x-mischief-box-operation"));

        if (requests.length === 1) {
          return new Response(null, { status: 408 });
        }

        if (now < 180_000) {
          throw new TypeError("WAN reset before the tail page arrived");
        }

        return Response.json(page);
      };

      const read = yield* fetchPeonTail(env, query).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetchBox),
        Effect.provideService(Clock.Clock, clock)
      );

      expect(read).toEqual(page);
      expect(now).toBeGreaterThanOrEqual(180_000);
      expect(now).toBeLessThanOrEqual(200_000);
      expect(requests.length).toBeGreaterThan(2);
      expect(operationIds).not.toContain(null);
      expect(operationIds.size).toBe(1);

      const reject = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 401 }));

      const auth = yield* fetchPeonTail(env, query).pipe(
        Effect.provideService(FetchHttpClient.Fetch, reject),
        Effect.flip
      );

      expect(auth.httpStatus).toBe(401);
      expect(reject).toHaveBeenCalledOnce();
      expect(new Set(requests)).toEqual(
        new Set([JSON.stringify({ sinceId: query.sinceId })])
      );
    })
);

it.effect(
  "a prolonged signed-link outage warns once without exhausting the original command",
  () =>
    Console.consoleWith((base) => {
      const lines: unknown[] = [];

      return Effect.gen(function* outageAlarm() {
        const world = fixture(1000);
        yield* world.host().initialize(entry, template, false);
        const transport = peonBox(yield* signedBox);
        yield* world
          .host(transport)
          .command("prompt", "outage", "PROMPT", { text: "test" });
        const id = world.read()?.pending?.boxRequestId;

        const events = Schema.Array(
          Schema.fromJsonString(Schema.Struct({ event: Schema.String }))
        );

        for (const minute of [5, 11, 13]) {
          yield* TestClock.setTime(minute * 60_000);
          const report = yield* world.host(transport).idle("alarm");
          expect(report.pending?.requestId).toBe("outage");
          expect(report.terminalFault).toBeUndefined();
          expect(world.read()?.pending?.boxRequestId).toBe(id);
          expect(world.alarm()).toBeGreaterThan(minute * 60_000);
          const records = yield* Schema.decodeUnknownEffect(events)(lines);
          expect(
            records.filter(({ event }) => event === "peon_box_link_unavailable")
          ).toHaveLength(minute === 5 ? 0 : 1);
        }
      }).pipe(
        Effect.provideService(
          FetchHttpClient.Fetch,
          vi.fn<typeof fetch>().mockRejectedValue(new TypeError("WAN down"))
        ),
        Effect.provideService(
          Console.Console,
          new Proxy(base, {
            get(target, property: keyof Console.Console) {
              return property === "log"
                ? (...args: unknown[]) => lines.push(...args)
                : target[property];
            },
          })
        )
      );
    })
);

it.effect("alarm logs one structured outcome per actual drive", () =>
  Console.consoleWith((base) => {
    const lines: unknown[] = [];

    return Effect.gen(function* loggedRedrives() {
      const test = fixture();
      const requestId = "log-resume";

      yield* test.host().initialize(entry, template, false);
      yield* test.host().command("suspend", "setup-suspend", "SUSPEND");
      test.fail();
      yield* test
        .host()
        .command("resume", requestId, "RESUME")
        .pipe(Effect.flip);
      yield* test.host().idle("alarm");
      expect(lines).toHaveLength(0);

      yield* TestClock.adjust("30 seconds");
      test.fail(
        yield* requireSuccess(entry.peonId, "resume", {
          status: 503,
          text: JSON.stringify({
            error: { code: "BoxCapacity", message: "Manager unavailable" },
          }),
        }).pipe(Effect.flip)
      );
      yield* test.host().idle("alarm");

      yield* TestClock.adjust("60 seconds");
      test.fail(
        yield* requireSuccess(entry.peonId, "resume", {
          status: 502,
          text: "Gateway lost",
        }).pipe(Effect.flip)
      );
      yield* test.host().idle("alarm");

      yield* TestClock.adjust("120 seconds");
      expect((yield* test.host().idle("alarm")).state).toBe("idle");

      const common = {
        event: "peon_alarm_redrive",
        op: "resume",
        peonId: entry.peonId,
        requestId,
      };

      const records = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.fromJsonString(Schema.Json))
      )(lines);

      expect(records).toEqual([
        {
          ...common,
          attempt: 2,
          code: "BoxCapacity",
          httpStatus: 503,
          outcome: "refused",
        },
        {
          ...common,
          attempt: 3,
          code: "uncoded",
          httpStatus: 502,
          outcome: "refused",
        },
        {
          ...common,
          attempt: 4,
          code: null,
          httpStatus: null,
          outcome: "succeeded",
        },
      ]);
    }).pipe(
      Effect.provideService(
        Console.Console,
        new Proxy(base, {
          get(target, property: keyof Console.Console) {
            return property === "log"
              ? (...args: unknown[]) => lines.push(...args)
              : target[property];
          },
        })
      )
    );
  })
);

it.effect.prop(
  "only permanent uncoded spawn statuses are stamped as immediate rejections",
  {
    status: Schema.Literals([
      400, 401, 403, 404, 408, 409, 413, 418, 422, 425, 429, 500, 503,
    ]),
  },
  ({ status }) =>
    Effect.gen(function* spawnStatus() {
      const response = { status, text: "Uncoded manager failure" };

      const denial = yield* requireSuccess(
        entry.peonId,
        "spawn",
        response
      ).pipe(Effect.flip);

      const other = yield* requireSuccess(
        entry.peonId,
        "resume",
        response
      ).pipe(Effect.flip);

      expect(denial.code).toBe(
        [400, 404, 409, 413, 422].includes(status)
          ? "BoxSpawnRejected"
          : undefined
      );
      expect(denial.httpStatus).toBe(status);
      expect(other.code).toBeUndefined();
    })
);

it.effect(
  "an interrupted prompt replays the same box request and accounts usage once",
  () =>
    Effect.gen(function* interrupted() {
      const world = fixture();
      yield* world.host().initialize(entry, template, false);
      world.crash();
      yield* world
        .host()
        .command("prompt", "turn-1", "PROMPT", { text: "Edit a file" })
        .pipe(Effect.exit);

      expect(world.read()?.report.state).toBe("running");
      expect(world.read()?.pending?.requestId).toBe("turn-1");
      expect(world.alarm()).not.toBeNull();

      const boxRequestId = world.read()?.pending?.boxRequestId;
      const resumed = yield* world.host().idle();

      const repeated = yield* world
        .host()
        .command("prompt", "turn-1", "PROMPT", { text: "Edit a file" });

      expect(resumed.usage).toStrictEqual(turn.usage);
      expect(repeated).toStrictEqual(resumed);
      expect(
        world.calls
          .filter(({ operation }) => operation === "prompt")
          .map(({ body }) => body?.requestId)
      ).toStrictEqual([boxRequestId, boxRequestId]);

      const conflict = yield* world
        .host()
        .command("prompt", "turn-1", "PROMPT", { text: "Different work" })
        .pipe(Effect.flip);

      expect(conflict.reason).toContain("different input");
    })
);

it.effect(
  "sleep arms only the hibernate alarm, then hibernation disarms it until mail wakes the peon",
  () =>
    Effect.gen(function* sleep() {
      const world = fixture();
      const initial = yield* world.host().initialize(entry, template, false);
      const idleAt = yield* Clock.currentTimeMillis;

      expect(initial.state).toBe("idle");
      expect(initial.bytes).toEqual({ home: 20, snapshot: 0, work: 10 });
      expect(initial.processes).toBe(1);
      expect(world.alarm()).toBe(idleAt + 60_000);

      yield* TestClock.adjust("60 seconds");
      yield* world.host().idle();
      expect(world.read()?.report.state).toBe("suspended");
      expect(world.read()?.report.bytes).toEqual({
        home: 20,
        snapshot: 0,
        work: 10,
      });
      expect(world.read()?.report.processes).toBe(0);
      expect(world.alarm()).toBe(idleAt + 86_400_000);

      yield* TestClock.adjust("24 hours");
      yield* world.host().idle();
      expect(world.read()?.report.state).toBe("hibernated");
      expect(world.read()?.report.bytes).toEqual({
        home: 0,
        snapshot: 30,
        work: 0,
      });
      expect(world.read()?.report.processes).toBe(0);
      expect(world.alarm()).toBeNull();

      yield* world.host().command("prompt", "mail-1", "PROMPT", {
        defer: true,
        mail: true,
        sender: entry.owner,
        text: "Continue",
      });
      expect(world.read()?.pending?.requestId).toBe("mail-1");
      expect(world.alarm()).not.toBeNull();

      yield* world.host().idle();
      expect(world.read()?.report.state).toBe("idle");
      expect(world.replies).toStrictEqual(["mail-1"]);
      expect(world.read()?.report.lastTurn?.resumeMs).toBe(25);
      expect(world.read()?.report.bytes).toEqual({
        home: 20,
        snapshot: 0,
        work: 10,
      });
      expect(world.read()?.report.processes).toBe(1);
    })
);

it.effect(
  "a box failure records BOX_LOST and keeps its durable request for the next alarm",
  () =>
    Effect.gen(function* lost() {
      const world = fixture();
      yield* world.host().initialize(entry, template, false);
      world.fail();
      yield* world
        .host()
        .command("prompt", "lost-1", "PROMPT", { text: "Resume safely" })
        .pipe(Effect.flip);

      expect(world.read()?.report.state).toBe("suspended");
      expect(world.read()?.report.fault).toContain("disappeared");
      expect(world.read()?.pending?.requestId).toBe("lost-1");
      expect(world.alarm()).not.toBeNull();

      const report = yield* world.host().idle();
      expect(report.state).toBe("idle");
      expect(report.fault).toBeNull();
      expect(report.usage).toStrictEqual(turn.usage);
    })
);
