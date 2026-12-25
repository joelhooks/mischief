import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Layer } from "effect";
import type { Redacted } from "effect";
import { HttpRouter } from "effect/http";

import { Bridge } from "./bridge.js";
import { bridgeRoutes } from "./http.js";
import { PiProcess } from "./pi-process.js";
import type { PiConfig } from "./pi-process.js";
import { createServer } from "./server.js";

export const bridgeServer = (
  config: PiConfig,
  key: Redacted.Redacted,
  host: string,
  port: number,
  makeServer = () => createServer()
) => {
  const services = Bridge.layer.pipe(Layer.provide(PiProcess.layer(config)));

  return HttpRouter.serve(bridgeRoutes(key), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(
    Layer.provide(NodeHttpServer.layer(makeServer, { host, port })),
    Layer.provide(services),
    Layer.provide(NodeServices.layer)
  );
};
