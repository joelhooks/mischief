import { defineContract } from "@mischief/capability/contract";
import { implement } from "@mischief/capability/implement";
import { BridgeFailure } from "@mischief/model-bridge/bridge-failure";
import {
  Clock,
  Console,
  Context,
  Effect,
  Layer,
  Redacted,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import type { Scope } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { HttpClientError } from "effect/http";
import {
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { depthRefusal } from "./body-depth.js";
import { BROWSER_BOX_NETWORK, boxNetworkForPeer } from "./box/live-owner.js";
import { BrowserToolRefused, browserToolRefusal } from "./browser-tools.js";
import { readBody } from "./http.js";
import {
  admitModel,
  measuredRequest,
  meterResponse,
  ModelBodySchema,
  modelHeaders,
  modelWire,
  prepareMeteredResponse,
  preserveSpendCap,
  preserveSpendFailure,
  proxyFailureResponse,
  refuseRedirect,
  socketPeer,
} from "./model-spend.js";
import type { ModelSpend } from "./model-spend.js";
import { unapprovedModelField } from "./named-models.js";
import {
  configuredModels,
  ProxyModel,
  refusal,
  routeForModel,
} from "./protocol.js";
import type { ProxyHealth } from "./protocol.js";
import { clientError, providerErrorOf } from "./provider-errors.js";
import { proxyHealthRoute } from "./proxy-health.js";
import { isRedirect, withoutRedirects } from "./redirects.js";
import { admissionReason, logModelRequest } from "./request-log.js";
import type { RefusalReason } from "./request-log.js";
import { collectBytes } from "./runner.js";

const Input = Schema.Struct({
  body: ModelBodySchema,
  headers: Schema.Record(Schema.String, Schema.String),
  peer: Schema.optionalKey(Schema.String),
  target: Schema.Literals([
    "/v1/responses",
    "/v1/messages",
    "/v1/messages?beta=true",
    "/v1/responses?beta=true",
  ]),
});

const Output = Schema.Struct({
  body: Schema.declare<Stream.Stream<Uint8Array, BridgeFailure>>(
    (value): value is Stream.Stream<Uint8Array, BridgeFailure> =>
      Stream.isStream(value)
  ),
  contentType: Schema.String,
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  status: Schema.Int,
});

const FullProxyFailure = Schema.Union([BridgeFailure, BrowserToolRefused]);

export interface FullProxyConfig {
  readonly key: Redacted.Redacted;
  readonly models: string | readonly unknown[];
  readonly upstream: string;
  readonly spend?: ModelSpend;
}

const refused = (
  reason: RefusalReason,
  failure: typeof FullProxyFailure.Type
) => Result.fail({ failure, reason });

const admissible = (
  { body, peer, target }: typeof Input.Type,
  models: readonly string[],
  metered: boolean
) => {
  const nesting = depthRefusal(body);

  if (nesting !== null) {
    return refused("nesting", nesting);
  }

  const { model } = body;

  if (!Schema.is(ProxyModel)(model)) {
    return refused(
      "model",
      refusal(
        `Model is not in MISCHIEF_PEON_FULL_MODELS; unapproved pool use would charge the wrong account. Select one of ${models.join(", ")} and retry.`,
        403
      )
    );
  }

  const route = routeForModel(model);

  if (!models.includes(model)) {
    return refused(
      "model",
      refusal(
        `Model ${model} on ${route} is not enabled in MISCHIEF_PEON_FULL_MODELS. To avoid unapproved spend, retry with one of ${models.join(", ")} on its own route.`,
        403
      )
    );
  }

  if (target !== route && target !== `${route}?beta=true`) {
    return refused(
      "route",
      refusal(
        `Model ${model} cannot use ${target}; sending it to the wrong provider would misroute the request. Retry POST ${route} with or without ?beta=true.`,
        403
      )
    );
  }

  if (Object.hasOwn(body, "fallbacks")) {
    return refused(
      "fallbacks",
      refusal(
        "Refused fallbacks: it lets a request run on models outside MISCHIEF_PEON_FULL_MODELS. Remove the field and retry; to use another approved model, send it as model.",
        403
      )
    );
  }

  const field = unapprovedModelField(body, models);

  if (field !== null) {
    return refused(
      "second model",
      refusal(
        `Refused ${field}: it names a model outside MISCHIEF_PEON_FULL_MODELS. Leave that model out or name one of ${models.join(", ")}, then retry.`,
        403
      )
    );
  }

  if (metered && body.background === true) {
    return refused(
      "background",
      refusal(
        "Background model requests escape spend measurement. Send a synchronous or streamed request and retry.",
        403
      )
    );
  }

  const messages = route === "/v1/messages";

  const browserTool =
    boxNetworkForPeer(peer ?? "") === BROWSER_BOX_NETWORK
      ? browserToolRefusal(body, messages)
      : null;

  return browserTool === null
    ? Result.succeed({ messages, model, route })
    : refused("browser tools", browserTool);
};

export class FullProxy extends Context.Service<
  FullProxy,
  {
    readonly health: typeof ProxyHealth.Type;
    readonly forward: (
      input: typeof Input.Type
    ) => Effect.Effect<
      typeof Output.Type,
      typeof FullProxyFailure.Type,
      Scope.Scope
    >;
  }
>()("@mischief/workspace-bridge/FullProxy") {
  static readonly layer = (config: FullProxyConfig) =>
    Layer.effect(
      FullProxy,
      Effect.gen(function* makeFullProxy() {
        const client = withoutRedirects(yield* HttpClient.HttpClient);
        const random = yield* SecureRandom.SecureRandom;
        const count = yield* Ref.make(0);

        const health = yield* configuredModels(
          "MISCHIEF_PEON_FULL_MODELS",
          config.models
        );

        const { models } = health;

        const endpoint = yield* Effect.try({
          catch: () =>
            refusal(
              "Invalid full proxy upstream URL. Set MISCHIEF_PEON_CLIPROXY_URL to a credential-free HTTP base URL and restart."
            ),
          try: () => new URL(config.upstream),
        });

        if (
          !["http:", "https:"].includes(endpoint.protocol) ||
          endpoint.username ||
          endpoint.password ||
          endpoint.search ||
          endpoint.hash ||
          Redacted.value(config.key).trim() === ""
        ) {
          return yield* refusal(
            "Invalid full proxy configuration could leak credentials or route work nowhere. Set a credential-free HTTP base URL, a nonempty host key and MISCHIEF_PEON_FULL_MODELS, then restart."
          );
        }

        const forward = Effect.fn("FullProxy.forward")(function* forward(
          input: typeof Input.Type
        ) {
          const box = yield* Ref.make<string | undefined>(undefined);

          const note = (reason?: RefusalReason) =>
            Ref.get(box).pipe(
              Effect.flatMap((peonId) =>
                logModelRequest({
                  body: input.body,
                  models,
                  peer: input.peer ?? "",
                  peonId,
                  refused: reason,
                  route: input.target.replace("?beta=true", ""),
                })
              )
            );

          const checked = admissible(input, models, config.spend !== undefined);

          if (Result.isFailure(checked)) {
            const { failure, reason } = checked.failure;
            yield* note(reason);

            return yield* failure;
          }

          const { messages, model, route } = checked.success;

          yield* Effect.acquireRelease(
            Effect.gen(function* admit() {
              const admitted = yield* Ref.modify(count, (value) => [
                value < 8,
                value < 8 ? value + 1 : value,
              ]);

              if (!admitted) {
                yield* note("busy");

                return yield* refusal(
                  "Eight full proxy streams are already active; more would overload the provider. Retry after a stream finishes.",
                  503
                );
              }

              return yield* Effect.void;
            }),
            () => Ref.update(count, (value) => value - 1)
          );

          const connectionHeaders = (input.headers.connection ?? "")
            .split(",")
            .map((name) => name.trim().toLowerCase());

          const headers = Object.fromEntries(
            Object.entries(input.headers).filter(
              ([name]) =>
                ![
                  "authorization",
                  "x-api-key",
                  "host",
                  "content-length",
                  "connection",
                  "transfer-encoding",
                  "keep-alive",
                  "te",
                  "trailer",
                  "upgrade",
                  "proxy-authorization",
                  ...connectionHeaders,
                ].includes(name.toLowerCase())
            )
          );

          const requestId = yield* random.uuidV4();
          const began = yield* Clock.currentTimeMillis;

          const reportFailure = Effect.fnUntraced(function* reportFailure(
            failure:
              | { readonly upstreamStatus: number }
              | {
                  readonly errorClass: HttpClientError.HttpClientErrorReason["_tag"];
                }
          ) {
            const now = yield* Clock.currentTimeMillis;

            yield* Console.error(
              JSON.stringify({
                event: "peon_upstream_transport_error",
                model,
                route,
                durationMs: Math.max(0, now - began),
                requestId,
                ...failure,
              })
            );
          });

          const transportFailure = (error: HttpClientError.HttpClientError) =>
            reportFailure({ errorClass: error.reason._tag });

          const outputKey = messages ? "max_tokens" : "max_output_tokens";

          const wire = JSON.stringify(input.body);

          const meter = yield* admitModel(
            config.spend,
            input.peer,
            Buffer.byteLength(wire),
            input.body,
            outputKey,
            (peonId) => Ref.set(box, peonId)
          ).pipe(Effect.tapError((failure) => note(admissionReason(failure))));

          yield* note();

          const outboundWire = modelWire(wire, input.body, outputKey, meter);
          const requestBytes = Buffer.byteLength(outboundWire);

          const response = yield* client
            .execute(
              HttpClientRequest.post(
                `${config.upstream.replace(/\/$/u, "")}${input.target}`
              ).pipe(
                HttpClientRequest.setHeaders(headers),
                HttpClientRequest.setHeaders({
                  authorization: `Bearer ${Redacted.value(config.key)}`,
                  "x-api-key": Redacted.value(config.key),
                  "x-mischief-request-id": requestId,
                }),
                (upstream) => measuredRequest(upstream, meter),
                HttpClientRequest.bodyText(outboundWire, "application/json")
              )
            )
            .pipe(
              Effect.tapError(transportFailure),
              Effect.mapError(() =>
                refusal(
                  "Full proxy upstream is unavailable. Check the host provider and retry the peon prompt.",
                  503
                )
              )
            );

          const redirected = isRedirect(response.status);
          const upstreamFailed = redirected || response.status >= 500;

          if (upstreamFailed) {
            yield* reportFailure({ upstreamStatus: response.status });
          }

          const stream = upstreamFailed
            ? response.stream
            : response.stream.pipe(Stream.tapError(transportFailure));

          const contentType =
            response.headers["content-type"] ?? "application/octet-stream";

          const accounted = meterResponse(
            meter,
            requestBytes,
            contentType,
            stream,
            messages
          );

          if (redirected) {
            return yield* refuseRedirect(response.status, accounted);
          }

          if (response.status >= 400) {
            const bytes = yield* collectBytes(accounted, 64 * 1024).pipe(
              Effect.mapError(
                preserveSpendCap(
                  refusal(
                    "Upstream error exceeded 64 KiB; returning it could exhaust the host. Inspect provider health and retry.",
                    502
                  )
                )
              )
            );

            return yield* clientError(
              {
                provider: `${messages ? "claude-bridge" : "peon"}/${model}`,
                retry: "retry the peon prompt",
              },
              response,
              providerErrorOf(bytes, undefined),
              messages
            );
          }

          return {
            body: yield* prepareMeteredResponse(
              meter,
              contentType,
              accounted.pipe(
                Stream.mapError(
                  preserveSpendFailure(
                    refusal(
                      "Provider stream was interrupted. Inspect the peon session before retrying the prompt.",
                      502
                    )
                  )
                )
              )
            ),
            contentType,
            status: response.status,
          };
        });

        return FullProxy.of({ forward, health });
      })
    ).pipe(Layer.provide(SecureRandom.layerWebCrypto));
}

const forwardFullModel = implement(
  defineContract("forwardFullModel", {
    annotations: { idempotent: false, readOnly: true },
    description:
      "Forward full peon model requests with host-only provider credentials",
    failure: FullProxyFailure,
    input: Input,
    output: Output,
  }),
  (input) => FullProxy.use(({ forward }) => forward(input))
);

const route = Effect.gen(function* fullProxyRoute() {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const peer = socketPeer(request.peerAddress);

  const target = yield* Schema.decodeUnknownEffect(Input.fields.target)(
    request.url
  ).pipe(
    Effect.mapError(() =>
      refusal(
        "Only POST /v1/messages or /v1/responses with optional ?beta=true is supported. Correct the provider URL and retry."
      )
    ),
    Effect.tapError(() => logModelRequest({ peer, refused: "path" }))
  );

  const body = yield* readBody.pipe(
    Effect.flatMap((text) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(Input.fields.body))(
        text
      ).pipe(
        Effect.mapError(() =>
          refusal(
            "Invalid model JSON could not be forwarded. Send a JSON object containing model and retry."
          )
        )
      )
    ),
    Effect.tapError(() =>
      logModelRequest({
        peer,
        refused: "body",
        route: target.replace("?beta=true", ""),
      })
    )
  );

  const result = yield* forwardFullModel.handler({
    body,
    headers: modelHeaders(request.headers),
    peer,
    target,
  });

  return HttpServerResponse.stream(result.body, {
    contentType: result.contentType,
    headers: result.headers,
    status: result.status,
  });
}).pipe(
  Effect.catchTags({
    BridgeFailure: (failure) => Effect.succeed(proxyFailureResponse(failure)),
    BrowserToolRefused: ({ _tag: code, field, message, received, status }) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            error: {
              code,
              field,
              message,
              received,
              type: "workspace_bridge_error",
            },
          },
          { status }
        )
      ),
  })
);

export const fullProxyRoutes = Layer.mergeAll(
  proxyHealthRoute(FullProxy.use(({ health }) => Effect.succeed(health))),
  HttpRouter.add("POST", "/v1/messages", route),
  HttpRouter.add("POST", "/v1/responses", route),
  HttpRouter.add(
    "*",
    "/*",
    HttpServerRequest.HttpServerRequest.pipe(
      Effect.flatMap(({ peerAddress }) =>
        logModelRequest({ peer: socketPeer(peerAddress), refused: "path" })
      ),
      Effect.as(
        HttpServerResponse.jsonUnsafe(
          {
            error: {
              message:
                "Unsupported full model route. Send POST /v1/messages or /v1/responses with optional ?beta=true.",
            },
          },
          { status: 405 }
        )
      )
    )
  )
);
