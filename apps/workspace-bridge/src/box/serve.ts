import { NodeHttpServer } from "@effect/platform-node";
import { Layer } from "effect";
import type { Redacted } from "effect";
import { HttpRouter } from "effect/http";

import { boxManagerRoutes } from "./http.js";
import { boxLinkRoutes } from "./link-http.js";
import type { BoxLinkPins } from "./link-http.js";
import type { BoxLinkLedger } from "./link-ledger.js";
import type { Boxes } from "./manager.js";
import type { SpendLedger } from "./spend-ledger.js";
import { createStartingServer } from "./starting-server.js";

const serverOptions = { disableListenLog: true, disableLogger: true };

const host = "127.0.0.1";

export const serveBoxManager = <E, R>(options: {
  readonly services: Layer.Layer<Boxes | SpendLedger, E, R>;
  readonly controlKey: Redacted.Redacted;
  readonly spendKey: Redacted.Redacted;
  readonly signedLink: boolean;
  readonly port: number;
  readonly makeServer?: typeof createStartingServer;
}) =>
  HttpRouter.serve(boxManagerRoutes(options), serverOptions).pipe(
    Layer.provide(options.services),
    Layer.provide(
      NodeHttpServer.layer(options.makeServer ?? createStartingServer, {
        host,
        port: options.port,
      })
    )
  );

export const serveBoxLink = <E, R>(options: {
  readonly ledger: Layer.Layer<BoxLinkLedger, E, R>;
  readonly pins: typeof BoxLinkPins.Type;
  readonly controlKey: Redacted.Redacted;
  readonly spendKey: Redacted.Redacted;
  readonly managerPort: number;
  readonly port: number;
  readonly makeServer?: typeof createStartingServer;
}) =>
  HttpRouter.serve(boxLinkRoutes(options), serverOptions).pipe(
    Layer.provide(options.ledger),
    Layer.provide(
      NodeHttpServer.layer(options.makeServer ?? createStartingServer, {
        host,
        port: options.port,
      })
    )
  );
