import { NodeHttpClient, NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { createServer } from "@mischief/model-bridge/server";
import { Console, Context, Effect, Layer, Redacted, Tracer } from "effect";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { vi } from "vitest";

import {
  ADMIT_PATH,
  RECORD_PATH,
  spendMessage,
} from "../src/box/spend-protocol.js";
import { FullProxy, fullProxyRoutes } from "../src/full-proxy.js";
import { modelSpend } from "../src/model-spend.js";
import type { ModelSpend } from "../src/model-spend.js";
import { refusal } from "../src/protocol.js";
import { Proxy, proxyRoutes } from "../src/proxy.js";
import { capturedBody, capturedHeaders } from "./messages-fixture.js";
import { observedServer } from "./server-fixture.js";

const REDIRECTS = [307, 308, 302, 301, 303, 300];

const quiet = { disableListenLog: true, disableLogger: true };

const listen = Effect.fnUntraced(function* listen<E, R>(
  routes: Layer.Layer<never, E, R>
) {
  const server = yield* observedServer(createServer);

  yield* routes.pipe(
    Layer.provide(
      Layer.fresh(
        NodeHttpServer.layer(server.makeServer, { host: "127.0.0.1", port: 0 })
      )
    ),
    Layer.build
  );

  return `http://127.0.0.1:${yield* server.port}`;
});

const serve = Effect.fnUntraced(function* serve(
  answer: (path: string) => HttpServerResponse.HttpServerResponse
) {
  const seen: string[] = [];

  const route = HttpServerRequest.HttpServerRequest.use((request) =>
    request.text.pipe(
      Effect.orDie,
      Effect.map(() => {
        seen.push(request.url);

        return answer(request.url);
      })
    )
  );

  const origin = yield* listen(
    HttpRouter.serve(HttpRouter.add("*", "/*", route), quiet)
  );

  return { origin, seen };
});

const redirect = (origin: string, status: number, body = "moved") =>
  HttpServerResponse.text(body, {
    headers: { location: `${origin}/elsewhere` },
    status,
  });

const nodeClient = Layer.build(NodeHttpClient.layerNodeHttp).pipe(
  Effect.map(Context.get(HttpClient.HttpClient))
);

const fetchClient = Layer.build(FetchHttpClient.layer).pipe(
  Effect.map(Context.get(HttpClient.HttpClient))
);

interface Surface {
  readonly full: boolean;
  readonly messages: boolean;
  readonly messagesClient: "fetch" | "node" | "shared";
  readonly name: string;
}

const surfaces: readonly Surface[] = [
  {
    name: "full Responses",
    full: true,
    messages: false,
    messagesClient: "shared",
  },
  {
    name: "full Messages",
    full: true,
    messages: true,
    messagesClient: "shared",
  },
  {
    name: "restricted Responses",
    full: false,
    messages: false,
    messagesClient: "node",
  },
  {
    name: "restricted Messages over node:http",
    full: false,
    messages: true,
    messagesClient: "node",
  },
  {
    name: "restricted Messages over its own fetch client",
    full: false,
    messages: true,
    messagesClient: "fetch",
  },
  {
    name: "restricted Messages over the shared fetch client",
    full: false,
    messages: true,
    messagesClient: "shared",
  },
];

const callProxy = Effect.fnUntraced(
  function* callProxy(surface: Surface, upstream: string, spend: ModelSpend) {
    const node = yield* nodeClient;

    const messagesClient = {
      fetch: yield* fetchClient,
      node,
      shared: undefined,
    }[surface.messagesClient];

    const config = {
      key: Redacted.make("host-only-key"),
      models: ["gpt-6.1-sol", "claude-opus-5-5"],
      spend,
      upstream,
    };

    const routes = surface.full
      ? HttpRouter.serve(fullProxyRoutes, quiet).pipe(
          Layer.provide(FullProxy.layer(config))
        )
      : HttpRouter.serve(proxyRoutes, quiet).pipe(
          Layer.provide(Proxy.layer(config, messagesClient))
        );

    const origin = yield* listen(
      routes.pipe(Layer.provide(FetchHttpClient.layer))
    );

    const response = yield* surface.messages
      ? node.post(`${origin}/v1/messages`, {
          body: HttpBody.jsonUnsafe(capturedBody),
          headers: capturedHeaders,
        })
      : node.post(`${origin}/v1/responses`, {
          body: HttpBody.jsonUnsafe({ input: [], model: "gpt-6.1-sol" }),
        });

    return {
      headers: response.headers,
      status: response.status,
      text: yield* response.text,
    };
  },
  Effect.provideService(Tracer.DisablePropagation, true)
);

const stderr = Effect.gen(function* stderr() {
  const output = yield* Console.Console;
  const lines: string[] = [];

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      vi
        .spyOn(output, "error")
        .mockImplementation((...line: readonly unknown[]) => {
          lines.push(line.join(" "));
        })
    ),
    (mock) =>
      Effect.sync(() => {
        mock.mockRestore();
      })
  );

  return lines;
});

