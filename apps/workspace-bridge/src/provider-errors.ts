import {
  brotliDecompressSync,
  gunzipSync,
  inflateSync,
  zstdDecompressSync,
} from "node:zlib";

import { Effect, Option, Schema, Stream } from "effect";
import type { HttpClientResponse } from "effect/http/HttpClientResponse";

const ProviderError = Schema.Struct({
  error: Schema.Struct({
    code: Schema.optionalKey(Schema.Unknown),
    message: Schema.optionalKey(Schema.Unknown),
    type: Schema.optionalKey(Schema.Unknown),
  }),
});

type DecodedError = Option.Option<typeof ProviderError.Type>;

const ERROR_LIMIT = { maxOutputLength: 64 * 1024 };

const decompressed = (bytes: Uint8Array, encoding: string | undefined) => {
  switch (encoding ?? "") {
    case "br": {
      return brotliDecompressSync(bytes, ERROR_LIMIT);
    }

    case "deflate": {
      return inflateSync(bytes, ERROR_LIMIT);
    }

    case "gzip": {
      return gunzipSync(bytes, ERROR_LIMIT);
    }

    case "zstd": {
      return zstdDecompressSync(bytes, ERROR_LIMIT);
    }

    default: {
      return bytes;
    }
  }
};

const readable = Option.liftThrowable(decompressed);

export const providerErrorOf = (
  bytes: Uint8Array,
  encoding: string | undefined
) =>
  readable(bytes, encoding).pipe(
    Option.map((decoded) => new TextDecoder().decode(decoded)),
    Option.flatMap(Schema.decodeOption(Schema.fromJsonString(ProviderError)))
  );

const overloaded = (status: number, error: DecodedError) =>
  status === 529 ||
  (Option.isSome(error) && error.value.error.type === "overloaded_error");

export const retryableProvider = (status: number, error: DecodedError) =>
  [429, 503].includes(status) || overloaded(status, error);

const ErrorType = Schema.Literals([
  "api_error",
  "authentication_error",
  "billing_error",
  "insufficient_quota",
  "invalid_request_error",
  "not_found_error",
  "overloaded_error",
  "permission_error",
  "rate_limit_error",
  "request_too_large",
  "requests",
  "server_error",
  "timeout_error",
  "tokens",
  "usage_limit_reached",
]);

const errorTypeOf = (error: DecodedError) =>
  error.pipe(
    Option.map(({ error: { type } }) => type),
    Option.filter(Schema.is(ErrorType)),
    Option.getOrUndefined
  );

interface Recovery {
  readonly sentence: (numbers: readonly number[]) => string;
  readonly statuses: readonly number[];
  readonly types: readonly unknown[];
  readonly wording: RegExp;
}

const invalid = ["invalid_request_error"];

const oversized = [...invalid, "request_too_large"];

const tooLong = "prompt is too long. Shorten the history and retry.";

const piRecoveries: readonly Recovery[] = [
  {
    sentence: () => tooLong,
    statuses: [400, 413],
    types: oversized,
    wording:
      /exceeds the context window|maximum context length is \d+ tokens/iu,
  },
];

const claudeCodeRecoveries: readonly Recovery[] = [
  {
    sentence: () => tooLong,
    statuses: [400, 413],
    types: oversized,
    wording: /prompt is too long/iu,
  },
  {
    sentence: ([input, output, limit]) =>
      `input length and \`max_tokens\` exceed context limit: ${input} + ${output} > ${limit}. Lower max_tokens and retry.`,
    statuses: [400],
    types: invalid,
    wording:
      /input length and `max_tokens` exceed context limit: (?<input>\d{1,9}) \+ (?<output>\d{1,9}) > (?<limit>\d{1,9})(?!\d)/u,
  },
  {
    sentence: () =>
      "Could not process image: the provider refused its size or format. Remove or shrink it and retry.",
    statuses: [400],
    types: invalid,
    wording:
      /image exceeds|image dimensions exceed|image was specified using|could not process image/iu,
  },
  {
    sentence: () =>
      "Invalid `signature` in `thinking` block. Remove the thinking blocks and retry.",
    statuses: [400],
    types: invalid,
    wording:
      /invalid `signature` in `thinking` block|invalid `data` in `redacted_thinking` block|thinking` blocks .{0,60}cannot be modified|thinking\.signature: field required/iu,
  },
];

const QUOTA_SPENT =
  /insufficient_quota|quota exceeded|exceeded your current quota|out of budget|billing/iu;

const quotaSpent = (
  status: number,
  { code, message, type }: typeof ProviderError.Type.error
) =>
  status === 429 &&
  [code, message, type].some(
    (value) => Schema.is(Schema.String)(value) && QUOTA_SPENT.test(value)
  );

const recoverySentence = (
  status: number,
  error: DecodedError,
  messages: boolean
) => {
  if (Option.isNone(error)) {
    return null;
  }

  const { message, type } = error.value.error;

  if (quotaSpent(status, error.value.error)) {
    return "The provider answered HTTP 429: quota exceeded. A retry will not help. Ask the host operator to check the provider's quota.";
  }

  if (!Schema.is(Schema.String)(message)) {
    return null;
  }

  for (const { sentence, statuses, types, wording } of messages
    ? claudeCodeRecoveries
    : piRecoveries) {
    const match =
      statuses.includes(status) && types.includes(type)
        ? wording.exec(message)
        : null;

    if (match !== null) {
      return sentence(match.slice(1).map(Number));
    }
  }

  return null;
};

export const clientError = Effect.fnUntraced(function* clientError(
  { provider, retry }: { readonly provider: string; readonly retry: string },
  { headers, status }: Pick<HttpClientResponse, "headers" | "status">,
  error: DecodedError,
  messages: boolean
) {
  const type = errorTypeOf(error);

  yield* Effect.logWarning({
    event: "peon_provider_error",
    provider,
    status,
    type: type ?? "unlisted",
  });

  const message =
    recoverySentence(status, error, messages) ??
    `The ${provider} provider answered HTTP ${status}${overloaded(status, error) ? " (overloaded)" : ""}; its own text stays on the host. Check the request, or ask the host operator to check the provider, then ${retry}.`;

  const detail = type === undefined ? { message } : { message, type };

  return {
    body: Stream.make(
      new TextEncoder().encode(
        JSON.stringify(
          messages ? { error: detail, type: "error" } : { error: detail }
        )
      )
    ),
    contentType: "application/json",
    headers: Object.fromEntries(
      Object.entries(headers).filter(
        ([name]) => messages && name.startsWith("anthropic-ratelimit-")
      )
    ),
    status,
  };
});
