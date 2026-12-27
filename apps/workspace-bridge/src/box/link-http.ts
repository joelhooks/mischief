// @effect-diagnostics-next-line nodeBuiltinImport:off -- The Node request exposes the raw origin-form target before Effect normalizes absolute-form URLs.
import { IncomingMessage } from "node:http";

import { BridgeFailure } from "@mischief/model-bridge/bridge-failure";
import {
  authenticateClaims,
  base64url,
  ReplayAuthority,
  ServiceAuthFailure,
  staticResolver,
  unbase64url,
} from "@rat-king/mailbox-client/auth";
import { ByteSize, Clock, Effect, Redacted, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { refusal } from "../protocol.js";
import { BoxLinkLedger } from "./link-ledger.js";
import { ActionBody, Create, RequestId } from "./protocol.js";
import {
  ADMIT_PATH,
  RECORD_PATH,
  SpendAdmission,
  SpendReading,
} from "./spend-protocol.js";

const Pin = Schema.Struct({
  issuer: Schema.String.check(Schema.isPattern(/^did:web:[a-zA-Z0-9.:%_-]+$/u)),
  scope: Schema.Literals(["control", "spend"]),
  x: Schema.String.check(
    Schema.isPattern(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u)
  ),
  y: Schema.String.check(
    Schema.isPattern(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u)
  ),
});

export const BoxLinkPins = Schema.fromJsonString(
  Schema.NonEmptyArray(Pin).check(
    Schema.makeFilter((pins) => {
      const issuers = new Set(pins.map(({ issuer }) => issuer));
      const keys = new Set(pins.map(({ x, y }) => `${x}.${y}`));

      return issuers.size === pins.length &&
        keys.size === pins.length &&
        pins.some(({ scope }) => scope === "control")
        ? undefined
        : "Give each box-link pin a distinct issuer and public key, with at least one control pin. Rotate with a new issuer and key.";
    })
  )
);

type Scope = (typeof Pin.Type)["scope"];

type Route =
  | {
      readonly kind: "create" | "inspect" | "tail" | "bundle" | "act";
      readonly scope: "control";
    }
  | { readonly kind: "admit" | "record"; readonly scope: "spend" };

const routeOf = (method: string, target: string): Route | undefined => {
  const [path] = target.split("?", 1);

  if (method === "POST" && path !== undefined) {
    switch (path) {
      case "/v1/boxes": {
        return { kind: "create", scope: "control" };
      }

      case ADMIT_PATH: {
        return { kind: "admit", scope: "spend" };
      }

      case RECORD_PATH: {
        return { kind: "record", scope: "spend" };
      }

      default: {
        break;
      }
    }
  }

  const match =
    /^\/v1\/boxes\/(?<id>[a-z0-9][a-z0-9-]{0,39})(?:\/(?<action>prompt|suspend|resume|hibernate|clone|export|tail|bundle))?$/u.exec(
      path ?? ""
    )?.groups;

  if (match?.id === undefined) {
    return undefined;
  }

  const { action } = match;

  if (action === undefined) {
    if (method === "GET") {
      return { kind: "inspect", scope: "control" };
    }

    return method === "DELETE" ? { kind: "act", scope: "control" } : undefined;
  }

  if (method !== "POST" && !(action === "bundle" && method === "GET")) {
    return undefined;
  }

  if (action === "tail") {
    return { kind: "tail", scope: "control" };
  }

  if (action === "bundle" && method === "GET") {
    return { kind: "bundle", scope: "control" };
  }

  return { kind: "act", scope: "control" };
};

const unverified = () =>
  refusal(
    "Box-link signature is missing, invalid or expired. Sign the exact method, target, bytes and operation ID with a pinned signer and a fresh nonce.",
    401
  );

const notAllowed = () =>
  refusal(
    "This method and target are not declared on the box link. Use a box lifecycle, tail or model-spend route without query parameters.",
    404
  );

const invalidBody = () =>
  refusal(
    "The signed box body is invalid or its requestId differs from the signed operation ID. Correct the request before retrying.",
    400
  );

const oversized = () =>
  refusal(
    "The signed box body exceeds 8 MiB or could not be read. Send a smaller JSON request.",
    413
  );

const sha256 = (bytes: Uint8Array) =>
  Effect.tryPromise({
    try: crypto.subtle.digest.bind(
      crypto.subtle,
      "SHA-256",
      new Uint8Array(bytes)
    ),
    catch: unverified,
  }).pipe(Effect.map((hash) => base64url(new Uint8Array(hash))));

const decodeOperation = Effect.fn("BoxLink.operationId")(
  function* decodeOperation(header: string) {
    if (!/^[A-Za-z0-9_-]{1,2048}$/u.test(header)) {
      return yield* unverified();
    }

    const id = yield* Effect.try({
      try: () =>
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          unbase64url(header)
        ),
      catch: unverified,
    });

    return yield* Schema.decodeEffect(RequestId)(id).pipe(
      Effect.mapError(unverified)
    );
  }
);

