// @effect-diagnostics-next-line nodeBuiltinImport:off -- Fetch can send neither an Expect nor an Upgrade header.
import { request } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Context, Effect, Layer, Predicate } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import { createStartingServer } from "../src/box/starting-server.js";

const ask = (
  port: number,
  method: string,
  headers: Readonly<Record<string, string>>,
  body = ""
) =>
  Effect.callback<number | undefined, Error>((resume) => {
    const outgoing = request(
      { headers, host: "127.0.0.1", method, path: "/v1/boxes/any", port },
      (response) => {
        response.resume();
        response.once("end", () => {
          outgoing.destroy();
          resume(Effect.succeed(response.statusCode));
        });
      }
    );

    outgoing.once("error", (cause) => {
      resume(Effect.fail(cause));
    });
    outgoing.end(body);

    return Effect.sync(() => {
      outgoing.destroy();
    });
  });

it.effect.each([
  ["a waiting body", "POST", { expect: "100-continue" }, "{}"],
  ["an upgrade", "GET", { connection: "upgrade", upgrade: "websocket" }, ""],
  ["a body nobody reads", "POST", {}, "x".repeat(4 * 1024 * 1024)],
] as const)(
  "a request with %s is answered while the server is starting and after it",
  ([, method, headers, body]) =>
    Effect.gen(function* startingRequest() {
      const listening = yield* Layer.build(
        NodeHttpServer.layer(createStartingServer, {
          host: "127.0.0.1",
          port: 0,
        })
      );

      // @effect-diagnostics-next-line unstableApiUsage:off -- The TCP seam uses the actual bound port, never a guessed test port.
      const { address } = Context.get(listening, HttpServer.HttpServer);

      const port = Predicate.isTagged(address, "InetAddressV4")
        ? address.port
        : yield* Effect.die("Expected an ephemeral TCP test listener");

      expect(yield* ask(port, method, headers, body)).toBe(503);

      yield* Layer.build(
        HttpRouter.serve(
          HttpRouter.add("*", "/*", Effect.succeed(HttpServerResponse.empty())),
          { disableListenLog: true, disableLogger: true }
        ).pipe(Layer.provide(Layer.succeedContext(listening)))
      );

      expect(yield* ask(port, method, headers)).toBe(204);
    })
);
