import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { DeskLease, DeskWakeResult } from "@mischief/core/desk-wake";
import {
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Redacted,
  Schema,
  Tracer,
} from "effect";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import { TestClock } from "effect/testing";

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
        DeskHost.use(({ wake }) => wake(desk, id)).pipe(
          Effect.provide(DeskHost.layer(dir).pipe(Layer.provide(restore)))
        );

      const refusedLease = yield* DeskHost.use(({ lease }) => lease(desk)).pipe(
        Effect.provide(DeskHost.layer(dir).pipe(Layer.provide(restore)))
      );

      expect(refusedLease).toEqual({
        permanent: false,
        reason: "Machine not opted in (Muster permanent=false)",
      });
      const refused = yield* request("probe-refused");
      expect(refused).toEqual({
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
const [kind, site, ...args] = process.argv.slice(1);
const name = args[args.indexOf('--name') + 1];
const probe = args[0] === '--dry-run';
const messageId = probe ? null : args[args.indexOf('--message-id') + 1];
if ((site === 'wake' && probe) || (site === 'wake-probe' && !probe)) {
  console.log(JSON.stringify({name, messageId, reason: null, result: 'restored'}));
} else if (kind === 'empty' || kind === 'partial' || kind === 'ssh') {
  process.exitCode = kind === 'ssh' ? 255 : 2;
  if (kind === 'partial') process.stdout.write('{"result": "refu');
} else if (kind === 'signal') {
  process.kill(process.pid, 'SIGKILL');
} else if (kind === 'timeout') {
  setInterval(() => {}, 1000);
} else {
  const receipt = {name, messageId, reason: 'Muster refused this desk', result: 'refused'};
  if (kind === 'garbage') receipt.permanent = 'false';
  else if (kind === 'unknown') receipt.result = 'maybe';
  else if (kind === 'wrong-desk') receipt.name = 'other/desk';
  else if (kind === 'wrong-id') receipt.messageId = 'other-id';
  else if (kind === 'long') {
    receipt.reason = 'Bearer secret-value\t' + 'x'.repeat(700);
    receipt.permanent = false;
    receipt.futureField = 'ignored';
  } else if (kind === 'missing' || kind === 'malformed' || kind === 'wrong-exit') {
    receipt.futureField = 'ignored';
  } else receipt.permanent = JSON.parse(kind);
  if (kind === 'garbage') process.stderr.write('private material ' + 'z'.repeat(2000) + ' Permission denied (publickey) secret-tail');
  console.log(kind === 'malformed' ? '{' : JSON.stringify(receipt));
  process.exitCode = kind === 'wrong-exit' ? 1 : 2;
}`;

for (const site of ["lease", "wake", "wake-probe"] as const) {
  it.live(
    `${site}: retries only explicit false and stops on missing, null, or invalid Muster receipts`,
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

          const hint =
            kind === "garbage"
              ? "Permission denied (publickey)"
              : "[stderr redacted]";

          let reason = `Muster refused this desk (Muster permanent=${kind})`;

          if (kind.startsWith("wrong-")) {
            reason =
              "Restore receipt did not match the command exit, desk or message id. Check the Muster version and journal before starting a new wake.";
          } else if (["garbage", "unknown", "malformed"].includes(kind)) {
            reason = `Restore exited 2 without a valid Muster receipt: ${hint}. Check MISCHIEF_DESK_RESTORE_CMD before starting a new wake.`;
          }

          if (site === "lease") {
            expect(
              yield* DeskHost.use(({ lease }) => lease(desk)).pipe(
                Effect.provide(host)
              )
            ).toEqual({
              permanent: kind !== "false",
              reason,
            });
          } else {
            const failure = { reason, result: "failed" };

            expect(
              yield* DeskHost.use(({ wake }) =>
                wake(desk, `trigger-${kind}`)
              ).pipe(Effect.provide(host))
            ).toEqual(
              kind === "false" ? failure : { ...failure, permanent: true }
            );
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  );
}

const bridge = (kind: string, site: string, dir: string) =>
  DeskHost.layer(dir).pipe(
    Layer.provide(
      restoreCommand(
        [process.execPath, "-e", refusalCommand, "--", kind, site],
        12
      )
    )
  );

const serve = (kind: string, site: string, dir: string) =>
  HttpRouter.serve(deskHostRoutes(Redacted.make("desk-secret")), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(Layer.provide(bridge(kind, site, dir)), Layer.build);

const headers = { authorization: "Bearer desk-secret" };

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
  "restore deadlines remain BridgeFailure for the lease probe and the message wake",
  () =>
    Effect.gen(function* timeout() {
      const restore = yield* Restore;

      for (const [id, duration] of [
        [undefined, "15 seconds"],
        ["trigger-timeout", "150 seconds"],
      ] as const) {
        const pending = yield* restore
          .run(desk, id)
          .pipe(Effect.flip, Effect.forkChild);

        yield* TestClock.adjust(duration);

        const failure = yield* Fiber.join(pending);

        expect(failure._tag).toBe("BridgeFailure");
        expect(failure).toMatchObject({ status: 502 });
        expect(failure.message).toContain("timed out");
      }
    }).pipe(
      Effect.provide(
        restoreCommand(
          [
            process.execPath,
            "-e",
            refusalCommand,
            "--",
            "timeout",
            "transport",
          ],
          12
        ).pipe(Layer.provide(NodeServices.layer))
      )
    )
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
      const reason = `${prefix}${"x".repeat(512 - prefix.length - suffix.length)}${suffix}`;

      const readLease = Effect.gen(function* leaseBeforeRetry() {
        const lease = yield* leaseRequest;

        expect(lease.status).toBe(200);

        const receipt = yield* lease.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(DeskLease))
        );

        expect(receipt).toEqual({ permanent: false, reason });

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
          reason,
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