const decodeBody = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  bytes: Uint8Array<ArrayBuffer>
) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(
    new TextDecoder().decode(bytes),
    { onExcessProperty: "error" }
  ).pipe(Effect.mapError(invalidBody));

const bindsMutation = Effect.fn("BoxLink.bindsMutation")(
  function* bindsMutation(
    route: Route,
    bytes: Uint8Array<ArrayBuffer>,
    id: string
  ) {
    switch (route.kind) {
      case "inspect": {
        if (bytes.length !== 0) {
          return yield* invalidBody();
        }

        return false;
      }

      case "tail": {
        return false;
      }

      case "bundle": {
        if (bytes.length !== 0) {
          return yield* invalidBody();
        }

        return false;
      }

      case "create": {
        const body = yield* decodeBody(Create, bytes);

        return body.requestId === id ? true : yield* invalidBody();
      }

      case "act": {
        const body = yield* decodeBody(ActionBody, bytes);

        return body.requestId === id ? true : yield* invalidBody();
      }

      case "admit": {
        const body = yield* decodeBody(SpendAdmission, bytes);

        return body.requestId === id ? true : yield* invalidBody();
      }

      case "record": {
        yield* decodeBody(SpendReading, bytes);

        return true;
      }

      default: {
        return yield* notAllowed();
      }
    }
  }
);

const resolver = (pins: typeof BoxLinkPins.Type, scope: Scope) =>
  staticResolver(
    pins
      .filter((pin) => pin.scope === scope)
      .map(({ issuer, x, y }) => {
        const keyId = `${issuer}#atproto`;

        return {
          id: issuer,
          authentication: [keyId],
          keyAgreement: [],
          verificationMethod: [
            {
              id: keyId,
              controller: issuer,
              publicKeyJwk: { crv: "P-256", kty: "EC", x, y },
            },
          ],
        };
      })
  );

const linkResponse = (failure: BridgeFailure, kind = "refused") =>
  HttpServerResponse.jsonUnsafe(
    { error: { message: failure.message } },
    {
      status: failure.status,
      headers: {
        "cache-control": "no-store",
        "x-mischief-box-link-refusal": kind,
      },
    }
  );

const budget = 8 * 1024 * 1024;

const unavailable = () =>
  refusal(
    "The signed box link could not read the loopback manager. Check the manager before redriving the same operation ID.",
    502
  );

