import { Effect, Layer, Predicate, Redacted, Ref } from "effect";
import {
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { FullProxy, fullProxyRoutes } from "../src/full-proxy.js";
import { Proxy, proxyRoutes } from "../src/proxy.js";
import type { ProxyConfig } from "../src/proxy.js";
import { capturedHeaders } from "./messages-fixture.js";

export const responses = "/v1/responses";

export const messages = "/v1/messages?beta=true";

const streamed = () =>
  new Response("data: {}\n\n", {
    headers: { "content-type": "text/event-stream" },
  });

const handlers = {
  full: Effect.fnUntraced(function* fullHandler(config: ProxyConfig) {
    const services = yield* Layer.build(FullProxy.layer(config));

    const handler = yield* HttpRouter.toHttpEffect(fullProxyRoutes);

    return { handler: handler.pipe(Effect.provide(services)) };
  }),
  sealed: Effect.fnUntraced(function* sealedHandler(config: ProxyConfig) {
    const services = yield* Layer.build(Proxy.layer(config));

    const handler = yield* HttpRouter.toHttpEffect(proxyRoutes);

    return { handler: handler.pipe(Effect.provide(services)) };
  }),
};

export type ProxyKind = keyof typeof handlers;

export const modelProxy = Effect.fnUntraced(function* modelProxy(
  kind: ProxyKind,
  reply: () => Response = streamed
) {
  const sent = yield* Ref.make<string[]>([]);
  const contentTypes = yield* Ref.make<(string | undefined)[]>([]);
  const booked = yield* Ref.make(0);

  const provider = HttpClient.make((request) => {
    if (!Predicate.isTagged(request.body, "Uint8Array")) {
      return Effect.die("Expected JSON request bytes");
    }

    const wire = new TextDecoder().decode(request.body.body);

    return Ref.update(sent, (all) => [...all, wire]).pipe(
      Effect.andThen(
        Ref.update(contentTypes, (all) => [
          ...all,
          request.headers["content-type"],
        ])
      ),
      Effect.as(HttpClientResponse.fromWeb(request, reply()))
    );
  });

  const { handler } = yield* handlers[kind]({
    key: Redacted.make("host-only-key"),
    models: ["gpt-6.1-sol", "claude-opus-5-5"],
    spend: () =>
      Ref.update(booked, (count) => count + 1).pipe(Effect.as(undefined)),
    upstream: "http://provider.test",
  }).pipe(Effect.provideService(HttpClient.HttpClient, provider));

  const post = Effect.fnUntraced(function* post(
    route: string,
    body: string,
    contentType?: string
  ) {
    const headers = new Headers(
      route === messages ? capturedHeaders : undefined
    );

    headers.set("content-type", contentType ?? "application/json");

    const response = yield* handler.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(`http://proxy.test${route}`, {
            body,
            headers,
            method: "POST",
          })
        )
      ),
      Effect.map((reply_) => HttpServerResponse.toWeb(reply_))
    );

    return {
      headers: Object.fromEntries(response.headers),
      status: response.status,
      text: yield* Effect.promise(response.text.bind(response)),
    };
  });

  return { booked, contentTypes, post, sent };
});

export const sealedProxy = (reply?: () => Response) =>
  modelProxy("sealed", reply);
