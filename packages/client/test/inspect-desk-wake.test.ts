import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Claims } from "@rat-king/mailbox-client/auth";
import { Console, Effect, Exit, FileSystem, Layer, Path, Schema } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { FetchHttpClient } from "effect/http";
import { vi } from "vitest";

import { inspectDeskWake } from "../src/inspect-desk-wake.js";
import { freshIdentity } from "./identity-fixture.js";

const operatorDid = "did:web:operator.ratking-fleet.invalid";

const origin = "https://worker.example.invalid";

const workerDid = "did:web:worker.example.invalid";

const args = [origin, workerDid, "example/desk"];

const usage =
  "Run node packages/client/dist/inspect-desk-wake.js <trusted HTTP(S) origin> <Worker DID> <project/desk>. Pass no credentials in the arguments.";

const unavailable =
  "inspectDeskWake did not reach the configured Worker origin.";

const unreadable =
  "inspectDeskWake did not return a valid desk wake inspection.";

const cases = [
  { kind: "missingArgs", requests: 0, error: usage },
  { kind: "badOrigin", requests: 0, error: usage },
  {
    kind: "badLease",
    requests: 0,
    error:
      "Could not load the wake operator identity. Check rat_king_fleet_operator on the authorized host and retry inspectDeskWake.",
  },
  {
    kind: "mismatch",
    requests: 0,
    error:
      "The operator lease did not contain the pinned Rat King operator DID. Check rat_king_fleet_operator on the authorized host before retrying inspectDeskWake.",
  },
  {
    kind: "badKey",
    requests: 0,
    error: "The wake operator identity has no usable signing key.",
  },
  { kind: "unsignedTransport", requests: 1, error: unavailable },
  {
    kind: "unsignedStatus",
    requests: 1,
    error:
      "Unsigned inspectDeskWake returned 403, expected 401. Check the Worker origin before retrying.",
  },
  {
    kind: "signing",
    requests: 1,
    error: "Could not sign the inspectDeskWake request.",
  },
  { kind: "signedTransport", requests: 2, error: unavailable },
  {
    kind: "signedStatus",
    requests: 2,
    error:
      "Signed inspectDeskWake returned 403, expected 200. Verify the Worker's operator grant, audience and desk wake configuration before retrying.",
  },
  { kind: "badJson", requests: 2, error: unreadable },
  { kind: "badSchema", requests: 2, error: unreadable },
  { kind: "success", requests: 2, error: undefined },
] as const;

type Scenario = (typeof cases)[number]["kind"];

const services = Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  SecureRandom.layerWebCrypto
);

const argsForOrigin = (kind: Scenario) =>
  kind === "badOrigin"
    ? ["https://usr:private@worker.example.invalid", workerDid, "example/desk"]
    : args;

const reply = (kind: Scenario, request: Request, hidden: string) => {
  const authorization = request.headers.get("authorization");

  if (authorization === null) {
    if (kind === "unsignedTransport") {
      return new Error(hidden);
    }

    return new Response(hidden, {
      status: kind === "unsignedStatus" ? 403 : 401,
    });
  }

  const why = `${hidden} ${authorization}`;

  if (kind === "signedTransport") {
    return new Error(why);
  }

  if (kind === "signedStatus") {
    return new Response(why, { status: 403 });
  }

  if (kind === "badJson") {
    return new Response(why);
  }

  if (kind === "badSchema") {
    return Response.json({ reason: why });
  }

  return Response.json({
    alarmAt: null,
    attempts: 2,
    consecutiveInvalidLeaseChecks: 4,
    consecutiveRetryableLeaseRefusals: 5,
    lastRefusal: {
      at: 123,
      messageId: "private-id",
      name: "example/desk",
      permanent: false,
      reason: why,
    },
    messageId: "private-id",
    pending: null,
    ready: null,
    reason: why,
    state: "backoff",
  });
};