export const boxLinkRoutes = (options: {
  readonly pins: typeof BoxLinkPins.Type;
  readonly managerPort: number;
  readonly controlKey: Redacted.Redacted;
  readonly spendKey: Redacted.Redacted;
}) => {
  const resolvers = {
    control: resolver(options.pins, "control"),
    spend: resolver(options.pins, "spend"),
  };

  return HttpRouter.add(
    "*",
    "/*",
    Effect.gen(function* signedBoxLink() {
      const request = yield* HttpServerRequest.HttpServerRequest;

      const source = yield* Schema.decodeUnknownEffect(
        Schema.instanceOf(IncomingMessage)
      )(request.source).pipe(Effect.mapError(notAllowed));

      const target = source.url ?? "";

      const method = yield* Schema.decodeUnknownEffect(
        Schema.Literals(["GET", "POST", "DELETE"])
      )(source.method).pipe(Effect.mapError(notAllowed));

      const route = routeOf(method, target);

      if (route === undefined) {
        return yield* notAllowed();
      }

      const authorization = request.headers.authorization ?? "";

      if (
        authorization.length > 4096 ||
        !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/u.test(authorization)
      ) {
        return yield* unverified();
      }

      const operation = request.headers["x-mischief-box-operation"] ?? "";
      const id = yield* decodeOperation(operation);

      if (Number(request.headers["content-length"] ?? "0") > budget) {
        return yield* oversized();
      }

      const bytes = new Uint8Array(
        yield* request.arrayBuffer.pipe(
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            ByteSize.mebibytes(8)
          ),
          Effect.mapError(oversized)
        )
      );

      if (bytes.length > budget) {
        return yield* oversized();
      }

      const digest = yield* sha256(bytes);

      const commitment = yield* sha256(
        new TextEncoder().encode(
          JSON.stringify([method, target, digest, operation])
        )
      );

      const ledger = yield* BoxLinkLedger;

      const consume: typeof ReplayAuthority.Service.consume = Effect.fn(
        "BoxLink.consume"
      )(
        function* consume(claims) {
          if (target.includes("?")) {
            return yield* notAllowed();
          }

          const bind = yield* bindsMutation(route, bytes, id);

          const result = yield* ledger.accept({
            expires: claims.exp,
            issuer: claims.iss,
            nonce: claims.jti,
            binding: bind ? { id, digest: commitment } : undefined,
          });

          switch (result) {
            case "expired": {
              return yield* unverified();
            }

            case "replayed": {
              return yield* refusal(
                "The signed box request reused a nonce. Redrive the same operation ID with a fresh signature and nonce.",
                409
              );
            }

            case "conflict": {
              return yield* refusal(
                "This operation ID is already bound to different request bytes. Reconcile the original operation before retrying it unchanged.",
                409
              );
            }

            case "accepted": {
              return yield* Effect.void;
            }

            default: {
              return yield* unverified();
            }
          }
        },
        Effect.mapError(
          ({ message, status }) =>
            new ServiceAuthFailure({
              error: "BoxLink",
              message,
              response: {},
              status,
            })
        )
      );

      yield* authenticateClaims({
        audience: "urn:mischief:box-link:v1",
        authorization,
        now: yield* Clock.currentTimeMillis,
        nsid: `sh.mschf.mischief.boxLink.${commitment}`,
        skewSeconds: 5,
      }).pipe(
        Effect.provide(resolvers[route.scope]),
        Effect.provideService(ReplayAuthority, { consume }),
        Effect.mapError((error) => {
          if (
            error.error === "BoxLink" &&
            Schema.is(BridgeFailure.fields.status)(error.status)
          ) {
            return refusal(
              error.message ??
                "The box link refused the request. Inspect the original operation before retrying.",
              error.status
            );
          }

          return error.status === 403
            ? refusal(
                "The signer is not pinned for this route. Use the dedicated control or spend identity for this operation.",
                403
              )
            : unverified();
        })
      );

      const loopbackHeaders = new Headers({
        authorization: `Bearer ${Redacted.value(route.scope === "control" ? options.controlKey : options.spendKey)}`,
      });

      if (route.kind === "tail") {
        loopbackHeaders.set("x-mischief-box-tail-resume", "true");
      }

      const forwarded = HttpClientRequest.make(method)(
        `http://127.0.0.1:${options.managerPort}${target}`
      ).pipe(HttpClientRequest.setHeaders(loopbackHeaders));

      const forwarding = HttpClient.execute(
        method === "GET"
          ? forwarded
          : HttpClientRequest.bodyUint8Array(
              forwarded,
              bytes,
              "application/json"
            )
      ).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "manual",
        }),
        Effect.mapError(unavailable)
      );

      const response = yield* method === "GET" || route.kind === "tail"
        ? forwarding
        : Effect.uninterruptible(forwarding);

      if (response.status >= 300 && response.status < 400) {
        return linkResponse(
          refusal(
            "The loopback box manager returned a redirect. Check the manager configuration before redriving the original operation.",
            502
          ),
          "redirect"
        );
      }

      const retryAfter = response.headers["retry-after"];

      const headers = new Headers({
        "cache-control": "no-store",
        "x-mischief-box-manager-response": "true",
      });

      if (retryAfter !== undefined) {
        headers.set("retry-after", retryAfter);
      }

      if (response.headers["x-mischief-box-operation-held"] === "true") {
        headers.set("x-mischief-box-operation-held", "true");
      }

      return HttpServerResponse.stream(response.stream, {
        status: response.status,
        contentType: response.headers["content-type"] ?? "application/json",
        headers,
      });
    }).pipe(
      Effect.catchTag("BridgeFailure", (failure) =>
        Effect.succeed(linkResponse(failure))
      ),
      Effect.provide(FetchHttpClient.layer)
    )
  );
};
