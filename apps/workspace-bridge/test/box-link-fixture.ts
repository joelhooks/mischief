import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { createServer } from "@mischief/model-bridge/server";
import { Context, Effect, Layer, Predicate, Redacted, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
} from "effect/http";

import { boxRequest } from "../../worker/src/box-link.js";
import { BoxLinkPins, boxLinkRoutes } from "../src/box/link-http.js";
import { BoxLinkLedger } from "../src/box/link-ledger.js";

export const serverOptions = { disableListenLog: true, disableLogger: true };

export const controlKey = Redacted.make("fixture-control-bearer");

export const spendKey = Redacted.make("fixture-spend-bearer");

const SignerKey = Schema.Struct({
  crv: Schema.Literal("P-256"),
  kty: Schema.Literal("EC"),
  x: Schema.String,
  y: Schema.String,
  d: Schema.String,
});

export const signerFixture = Effect.fn("fixture.boxKey")(
  function* signerFixture(scope: "control" | "spend") {
    const pair = yield* Effect.promise(
      // @effect-diagnostics-next-line asyncFunction:off -- The overloaded WebCrypto fixture requires a typed Promise thunk.
      async () =>
        await crypto.subtle.generateKey(
          { name: "ECDSA", namedCurve: "P-256" },
          true,
          ["sign", "verify"]
        )
    );

    const key = yield* Effect.promise(
      // @effect-diagnostics-next-line asyncFunction:off -- The overloaded JWK export requires a typed Promise thunk.
      async () => await crypto.subtle.exportKey("jwk", pair.privateKey)
    ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(SignerKey)));

    const issuer = `did:web:${scope}.test.invalid`;

    return {
      pin: { issuer, scope, x: key.x, y: key.y },
      link: {
        mode: "signed",
        signer: JSON.stringify({ issuer, key }),
        url: "https://boxes.test.invalid",
      } as const,
    };
  }
);

export const startServer = <A, E, R>(server: Layer.Layer<A, E, R>) =>
  server.pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 })
    ),
    Layer.build,
    // @effect-diagnostics-next-line unstableApiUsage:off -- The TCP seam uses the actual bound port, never a guessed test port.
    Effect.map((built) => Context.get(built, HttpServer.HttpServer).address),
    Effect.flatMap((address) =>
      Predicate.isTagged(address, "InetAddressV4")
        ? Effect.succeed(address.port)
        : Effect.die("Expected an ephemeral TCP test listener")
    )
  );

export const send = (
  port: number,
  request: HttpClientRequest.HttpClientRequest,
  target?: string
) =>
  HttpClient.execute(
    HttpClientRequest.setUrl(
      request,
      `http://127.0.0.1:${port}${target ?? new URL(request.url).pathname}`
    )
  );

export const signed = (
  link: Parameters<typeof boxRequest>[0],
  target: string,
  payload?: Schema.Json,
  operationId?: string
) =>
  boxRequest(link, {
    target,
    method: payload === undefined ? "GET" : "POST",
    json: payload === undefined ? undefined : JSON.stringify(payload),
    operationId,
  });

export const loopbackFetch =
  (
    port: number,
    receive?: (reply: Response) => Promise<Response>
  ): typeof fetch =>
  // @effect-diagnostics-next-line asyncFunction:off -- This function is injected as the Fetch transport under Effect HttpClient.
  async (input, init) => {
    const target = new URL(new Request(input, init).url);

    // @effect-diagnostics-next-line globalFetch:off -- This fixture uses real TCP under the injected Fetch transport.
    const reply = await fetch(
      `http://127.0.0.1:${port}${target.pathname}${target.search}`,
      init
    );

    return receive === undefined ? reply : await receive(reply);
  };

export const loseReply = (
  port: number,
  replyStatus: (status: number) => void
) =>
  // @effect-diagnostics-next-line asyncFunction:off -- A Fetch adapter must reject its Promise to simulate a lost reply.
  loopbackFetch(port, async (reply) => {
    await reply.body?.cancel();
    replyStatus(reply.status);
    throw new TypeError("Response lost before caller acknowledgement");
  });

export const provideTest = Effect.provide(
  Layer.merge(NodeServices.layer, FetchHttpClient.layer)
);

export const linkFixture = Effect.fn("fixture.boxIngress")(
  function* linkFixture(managerPort: number, ledgerPath: string) {
    const control = yield* signerFixture("control");
    const spend = yield* signerFixture("spend");

    const pins = yield* Schema.decodeEffect(BoxLinkPins)(
      JSON.stringify([control.pin, spend.pin])
    );

    const boot = startServer(
      HttpRouter.serve(
        boxLinkRoutes({ managerPort, pins, controlKey, spendKey }),
        serverOptions
      ).pipe(Layer.provide(BoxLinkLedger.layer(ledgerPath)))
    );

    return { control, spend, pins, boot };
  }
);
