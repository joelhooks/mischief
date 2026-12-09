import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { DeskLease, DeskWakeResult } from "@mischief/core/desk-wake";
import {
  Console,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Redacted,
  Schedule,
  Schema,
  Tracer,
} from "effect";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpRouter,
  HttpServer,
} from "effect/http";
import { TestClock } from "effect/testing";
import { vi } from "vitest";

import { deskHostClient } from "../../worker/src/desk-host-client.js";
import {
  asleep,
  DeskHost as WorkerDeskHost,
  deskTurn,
} from "../../worker/src/desk-waker-machine.js";
import { deskHostRoutes } from "../src/desk-host-http.js";
import { DeskHost } from "../src/desk-host.js";
import { Restore, restoreCommand } from "../src/desk-restore.js";
import type { RestoreReceipt } from "../src/desk-restore.js";

const desk = "sample/desk";

const base = `/v1/desks/${encodeURIComponent(desk)}`;

it.effect(
  "desk host authenticates both routes before probing or restoring and validates SSH argv inputs",
  () =>
    Effect.gen(function* authBoundary() {
      const calls: string[] = [];

      const dir = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const restore = Layer.succeed(
        Restore,
        Restore.of({
          run: (name, messageId) =>
            Effect.sync(() => {
              calls.push(messageId ?? "probe");

              return { name, reason: "receipt", result: "restored" };
            }),
        })
      );

      yield* HttpRouter.serve(deskHostRoutes(Redacted.make("desk-secret")), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(DeskHost.layer(dir).pipe(Layer.provide(restore))),
        Layer.build
      );

      const post = (messageId: string, auth: string, url = `${base}/wake`) =>
        HttpClient.post(url, {
          body: HttpBody.jsonUnsafe({ messageId }),
          headers: { authorization: auth },
        });

      const auth = "Bearer desk-secret";
      expect((yield* post("id", "Bearer wrong")).status).toBe(401);
      expect((yield* HttpClient.get(`${base}/lease`)).status).toBe(401);
      expect((yield* post("id;id", auth)).status).toBe(400);
      expect(
        (yield* HttpClient.post(`${base}/wake`, {
          headers: { authorization: auth },
          body: HttpBody.jsonUnsafe({
            messageId: "id",
            retryableRefusals: true,
          }),
        })).status
      ).toBe(400);
      expect(
        (yield* post("id", auth, "/v1/desks/sample%2Fdesk%3Bid/wake")).status
      ).toBe(400);
      expect(calls).toEqual([]);

      const wake = yield* post("id", auth);
      expect(wake.status).toBe(200);
      expect(yield* wake.json).toEqual({
        reason: "receipt",
        result: "restored",
      });

      const lease = yield* HttpClient.get(`${base}/lease`, {
        headers: { authorization: auth },
      });

      expect(yield* lease.json).toEqual({ live: false });
      expect(calls).toEqual(["probe", "id", "probe"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer)),
      Effect.provideService(Tracer.DisablePropagation, true)
    )
);

it.effect(
  "successful and lost wakes replay their local receipts across host restart; failed ids remain retryable",
  () =>
    Effect.gen(function* restartHost() {
      const dir = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const calls: (string | undefined)[] = [];
      let live = false;
      let fails = true;

      const restore = Layer.succeed(
        Restore,
        Restore.of({
          run: (name, messageId) =>
            Effect.sync((): RestoreReceipt => {
              calls.push(messageId);

              if (messageId === undefined) {
                return {
                  name,
                  reason: "probe",
                  result: live ? "alreadyLive" : "restored",
                };
              }

              return {
                name,
                reason: "restore receipt",
                result: fails ? "failed" : "restored",
              };
            }),
        })
      );

      const request = (id: string) =>
        DeskHost.use(({ wake }) => wake(desk, id)).pipe(
          Effect.provide(DeskHost.layer(dir).pipe(Layer.provide(restore)))
        );

      expect((yield* request("trigger")).result).toBe("failed");
      fails = false;
      const restored = yield* request("trigger");
      expect(restored.result).toBe("restored");
      live = true;
      expect(yield* request("trigger")).toEqual(restored);
      const lost = yield* request("lost-id");
      expect(lost.result).toBe("lost");
      live = false;
      expect(yield* request("lost-id")).toEqual(lost);
      expect(calls).toEqual([undefined, "trigger", "trigger", undefined]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "keeps an opted-out machine refusal retryable and does not cache refused or in-flight outcomes",
  () =>
    Effect.gen(function* musterVerdicts() {
      const dir = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const calls: (string | undefined)[] = [];
      let probeRefused = true;
      let concurrentReady = false;

      const restore = Layer.succeed(
        Restore,
        Restore.of({
          run: (name, messageId) =>
            Effect.sync((): RestoreReceipt => {
              calls.push(messageId);

              if (messageId === undefined) {
                if (probeRefused) {
                  return {
                    name,
                    permanent: false,
                    ready: false,
                    reason: "Machine not opted in",
                    result: "refused",
                  };
                }

                return {
                  name,
                  ready: concurrentReady,
                  reason: null,
                  result: concurrentReady ? "alreadyLive" : "restored",
                };
              }

              if (messageId === "launch-refused") {
                return {
                  name,
                  messageId,
                  permanent: true,
                  ready: false,
                  reason: "Row is pinned",
                  result: "refused",
                };
              }

              if (messageId === "concurrent") {
                return concurrentReady
                  ? {
                      name,
                      messageId,
                      ready: true,
                      reason: null,
                      result: "alreadyLive",
                    }
                  : {
                      name,
                      messageId,
                      ready: false,
                      reason: "wake in progress",
                      result: "failed",
                    };
              }

              return {
                name,
                messageId,
                ready: true,
                reason: null,
                result: "restored",
              };
            }),
        })
      );

      const request = (id: string) =>
        DeskHost.use(({ wake }) => wake(desk, id, true)).pipe(
          Effect.provide(DeskHost.layer(dir).pipe(Layer.provide(restore)))
        );

      const refusedLease = yield* DeskHost.use(({ lease }) =>
        lease(desk, true)
      ).pipe(Effect.provide(DeskHost.layer(dir).pipe(Layer.provide(restore))));

      expect(refusedLease).toEqual({
        permanent: false,
        reason: "Machine not opted in (Muster permanent=false)",
      });
      const refused = yield* request("probe-refused");
      expect(refused).toEqual({
        permanent: false,
        ready: false,
        reason: "Machine not opted in (Muster permanent=false)",
        result: "failed",
      });
      probeRefused = false;
      expect(yield* request("probe-refused")).toMatchObject({
        ready: true,
        result: "restored",
      });
      expect(yield* request("launch-refused")).toMatchObject({
        permanent: true,
        reason: "Row is pinned (Muster permanent=true)",
        result: "failed",
      });
      expect(yield* request("concurrent")).toEqual({
        inProgress: true,
        ready: false,
        reason: "wake in progress",
        result: "failed",
      });
      concurrentReady = true;
      expect(yield* request("concurrent")).toMatchObject({
        ready: true,
        result: "restored",
      });
      expect(calls).toEqual([
        undefined,
        undefined,
        undefined,
        "probe-refused",
        undefined,
        "launch-refused",
        undefined,
        "concurrent",
        "concurrent",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const refusalCommand = `
const [kind, site, dir, ...args] = process.argv.slice(1);
const fs = require('node:fs');
const receiptLine = receipt => JSON.stringify(receipt) + '\\n';
const name = args[args.indexOf('--name') + 1];
const probe = args[0] === '--dry-run';
const messageId = probe ? null : args[args.indexOf('--message-id') + 1];
if ((site === 'wake' && probe) || (site === 'wake-probe' && !probe)) {
  const started = kind === 'wrong-desk-once' && fs.existsSync(dir + '/fake-muster-started');
  process.stdout.write(receiptLine({name, messageId, reason: null, result: started ? 'alreadyLive' : 'restored'}));
} else if (kind === 'banner-once' || kind === 'wrong-desk-once') {
  const record = dir + '/fake-muster-started';
  if (!fs.existsSync(record)) {
    fs.writeFileSync(record, messageId);
    if (kind === 'banner-once') process.stdout.write('Welcome to the host\\n');
    else {
      process.stdout.write(receiptLine({name: 'other/desk', messageId, reason: null, result: 'restored'}));
      process.exit(0);
    }
  } else if (fs.readFileSync(record, 'utf8') !== messageId) {
    process.exit(77);
  } else if (kind === 'wrong-desk-once') {
    process.stdout.write(receiptLine({name, messageId, reason: 'Muster final lease check refused', permanent: true, result: 'refused'}));
    process.exit(2);
  }
  process.stdout.write(receiptLine({name, messageId, reason: 'original restore result', ready: true, result: 'restored'}));
} else if (kind.startsWith('failed-')) {
  process.stdout.write(receiptLine({name, messageId, reason: 'run failed', permanent: kind === 'failed-true', result: 'failed'}));
  process.exitCode = 1;
} else if (kind === 'empty' || kind === 'partial' || kind === 'ssh') {
  process.exitCode = kind === 'ssh' ? 255 : 2;
  if (kind === 'partial') process.stdout.write('{"result": "refu');
} else if (kind === 'signal') {
  process.kill(process.pid, 'SIGKILL');
} else if (kind === 'timeout') {
  fs.writeFileSync(dir + '/pid-' + (messageId ?? 'probe'), String(process.pid));
  setInterval(() => {}, 1000);
} else if (kind === 'in-progress') {
  process.stdout.write(receiptLine({name, messageId, reason: 'wake in progress', result: 'failed'}));
  process.exitCode = 1;
} else if (['lf', 'crlf', 'trailing', 'no-lf', 'no-lf-trailing'].includes(kind)) {
  const receipt = {name, messageId, reason: null, result: 'restored'};
  const ending = {lf: '\\n', crlf: '\\r\\n', trailing: '\\n \\t', 'no-lf': '', 'no-lf-trailing': ' \\t'}[kind];
  process.stdout.write(JSON.stringify(receipt) + ending);
} else {
  const receipt = {name, messageId, reason: 'Muster refused this desk', result: 'refused'};
  if (kind === 'garbage') receipt.permanent = 'false';
  else if (kind === 'unknown') receipt.result = 'maybe';
  else if (kind === 'wrong-desk') receipt.name = 'other/desk';
  else if (kind === 'wrong-id') receipt.messageId = 'other-id';
  else if (kind === 'long') {
    receipt.reason = 'Bearer secret-value\t' + (fs.existsSync(dir + '/lease-seen') ? '🧭' : '🪤').repeat(700);
    fs.writeFileSync(dir + '/lease-seen', '1');
    receipt.permanent = false;
    receipt.futureField = 'ignored';
  } else if (kind === 'missing' || kind === 'malformed' || kind === 'wrong-exit') {
    receipt.futureField = 'ignored';
  } else receipt.permanent = JSON.parse(kind);
  if (kind === 'garbage') process.stderr.write('private material ' + 'z'.repeat(2000) + ' Permission denied (publickey) secret-tail');
  process.stdout.write(kind === 'malformed' ? '{\\n' : receiptLine(receipt));
  process.exitCode = kind === 'wrong-exit' ? 1 : 2;
}`;

for (const site of ["lease", "wake", "wake-probe"] as const) {
  it.live(
    `${site}: explicit false and invalid receipts are retryable, while true, missing and null refusals stop`,
    () =>
      Effect.gen(function* refusalBoundary() {
        const dir = yield* FileSystem.FileSystem.use((fs) =>
          fs.makeTempDirectoryScoped()
        );

        for (const kind of [
          "true",
          "false",
          "missing",
          "null",
          "garbage",
          "unknown",
          "malformed",
          "wrong-desk",
          "wrong-exit",
          ...(site === "wake" ? ["wrong-id"] : []),
        ]) {
          const host = bridge(kind, site, dir);
          const permanent = ["true", "missing", "null"].includes(kind);

          const invalidReceipt =
            kind.startsWith("wrong-") ||
            ["garbage", "unknown", "malformed"].includes(kind);

          const hint =
            kind === "garbage"
              ? "Permission denied (publickey)"
              : "[stderr redacted]";

          let reason = `Muster refused this desk (Muster permanent=${kind})`;

          if (kind.startsWith("wrong-")) {
            reason =
              "Restore receipt did not match the command exit, desk or message id. Check the Muster version and journal before retrying the same message id.";
          } else if (["garbage", "unknown", "malformed"].includes(kind)) {
            reason = `Restore exited 2 without a valid Muster receipt: ${hint}. Check MISCHIEF_DESK_RESTORE_CMD before retrying the same message id.`;
          }

          if (site === "lease") {
            expect(
              yield* DeskHost.use(({ lease }) => lease(desk, true)).pipe(
                Effect.provide(host)
              )
            ).toEqual(
              invalidReceipt
                ? { invalidReceipt: true, reason }
                : { permanent, reason }
            );
          } else {
            const failure = { reason, result: "failed" };

            expect(
              yield* DeskHost.use(({ wake }) =>
                wake(desk, `trigger-${kind}`, true)
              ).pipe(Effect.provide(host))
            ).toEqual(invalidReceipt ? failure : { ...failure, permanent });
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  );
}

const commandLayer = (kind: string, site: string, dir: string) =>
  restoreCommand(
    [process.execPath, "-e", refusalCommand, "--", kind, site, dir],
    12
  );

const bridge = (kind: string, site: string, dir: string) =>
  DeskHost.layer(dir).pipe(Layer.provide(commandLayer(kind, site, dir)));

const serve = (kind: string, site: string, dir: string) =>
  HttpRouter.serve(deskHostRoutes(Redacted.make("desk-secret")), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(Layer.provide(bridge(kind, site, dir)), Layer.build);

const headers = {
  authorization: "Bearer desk-secret",
  "x-desk-wake-protocol": "2",
};

const leaseRequest = HttpClient.get(`${base}/lease`, { headers });

const wakeRequest = (messageId: string) =>
  HttpClient.post(`${base}/wake`, {
    body: HttpBody.jsonUnsafe({ messageId }),
    headers,
  });

it.effect(
  "empty or partial stdout, SSH exit 255, and signal kill keep a 502 lease and a retryable wake",
  () =>
    Effect.gen(function* transportFailures() {
      for (const [kind, diagnostic] of [
        ["empty", "exited 2 without a complete receipt line"],
        ["partial", "exited 2 without a complete receipt line"],
        ["ssh", "exited 255"],
        ["signal", "could not run to completion"],
      ] as const) {
        for (const site of ["transport", "wake"]) {
          yield* Effect.scoped(
            Effect.gen(function* requestWithoutReceipt() {
              const dir = yield* FileSystem.FileSystem.use((fs) =>
                fs.makeTempDirectoryScoped()
              );

              yield* serve(kind, site, dir);

              if (site === "transport") {
                expect((yield* leaseRequest).status).toBe(502);
              }

              const wake = yield* wakeRequest(`trigger-${kind}`);
              expect(wake.status).toBe(200);

              const result = yield* wake.json.pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(DeskWakeResult))
              );

              expect(result.result).toBe("failed");
              expect(result.permanent).toBeUndefined();
              expect(result.reason).toContain(diagnostic);
            })
          ).pipe(Effect.provide(NodeHttpServer.layerTest));
        }
      }
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(Tracer.DisablePropagation, true)
    )
);

it.effect(
  "restore deadlines remain BridgeFailure and reap both probe and wake children",
  () =>
    Effect.gen(function* timeout() {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const layer = commandLayer("timeout", "transport", dir);

      for (const [id, duration] of [
        [undefined, "15 seconds"],
        ["trigger-timeout", "150 seconds"],
      ] as const) {
        const pending = yield* Restore.use((restore) =>
          restore.run(desk, id)
        ).pipe(Effect.provide(layer), Effect.flip, Effect.forkChild);

        const pid = yield* fs
          .readFileString(`${dir}/pid-${id ?? "probe"}`)
          .pipe(
            Effect.retry({
              schedule: Schedule.spaced("20 millis"),
              times: 100,
            }),
            Effect.map(Number),
            TestClock.withLive
          );

        expect(pid).toBeGreaterThan(1);
        expect(process.kill(pid, 0)).toBe(true);
        yield* TestClock.adjust(duration);

        const failure = yield* Fiber.join(pending);

        expect(failure._tag).toBe("BridgeFailure");
        expect(failure).toMatchObject({ status: 502 });
        expect(failure.message).toContain("timed out");
        yield* Effect.try({
          try: () => process.kill(pid, 0),
          catch: (cause) => ({ cause }),
        }).pipe(
          Effect.matchEffect({
            onFailure: ({ cause }) =>
              Schema.is(Schema.Struct({ code: Schema.Literal("ESRCH") }))(cause)
                ? Effect.void
                : Effect.die(cause),
            onSuccess: () => Effect.fail("Child still running"),
          }),
          Effect.retry({ schedule: Schedule.spaced("20 millis"), times: 100 }),
          TestClock.withLive
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "lease and wake-probe refusals keep the same message through the real bridge to wake-failed",
  () =>
    Effect.gen(function* bridgeThroughBackoff() {
      const dir = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      yield* serve("long", "wake-probe", dir);

      const client = yield* HttpClient.HttpClient;

      const prefix = "Bearer [redacted] ";
      const suffix = " (Muster permanent=false)";
      const pairs = Math.floor((512 - prefix.length - suffix.length) / 2);
      const leaseReason = `${prefix}${"🪤".repeat(pairs)}${suffix}`;
      const restoreReason = `${prefix}${"🧭".repeat(pairs)}${suffix}`;

      const readLease = Effect.gen(function* leaseBeforeRetry() {
        const lease = yield* leaseRequest;

        expect(lease.status).toBe(200);

        const receipt = yield* lease.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(DeskLease))
        );

        expect(receipt).toEqual({ permanent: false, reason: leaseReason });

        return receipt;
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.orDie
      );

      const readWake = (id: string) =>
        wakeRequest(id).pipe(
          Effect.orDie,
          Effect.flatMap((wake) => wake.json),
          Effect.flatMap(Schema.decodeUnknownEffect(DeskWakeResult)),
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.orDie
        );

      const calls: string[] = [];

      const host = WorkerDeskHost.of({
        leaseLive: () => readLease,
        wake: (_name, id) =>
          Effect.sync(() => calls.push(id)).pipe(Effect.andThen(readWake(id))),
      });

      let state = yield* deskTurn({
        name: desk,
        now: 0,
        messageId: "trigger",
        state: { ...asleep, state: "reading" },
      }).pipe(Effect.provideService(WorkerDeskHost, host));

      for (const [attempt, time] of [
        0, 300_000, 1_500_000, 5_100_000,
      ].entries()) {
        yield* TestClock.setTime(time);
        state = yield* deskTurn({
          name: desk,
          now: time,
          messageId: undefined,
          state,
        }).pipe(Effect.provideService(WorkerDeskHost, host));
        expect(state).toMatchObject({
          attempts: attempt + 1,
          messageId: "trigger",
          lastRefusal: {
            messageId: "trigger",
            name: desk,
            permanent: false,
            reason: attempt === 0 ? leaseReason : restoreReason,
          },
          reason: attempt === 0 ? leaseReason : restoreReason,
          state: attempt === 3 ? "wake-failed" : "backoff",
        });
      }

      expect(calls).toEqual(["trigger", "trigger", "trigger"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer)),
      Effect.provideService(Tracer.DisablePropagation, true)
    )
);

it.effect(
  "a contaminated message receipt backs off and recovers the original Muster result using the same id",
  () =>
    Effect.gen(function* retryCorruptReceipt() {
      const dir = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      yield* serve("banner-once", "wake", dir);

      const client = yield* HttpClient.HttpClient;

      const host = WorkerDeskHost.of({
        leaseLive: () => Effect.succeed(null),
        wake: (_name, id) =>
          wakeRequest(id).pipe(
            Effect.flatMap((response) => response.json),
            Effect.flatMap(Schema.decodeUnknownEffect(DeskWakeResult)),
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.orDie
          ),
      });

      const turn = (now: number, state: typeof asleep, messageId?: string) =>
        deskTurn({ messageId, name: desk, now, state }).pipe(
          Effect.provideService(WorkerDeskHost, host)
        );

      const queued = yield* turn(0, asleep, "trigger-banner");
      const backoff = yield* turn(0, queued);
      expect(backoff).toMatchObject({
        alarmAt: 300_000,
        attempts: 1,
        messageId: "trigger-banner",
        state: "backoff",
      });
      expect(backoff.reason).toContain("without a valid Muster receipt");
      expect(backoff.reason).not.toContain("Welcome to the host");
      yield* TestClock.setTime(300_000);
      expect(yield* turn(300_000, backoff)).toMatchObject({
        attempts: 2,
        messageId: "trigger-banner",
        ready: true,
        reason: "original restore result",
        state: "reading",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer)),
      Effect.provideService(Tracer.DisablePropagation, true)
    )
);

const LegacyDeskLease = Schema.Union([
  Schema.Struct({ live: Schema.Boolean }),
  Schema.Struct({ permanent: Schema.Literal(true), reason: Schema.String }),
]);

it.effect(
  "legacy and ambiguous headers stay terminal while version 3 and HTTP whitespace negotiate retry",
  () =>
    Effect.gen(function* legacyClient() {
      const dir = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const output = yield* Console.Console;

      const log = yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(output, "log").mockImplementation(() => {})),
        (mock) =>
          Effect.sync(() => {
            mock.mockRestore();
          })
      );

      yield* serve("false", "wake-probe", dir);

      for (const [versions, permanent] of [
        [[], true],
        [["3"], false],
        [["3garbage"], true],
        [["2", "2"], true],
        [["2 "], false],
      ] as const) {
        const requestHeaders = new Headers({
          authorization: headers.authorization,
        });

        for (const version of versions) {
          requestHeaders.append("x-desk-wake-protocol", version);
        }

        const reason = "Muster refused this desk (Muster permanent=false)";

        log.mockClear();
        const line = `desk_wake_protocol=${permanent ? "legacy" : "v2"}`;

        const lease = yield* HttpClient.get(`${base}/lease`, {
          headers: requestHeaders,
        });

        expect(log.mock.calls).toEqual([[line]]);

        const wake = yield* HttpClient.post(`${base}/wake`, {
          headers: requestHeaders,
          body: HttpBody.jsonUnsafe({ messageId: "legacy" }),
        });

        expect(log.mock.calls).toEqual([[line], [line]]);

        expect(lease.status).toBe(200);
        expect(wake.status).toBe(200);
        const schema = permanent ? LegacyDeskLease : DeskLease;

        expect(
          yield* lease.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(schema))
          )
        ).toEqual({ permanent, reason });
        expect(yield* wake.json).toEqual({
          permanent,
          reason,
          result: "failed",
        });
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer)),
      Effect.provideService(Tracer.DisablePropagation, true)
    )
);

it.effect(
  "Muster failed results remain ordinary failures regardless of the permanence field",
  () =>
    Effect.gen(function* failedNotRefused() {
      for (const permanent of [false, true]) {
        yield* Effect.scoped(
          Effect.gen(function* failedRun() {
            const dir = yield* FileSystem.FileSystem.use((fs) =>
              fs.makeTempDirectoryScoped()
            );

            yield* serve(`failed-${permanent}`, "wake-probe", dir);
            expect((yield* leaseRequest).status).toBe(502);
            const wake = yield* wakeRequest("failed-trigger");
            expect(wake.status).toBe(200);
            expect(yield* wake.json).toEqual({
              reason: `run failed (Muster permanent=${permanent})`,
              result: "failed",
            });
          })
        ).pipe(Effect.provide(NodeHttpServer.layerTest));
      }
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(Tracer.DisablePropagation, true)
    )
);

it.effect(
  "legacy clients retain their 502 lease and retryable or in-progress wake outcomes",
  () =>
    Effect.gen(function* legacyFailures() {
      for (const kind of [
        "malformed",
        "unknown",
        "wrong-desk",
        "wrong-exit",
        "empty",
        "ssh",
        "in-progress",
      ]) {
        yield* Effect.scoped(
          Effect.gen(function* legacyRequest() {
            const dir = yield* FileSystem.FileSystem.use((fs) =>
              fs.makeTempDirectoryScoped()
            );

            yield* serve(kind, "legacy", dir);
            const legacy = { authorization: headers.authorization };

            const lease = yield* HttpClient.get(`${base}/lease`, {
              headers: legacy,
            });

            const wake = yield* HttpClient.post(`${base}/wake`, {
              headers: legacy,
              body: HttpBody.jsonUnsafe({ messageId: "legacy" }),
            });

            expect(lease.status).toBe(502);
            expect(wake.status).toBe(200);

            const result = yield* wake.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(DeskWakeResult))
            );

            expect(result.result).toBe("failed");
            expect(result.permanent).toBeUndefined();
            expect(result.inProgress).toBe(
              kind === "in-progress" ? true : undefined
            );
          })
        ).pipe(Effect.provide(NodeHttpServer.layerTest));
      }
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(Tracer.DisablePropagation, true)
    )
);

it.effect(
  "a direct service call defaults to legacy refusals, without a protocol header",
  () =>
    Effect.gen(function* serviceDefaults() {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();

      yield* DeskHost.use((host) =>
        Effect.gen(function* checkDefaults() {
          expect(yield* host.lease(desk)).toMatchObject({ permanent: true });
          expect(yield* host.wake(desk, "legacy")).toMatchObject({
            permanent: true,
            result: "failed",
          });
          expect(yield* host.lease(desk, true)).toMatchObject({
            permanent: false,
          });
          expect((yield* host.wake(desk, "modern", true)).permanent).toBe(
            false
          );
        })
      ).pipe(Effect.provide(bridge("false", "lease", dir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "the Worker client decodes a bad receipt from the real HTTP lease route",
  () =>
    Effect.gen(function* invalidOverHttp() {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();

      yield* serve("malformed", "lease", dir);
      // @effect-diagnostics-next-line unstableApiUsage:off -- Read the ephemeral loopback listener address for the production client.
      const { address } = yield* HttpServer.HttpServer;
      // @effect-diagnostics-next-line unstableApiUsage:off -- Render the loopback listener origin for Fetch.
      const origin = HttpServer.formatAddress(address);

      // @effect-diagnostics-next-line asyncFunction:off -- The loopback adapter implements the platform fetch Promise boundary.
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);

        // @effect-diagnostics-next-line globalFetch:off -- Inject the platform Fetch boundary while preserving the real HTTP client and server.
        return await globalThis.fetch(
          new Request(new URL(new URL(request.url).pathname, origin), request)
        );
      };

      expect(
        yield* deskHostClient("desk-secret")
          .leaseLive(desk)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
      ).toEqual({
        invalidReceipt: true,
        reason:
          "Restore exited 2 without a valid Muster receipt: [stderr redacted]. Check MISCHIEF_DESK_RESTORE_CMD before retrying the same message id.",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer)),
      Effect.provideService(Tracer.DisablePropagation, true)
    )
);

it.effect(
  "restore accepts a complete receipt with LF, CRLF, trailing whitespace or no newline",
  () =>
    Effect.gen(function* alternateFraming() {
      for (const kind of [
        "lf",
        "crlf",
        "trailing",
        "no-lf",
        "no-lf-trailing",
      ]) {
        const receipt = yield* Restore.use((restore) =>
          restore.run(desk, "framed-id")
        ).pipe(Effect.provide(commandLayer(kind, "framing", ".")));

        expect(receipt).toMatchObject({
          name: desk,
          messageId: "framed-id",
          result: "restored",
        });
      }
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "a wrong-desk receipt retries the original id and honors Muster’s final eligibility refusal",
  () =>
    Effect.gen(function* retryWrongDesk() {
      const dir = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      yield* serve("wrong-desk-once", "wake", dir);
      const invalid = yield* wakeRequest("original-id");

      const rejected = yield* invalid.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(DeskWakeResult))
      );

      expect(rejected.result).toBe("failed");
      expect(rejected.permanent).toBeUndefined();
      expect(rejected.reason).toContain("did not match");

      const retry = yield* wakeRequest("original-id");
      expect(yield* retry.json).toEqual({
        permanent: true,
        reason: "Muster final lease check refused (Muster permanent=true)",
        result: "failed",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer)),
      Effect.provideService(Tracer.DisablePropagation, true)
    )
);

const command = `
const args = process.argv.slice(1);
const name = args[args.indexOf('--name') + 1];
const messageId = args[args.indexOf('--message-id') + 1];
if (process.env.RATKING_EXIT_WHEN_DRAINED !== '12') process.exit(77);
if (args[0] === '--dry-run') {
  if (args.length !== 3) process.exit(77);
  console.log(JSON.stringify({ name, messageId: null, result: 'alreadyLive', reason: 'held' }));
} else if (messageId === 'transport') {
  process.stderr.write('private material ' + 'x'.repeat(1200) + ' Permission denied (publickey) more private material');
  process.exitCode = 255;
} else {
  if (args[args.indexOf('--exit-when-drained') + 1] !== '12') process.exit(77);
  const result = messageId === 'refusal' ? 'refused' : messageId === 'failure' ? 'failed' : 'restored';
  console.log(JSON.stringify({ name, messageId, result, ready: result === 'restored', permanent: result === 'refused' ? false : null, reason: null, extra: 'accepted' }));
  process.exitCode = result === 'restored' ? 0 : result === 'refused' ? 2 : 1;
}`;

it.live(
  "command adapter passes the dry-run and drain argv, checks exit receipts, and redacts a transport failure",
  () =>
    Effect.gen(function* adapter() {
      const restore = yield* Restore;
      expect((yield* restore.run(desk)).result).toBe("alreadyLive");

      for (const [id, result] of [
        ["success", "restored"],
        ["refusal", "refused"],
        ["failure", "failed"],
      ] as const) {
        expect(yield* restore.run(desk, id)).toMatchObject({
          ready: result === "restored",
          reason: null,
          result,
        });
      }

      const transport = yield* restore.run(desk, "transport").pipe(Effect.flip);
      expect(transport.message).toContain("255: Permission denied (publickey)");
      expect(transport.message).not.toContain("private material");
    }).pipe(
      Effect.provide(
        restoreCommand([process.execPath, "-e", command, "--"], 12).pipe(
          Layer.provide(NodeServices.layer)
        )
      )
    )
);