for (const surface of surfaces) {
  it.live(
    `${surface.name} refuses a provider's redirect, never calls its target and settles the spend`,
    () =>
      Effect.gen(function* refusesRedirect() {
        const lines = yield* stderr;

        const target = yield* serve(() =>
          HttpServerResponse.jsonUnsafe({ from: "the redirect's target" })
        );

        for (const status of REDIRECTS) {
          for (const body of ["moved", "x".repeat(65 * 1024)]) {
            lines.length = 0;
            const settled: boolean[] = [];

            const provider = yield* serve(() =>
              redirect(target.origin, status, body)
            );

            const reply = yield* callProxy(surface, provider.origin, () =>
              Effect.succeed({
                outputTokens: 4096,
                record: (_tokens, done) =>
                  Effect.sync(() => {
                    settled.push(done);
                  }),
              })
            );

            const about = `${status} with ${body.length} bytes`;
            expect(target.seen, about).toEqual([]);
            expect(provider.seen, about).toHaveLength(1);
            expect(reply.status, about).toBe(502);
            expect(reply.headers, about).not.toHaveProperty("location");
            expect(reply.text, about).not.toContain(target.origin);
            expect(reply.text, about).toContain(`HTTP ${status}`);
            expect(reply.text, about).toContain("redirect");

            if (body === "moved") {
              expect(settled.at(-1), about).toBe(true);
            }

            if (surface.full) {
              expect(lines, about).toHaveLength(1);
              expect(lines[0], about).toContain(`"upstreamStatus":${status}`);
              expect(lines[0], about).not.toContain(target.origin);
            }
          }
        }
      }).pipe(Effect.scoped),
    30_000
  );
}

it.live("a provider's HTTP 400 is no redirect and keeps its status", () =>
  Effect.gen(function* badRequest() {
    const provider = yield* serve(() =>
      HttpServerResponse.jsonUnsafe({ error: { type: "bad" } }, { status: 400 })
    );

    for (const surface of surfaces) {
      const reply = yield* callProxy(
        surface,
        provider.origin,
        () => Effect.undefined
      );

      expect(reply.status, surface.name).toBe(400);
    }
  }).pipe(Effect.scoped)
);

it.live(
  "a spend cap reached while a redirect is settled is still told as a spend cap",
  () =>
    Effect.gen(function* cappedRedirect() {
      const provider = yield* serve(() =>
        redirect("http://elsewhere.example.invalid", 307)
      );

      for (const surface of surfaces) {
        const reply = yield* callProxy(surface, provider.origin, () =>
          Effect.succeed({
            outputTokens: 4096,
            record: () => Effect.fail(refusal(spendMessage("daily"), 429)),
          })
        );

        expect(reply.status, surface.name).toBe(429);
        expect(reply.text, surface.name).toContain("SpendCap");
      }
    }).pipe(Effect.scoped)
);

const Permit = {
  outputTokens: 4096,
  receipt: "00000000-0000-4000-8000-000000000000",
  status: "metered",
};

for (const restricted of [false, true]) {
  for (const moved of [ADMIT_PATH, RECORD_PATH]) {
    it.live(
      `the ${restricted ? "restricted" : "full"} proxy's spend client refuses a redirect of ${moved} and never calls its target`,
      () =>
        Effect.gen(function* refusesManagerRedirect() {
          const target = yield* serve(() =>
            HttpServerResponse.jsonUnsafe({ allowed: true, status: "uncapped" })
          );

          for (const status of REDIRECTS) {
            const manager = yield* serve((path) =>
              path === moved
                ? redirect(target.origin, status)
                : HttpServerResponse.jsonUnsafe(Permit)
            );

            const provider = yield* serve(() =>
              HttpServerResponse.jsonUnsafe({ usage: { total_tokens: 12 } })
            );

            const client = (yield* fetchClient).pipe(
              HttpClient.mapRequestInput((request) =>
                HttpClientRequest.setUrl(
                  request,
                  `${manager.origin}${new URL(request.url).pathname}`
                )
              )
            );

            const reply = yield* callProxy(
              {
                full: !restricted,
                messages: false,
                name: "spend",
                messagesClient: "shared",
              },
              provider.origin,
              modelSpend(client, Redacted.make("manager-bearer"), restricted)
            );

            expect(target.seen, String(status)).toEqual([]);
            expect(
              manager.seen.filter((path) => path === moved),
              String(status)
            ).toHaveLength(1);
            expect(provider.seen, String(status)).toHaveLength(
              moved === ADMIT_PATH ? 0 : 1
            );
            expect(reply.status, String(status)).toBe(502);
            expect(reply.headers).not.toHaveProperty("location");
            expect(reply.text).not.toContain(target.origin);
            expect(reply.text).toContain("redirect");
          }
        }).pipe(Effect.scoped),
      60_000
    );
  }
}

it.live(
  "the node:http client hands a redirect back while a bare fetch client follows it",
  () =>
    Effect.gen(function* clientsThemselves() {
      const target = yield* serve(() => HttpServerResponse.text("target"));

      const provider = yield* serve(() => redirect(target.origin, 307));

      const node = yield* nodeClient;
      const handedBack = yield* node.post(provider.origin);
      yield* handedBack.text;
      expect(handedBack.status).toBe(307);
      expect(target.seen).toEqual([]);

      const followed = yield* HttpClient.post(provider.origin).pipe(
        Effect.provide(FetchHttpClient.layer)
      );

      expect(yield* followed.text).toBe("target");
      expect(target.seen).toEqual(["/elsewhere"]);
    }).pipe(Effect.scoped)
);
