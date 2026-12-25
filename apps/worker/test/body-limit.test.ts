import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Predicate, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  FLEET_BODY_TOO_LARGE,
  MAX_FLEET_BODY_BYTES,
} from "../src/fleet-body.js";
import { openApi, staticRoutes } from "../src/static-routes.js";
import { freshCaller } from "./callers.js";
import { questionPlan } from "./question-plan.js";
import { bearer, freePort, postStored, prepare, start } from "./workerd.js";
import type { Workerd } from "./workerd.js";

const services = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const sized = (runId: string, bytes: number) => {
  const wrap = (brief: string) =>
    JSON.stringify({ docs: { brief }, plan: questionPlan, runId });

  return wrap("x".repeat(bytes - wrap("").length));
};

const post = (
  world: Workerd,
  capability: string,
  body: string,
  authorization: string,
  chunked: boolean
) => {
  const request = HttpClientRequest.post(
    `http://127.0.0.1:${world.port}/${capability}`
  ).pipe(HttpClientRequest.setHeader("authorization", authorization));

  return (
    chunked
      ? HttpClientRequest.bodyStream(
          request,
          Stream.make(new TextEncoder().encode(body)),
          { contentType: "application/json" }
        )
      : HttpClientRequest.bodyText(request, body, "application/json")
  ).pipe(
    HttpClient.execute,
    Effect.flatMap((response) =>
      response.json.pipe(
        Effect.map((json) => ({ body: json, status: response.status }))
      )
    )
  );
};

const WORKERD_RESETS = 20;

const postSigned = (
  world: Workerd,
  capability: string,
  body: string,
  chunked: boolean,
  caller = world.driver
) =>
  bearer(caller, capability).pipe(
    Effect.flatMap((authorization) =>
      post(world, capability, body, authorization, chunked)
    ),
    Effect.retry({
      times: WORKERD_RESETS,
      while: (error) =>
        Predicate.isTagged(error, "HttpClientError") &&
        Predicate.isTagged(error.reason, "TransportError"),
    })
  );

const tooLarge = {
  body: { error: "FleetBodyTooLarge", message: FLEET_BODY_TOO_LARGE },
  status: 413,
};

it.live(
  "a listed caller's body over 1 MiB is refused on every signed route, and nothing is stored",
  () =>
    Effect.gen(function* limited() {
      const logs: string[] = [];
      const world = yield* prepare(30_000);
      yield* start(world, logs);

      const over = sized("over", MAX_FLEET_BODY_BYTES + 1);

      for (const capability of staticRoutes.keys()) {
        if (capability !== openApi.name) {
          for (const chunked of [false, true]) {
            expect(
              yield* postSigned(world, capability, over, chunked),
              `${capability}, chunked ${chunked}`
            ).toEqual(tooLarge);
          }
        }
      }

      expect(
        (yield* postStored(world, "inspectRun", { runId: "over" })).status
      ).toBe(422);

      const output = logs.join("");

      expect(output).toContain(
        'Fleet request body refused {"name":"driver","capability":"submitPlan","kind":"FleetBodyTooLarge"}'
      );
      expect(output).not.toContain("xxxx");
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "submitPlan accepts a body of 1048576 bytes and refuses one of 1048577",
  () =>
    Effect.gen(function* writtenOut() {
      const world = yield* prepare(30_000);
      yield* start(world);

      const send = (runId: string, bytes: number) =>
        postSigned(world, "submitPlan", sized(runId, bytes), true).pipe(
          Effect.map(({ status }) => status)
        );

      expect(yield* send("accepted", 1_048_576)).toBe(200);
      expect(yield* send("refused", 1_048_577)).toBe(413);
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "the evidence operator's body over 1 MiB is refused, and one at the limit is read",
  () =>
    Effect.gen(function* evidenceLimit() {
      const operator = yield* freshCaller("operator");

      const jwk = yield* Effect.promise(
        crypto.subtle.exportKey.bind(crypto.subtle, "jwk", operator.key)
      );

      const world = yield* prepare(30_000, [], undefined, {
        evidence: {
          issuerCommit: "5".repeat(40),
          operatorDid: operator.did,
          operatorDocument: operator.document,
        },
        fleetAdmission: "on",
        watchMail: {
          identity: JSON.stringify({
            agreement: jwk,
            did: operator.did,
            signing: jwk,
          }),
          port: yield* freePort,
        },
      });

      yield* start(world);

      const send = (bytes: number, chunked: boolean) =>
        postSigned(
          world,
          "prepareFleetLookupEvidence",
          `{}${" ".repeat(bytes - 2)}`,
          chunked,
          operator
        );

      for (const chunked of [false, true]) {
        expect(yield* send(MAX_FLEET_BODY_BYTES + 1, chunked)).toEqual(
          tooLarge
        );
      }

      expect((yield* send(MAX_FLEET_BODY_BYTES, true)).status).toBe(200);
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);
