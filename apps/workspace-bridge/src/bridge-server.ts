import { NodeHttpServer } from "@effect/platform-node";
import { Layer } from "effect";
import type { Redacted } from "effect";
import { HttpRouter } from "effect/http";

import type { Bridge } from "./bridge.js";
import { bridgeRoutes } from "./http.js";
import { notServing, startingServer } from "./starting-server.js";

export const createStartingBridge = startingServer(
  notServing(
    "The workspace bridge is starting. Nothing was started for this call; park this think and retry after retry-after."
  ),
  notServing(
    "The workspace bridge is stopping. Nothing was started for this call; park this think and retry after retry-after."
  )
);

export const serveBridge = <E, R>(options: {
  readonly services: Layer.Layer<Bridge, E, R>;
  readonly key: Redacted.Redacted;
  readonly port: number;
  readonly makeServer?: typeof createStartingBridge;
}) =>
  HttpRouter.serve(bridgeRoutes(options.key), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(
    Layer.provide(options.services),
    Layer.provide(
      NodeHttpServer.layer(options.makeServer ?? createStartingBridge, {
        host: "127.0.0.1",
        gracefulShutdownTimeout: 0,
        port: options.port,
      })
    )
  );