it.effect.each(cases)(
  "$kind: prints only the fixed summary or error",
  ({ kind, requests, error }) =>
    Effect.gen(function* command() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();

      const identity = yield* freshIdentity(
        kind === "mismatch" ? "did:web:wrong.example.invalid" : operatorDid
      );

      const identityFile = path.join(dir, "identity.json");
      const executable = path.join(dir, "secrets.mjs");
      const secret = "synthetic-identity-secret";

      const value =
        kind === "badKey"
          ? { ...identity, signing: { ...identity.signing, x: "!" } }
          : identity;

      const lease =
        kind === "badLease" ? secret : JSON.stringify({ ...value, secret });

      yield* fs.writeFileString(identityFile, lease);
      yield* fs.writeFileString(
        executable,
        '#!/usr/bin/env node\nimport { readFileSync } from "node:fs";\nprocess.stdout.write(readFileSync(new URL("identity.json", import.meta.url)));\n'
      );
      yield* fs.chmod(executable, 0o700);

      if (kind === "signing") {
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(crypto.subtle, "sign")
              .mockRejectedValueOnce(new Error(secret))
          ),
          (mock) =>
            Effect.sync(() => {
              mock.mockRestore();
            })
        );
      }

      const output = yield* Console.Console;

      const { log, stderr } = yield* Effect.acquireRelease(
        Effect.sync(() => ({
          log: vi.spyOn(output, "log").mockImplementation(() => {}),
          stderr: vi.spyOn(output, "error").mockImplementation(() => {}),
        })),
        (mocks) =>
          Effect.sync(() => {
            mocks.log.mockRestore();
            mocks.stderr.mockRestore();
          })
      );

      const outbound: Request[] = [];

      // @effect-diagnostics-next-line asyncFunction:off -- The injected Fetch implements the platform Promise boundary.
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        outbound.push(request);

        const response = reply(
          kind,
          request,
          `${secret} ${identity.signing.d}`
        );

        if (response instanceof Error) {
          return await Promise.reject(response);
        }

        return response;
      };

      const argv = kind === "missingArgs" ? [] : argsForOrigin(kind);

      const result = yield* inspectDeskWake(argv, executable).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.exit
      );

      expect(outbound).toHaveLength(requests);

      const [unsigned, signed] = outbound;

      if (unsigned !== undefined) {
        expect(unsigned.url).toBe(`${origin}/inspectDeskWake`);
        expect(unsigned.method).toBe("POST");
        expect(unsigned.redirect).toBe("error");
        expect(unsigned.headers.has("authorization")).toBe(false);
      }

      const authorization = signed?.headers.get("authorization");

      if (error === undefined) {
        expect(authorization).toMatch(/^Bearer \S+$/u);
        expect(signed?.redirect).toBe("error");
        expect(signed?.url).toBe(`${origin}/inspectDeskWake`);

        const [, claims = ""] = (authorization ?? "").split(".");

        expect(
          yield* Schema.decodeEffect(Schema.fromJsonString(Claims))(
            Buffer.from(claims, "base64url").toString("utf-8")
          )
        ).toMatchObject({
          aud: `${workerDid}#mischief`,
          iss: operatorDid,
          lxm: "sh.mschf.mischief.inspectDeskWake",
        });
        expect(Exit.isSuccess(result)).toBe(true);
        expect(stderr.mock.calls).toEqual([]);
        expect(log.mock.calls).toEqual([
          [
            '{"invalidLeaseCount":4,"lastRefusalAtPresent":true,"lastRefusalPermanent":false,"lastRefusalPresent":true,"retryableLeaseCount":5,"signed":200,"state":"backoff","unsigned":401}',
          ],
        ]);
      } else {
        expect(Exit.isFailure(result)).toBe(true);
        expect(stderr.mock.calls).toEqual([[error]]);
        expect(log.mock.calls).toEqual([]);
      }

      const printed = JSON.stringify([log.mock.calls, stderr.mock.calls]);
      expect(printed).not.toContain(secret);
      expect(printed).not.toContain(identity.signing.d);

      if (authorization !== undefined && authorization !== null) {
        expect(printed).not.toContain(authorization);
      }
    }).pipe(Effect.scoped, Effect.provide(services))
);
