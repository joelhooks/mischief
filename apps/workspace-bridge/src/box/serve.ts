import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Layer, Ref } from "effect";
import type { Redacted } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { boxManagerRoutes } from "./http.js";
import { boxLinkRoutes } from "./link-http.js";
import type { BoxLinkPins } from "./link-http.js";
import type { BoxLinkLedger } from "./link-ledger.js";
import type { Boxes } from "./manager.js";
import type { SpendLedger } from "./spend-ledger.js";
import { ADMIT_PATH, RECORD_PATH } from "./spend-protocol.js";
import { createStartingServer, stoppingRefusal } from "./starting-server.js";

const neededByRunningTurns: ReadonlySet<string> = new Set([
  ADMIT_PATH,
  RECORD_PATH,
]);

const serve = <A, E, R, B, F, S>(
  routes: Layer.Layer<A, E, R>,
  services: Layer.Layer<B, F, S>,
  options: {
    readonly port: number;
    readonly makeServer?: typeof createStartingServer;
  }
) =>
  Layer.unwrap(
    Effect.gen(function* serveUntilStopping() {
      const stopping = yield* Ref.make(false);

      const refuseNewWork = <Reply, Failure, Needs>(
        respond: Effect.Effect<Reply, Failure, Needs>
      ): Effect.Effect<
        Reply | HttpServerResponse.HttpServerResponse,
        Failure,
        Needs | HttpServerRequest.HttpServerRequest
      > =>
        Effect.gen(function* answer() {
          const { url } = yield* HttpServerRequest.HttpServerRequest;

          return (yield* Ref.get(stopping)) && !neededByRunningTurns.has(url)
            ? HttpServerResponse.jsonUnsafe(
                stoppingRefusal.body,
                stoppingRefusal
              )
            : yield* respond;
        });

      return Layer.effectDiscard(
        Effect.addFinalizer(() => Ref.set(stopping, true))
      ).pipe(
        Layer.provide(
          HttpRouter.serve(routes, {
            disableListenLog: true,
            disableLogger: true,
            middleware: refuseNewWork,
          })
        ),
        Layer.provide(services),
        Layer.provide(
          NodeHttpServer.layer(options.makeServer ?? createStartingServer, {
            host: "127.0.0.1",
            port: options.port,
          })
        )
      );
    })
  );

export const serveBoxManager = <E, R>(options: {
  readonly services: Layer.Layer<Boxes | SpendLedger, E, R>;
  readonly controlKey: Redacted.Redacted;
  readonly spendKey: Redacted.Redacted;
  readonly signedLink: boolean;
  readonly port: number;
  readonly makeServer?: typeof createStartingServer;
}) => serve(boxManagerRoutes(options), options.services, options);

export const serveBoxLink = <E, R>(options: {
  readonly ledger: Layer.Layer<BoxLinkLedger, E, R>;
  readonly pins: typeof BoxLinkPins.Type;
  readonly controlKey: Redacted.Redacted;
  readonly spendKey: Redacted.Redacted;
  readonly managerPort: number;
  readonly port: number;
  readonly makeServer?: typeof createStartingServer;
}) => serve(boxLinkRoutes(options), options.ledger, options);
