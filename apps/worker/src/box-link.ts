import { PeonRefused } from "@mischief/core";
import { PrivateJwk } from "@rat-king/mailbox-client";
import { base64url, serviceToken } from "@rat-king/mailbox-client/auth";
import { Clock, Effect, Schema } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { HttpClientRequest } from "effect/http";

export interface BoxLinkEnv {
  readonly MISCHIEF_BOX_KEY?: string;
  readonly MISCHIEF_BOX_LINK?: string;
  readonly MISCHIEF_BOX_LINK_SIGNER?: string;
  readonly MISCHIEF_BOX_URL?: string;
  readonly MISCHIEF_PEON_BOXES?: string;
}

const Signer = Schema.fromJsonString(
  Schema.Struct({ issuer: Schema.String, key: PrivateJwk })
);

export const boxLink = (env: BoxLinkEnv) =>
  env.MISCHIEF_BOX_LINK === "signed"
    ? ({
        mode: "signed",
        signer: env.MISCHIEF_BOX_LINK_SIGNER ?? "",
        url: env.MISCHIEF_BOX_URL ?? "",
      } as const)
    : ({
        mode: "local",
        key: env.MISCHIEF_BOX_KEY ?? "",
        url: env.MISCHIEF_BOX_URL ?? "http://192.0.2.1",
      } as const);

export const boxLinkReady = (
  env: BoxLinkEnv,
  requireNonemptyBearer: boolean
) => {
  if (env.MISCHIEF_PEON_BOXES !== "on") {
    return false;
  }

  if (env.MISCHIEF_BOX_LINK === "signed") {
    return (
      Boolean(env.MISCHIEF_BOX_URL) && Boolean(env.MISCHIEF_BOX_LINK_SIGNER)
    );
  }

  return requireNonemptyBearer
    ? Boolean(env.MISCHIEF_BOX_URL) && Boolean(env.MISCHIEF_BOX_KEY)
    : env.MISCHIEF_BOX_URL !== undefined && env.MISCHIEF_BOX_KEY !== undefined;
};

type BoxLinkDisposition = "lost" | "held" | "rejected";

export const boxLinkFault = (
  linkFailure: BoxLinkDisposition,
  details: ConstructorParameters<typeof PeonRefused>[0]
) => Object.assign(new PeonRefused(details), { linkFailure });

export type BoxLinkFault = ReturnType<typeof boxLinkFault>;

export const isBoxLinkFault = (fault: PeonRefused): fault is BoxLinkFault =>
  "linkFailure" in fault &&
  (fault.linkFailure === "lost" ||
    fault.linkFailure === "held" ||
    fault.linkFailure === "rejected");

export const linkFailure = (
  status: number,
  headers: Readonly<Record<string, string>>,
  reason: string
) => {
  const details = { httpStatus: status, reason };

  if (headers["x-mischief-box-operation-held"] === "true") {
    return boxLinkFault("held", details);
  }

  const ingress = headers["x-mischief-box-link-refusal"];

  if (
    status === 401 ||
    status === 403 ||
    (ingress !== undefined && (status < 500 || ingress === "redirect")) ||
    (status >= 300 && status < 400)
  ) {
    return boxLinkFault("rejected", details);
  }

  const transportStatus = status === 408 || status === 429 || status >= 500;

  if (
    ingress !== undefined ||
    (transportStatus && headers["x-mischief-box-manager-response"] !== "true")
  ) {
    return boxLinkFault("lost", details);
  }

  return null;
};

const signingFailed = () =>
  boxLinkFault("rejected", {
    reason:
      "Box-link signing failed. Set a dedicated ES256 MISCHIEF_BOX_LINK_SIGNER and an HTTPS MISCHIEF_BOX_URL origin, then retry with the same requestId.",
  });

const sha256 = (bytes: Uint8Array) =>
  Effect.tryPromise({
    try: crypto.subtle.digest.bind(
      crypto.subtle,
      "SHA-256",
      new Uint8Array(bytes)
    ),
    catch: signingFailed,
  }).pipe(Effect.map((hash) => base64url(new Uint8Array(hash))));

export const boxRequest = Effect.fn("BoxLink.request")(function* boxRequest(
  link: ReturnType<typeof boxLink>,
  input: {
    readonly method: "GET" | "DELETE" | "POST";
    readonly target: string;
    readonly json?: string | undefined;
    readonly operationId?: string | undefined;
  }
) {
  if (link.mode === "local") {
    const request = HttpClientRequest.make(input.method)(
      new URL(input.target, link.url).href
    ).pipe(
      HttpClientRequest.setHeaders({
        authorization: `Bearer ${link.key}`,
        "content-type": "application/json",
      })
    );

    return input.json === undefined
      ? request
      : HttpClientRequest.bodyText(request, input.json);
  }

  const origin = yield* Effect.try({
    try: () => new URL(link.url),
    catch: signingFailed,
  });

  const url = new URL(input.target, origin);

  if (
    origin.protocol !== "https:" ||
    origin.href !== `${origin.origin}/` ||
    url.origin !== origin.origin ||
    url.href !== origin.origin + input.target
  ) {
    return yield* signingFailed();
  }

  const encoder = new TextEncoder();
  const bytes = encoder.encode(input.json ?? "");

  if (bytes.byteLength > 8 * 1024 * 1024) {
    return yield* boxLinkFault("rejected", {
      reason:
        "The box-link request exceeds 8 MiB. Send a smaller request with the same requestId.",
    });
  }

  const signer = yield* Schema.decodeEffect(Signer)(link.signer, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(signingFailed));

  const key = yield* Effect.tryPromise({
    // @effect-diagnostics-next-line asyncFunction:off -- The overloaded WebCrypto import requires a typed Promise thunk.
    try: async () =>
      await crypto.subtle.importKey(
        "jwk",
        signer.key,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"]
      ),
    catch: signingFailed,
  });

  const nonce = yield* SecureRandom.SecureRandom.use((random) =>
    random.uuidV4()
  ).pipe(Effect.provide(SecureRandom.layerWebCrypto));

  const operation = base64url(encoder.encode(input.operationId ?? nonce));
  const digest = yield* sha256(bytes);

  const commitment = yield* sha256(
    encoder.encode(
      JSON.stringify([input.method, input.target, digest, operation])
    )
  );

  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

  const token = yield* serviceToken(
    {
      aud: "urn:mischief:box-link:v1",
      exp: now + 60,
      iat: now,
      iss: signer.issuer,
      jti: nonce,
      lxm: `sh.mschf.mischief.boxLink.${commitment}`,
    },
    key
  ).pipe(Effect.mapError(signingFailed));

  const request = HttpClientRequest.make(input.method)(url.href).pipe(
    HttpClientRequest.setHeaders({
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-mischief-box-operation": operation,
    })
  );

  return input.json === undefined
    ? request
    : HttpClientRequest.bodyUint8Array(request, bytes, "application/json");
});
