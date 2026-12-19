import { Schema } from "effect";
import { constVoid } from "effect/Function";

export class ResearchFaultError extends Error {
  override readonly name = "ResearchFaultError";
}

export const RESEARCH_URL_LIMIT = 2048;

export const checkResearchUrlSize = (target: string) => {
  if (new TextEncoder().encode(target).length > RESEARCH_URL_LIMIT) {
    throw new ResearchFaultError(
      "Research target URLs must fit in 2048 bytes after encoding. Shorten the URL or query and retry."
    );
  }
};

export const BODY_LIMIT = 2 * 1024 * 1024;

export const TEXT_LIMIT = 64 * 1024;

const TRUNCATED = "\n[truncated]";

const decodeChunk = Schema.decodeUnknownSync(Schema.Uint8Array);

// @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
export const get = async (
  fetcher: typeof fetch,
  url: URL,
  signal: AbortSignal,
  headers: HeadersInit = {}
) => {
  const outbound = new Headers(headers);

  if (
    outbound.has("authorization") ||
    outbound.has("x-subscription-token") ||
    outbound.has("cookie") ||
    outbound.has("proxy-authorization")
  ) {
    throw new ResearchFaultError(
      "Worker research requests cannot carry credentials. Use the dedicated proxy."
    );
  }

  const request = {
    credentials: "omit",
    headers: outbound,
    method: "GET",
    redirect: "manual",
    signal,
  } as const;

  return await fetcher(url, request);
};

export const discard = (response: Response) => {
  void response.body?.cancel().catch(constVoid);
};

// @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
export const readText = async (response: Response, limit = BODY_LIMIT) => {
  const reader = response.body?.getReader();

  if (reader === undefined) {
    return { text: "", truncated: false };
  }

  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let left = limit;

  const proxyTruncated =
    response.headers.get("x-mischief-research-truncated") === "1";

  try {
    while (true) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Read one chunk at a time so the byte cap can cancel the stream.
      const chunk = await reader.read();

      if (chunk.done) {
        return {
          text: chunks.join("") + decoder.decode(),
          truncated: proxyTruncated,
        };
      }

      const value = decodeChunk(chunk.value);

      chunks.push(decoder.decode(value.subarray(0, left), { stream: true }));

      if (value.byteLength > left) {
        void reader.cancel().catch(constVoid);

        return { text: chunks.join(""), truncated: true };
      }

      left -= value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
};

// @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
export const decodeJson = async <A>(
  schema: Schema.Codec<A, unknown>,
  response: Response,
  limit = BODY_LIMIT
) => {
  const { text, truncated } = await readText(response, limit);

  if (truncated) {
    throw new ResearchFaultError(
      "The provider returned more data than this tool can read. Narrow the request and retry."
    );
  }

  return Schema.decodeSync(Schema.fromJsonString(schema))(text);
};

export const cappedText = (
  text: string,
  truncated: boolean,
  limit = TEXT_LIMIT
) => {
  const bytes = new TextEncoder().encode(text);

  if (bytes.byteLength <= limit && !truncated) {
    return { text, truncated: false };
  }

  return {
    text:
      new TextDecoder().decode(
        bytes.subarray(0, limit - TRUNCATED.length - 3)
      ) + TRUNCATED,
    truncated: true,
  };
};

const withoutControls = (text: string) =>
  text.replaceAll(/[^\P{Cc}\r\n\t]/gu, "");

export const publicText = (text: string) =>
  withoutControls(text)
    .replaceAll(
      /\b(?:authorization|x-subscription-token|proxy-authorization)\s*[:=][^\r\n]*/giu,
      "[redacted]"
    )
    .replaceAll(
      /\b(?:bearer\s+[\w.~+/=-]+|gh[pousr]_[\da-z_]+|github_pat_[\da-z_]+|sk-[\da-z_-]{12,})/giu,
      "[redacted]"
    )
    .replaceAll(/\beyJ[\w-]*(?:\.[\w-]+\.[\w-]*)?/giu, (candidate) =>
      candidate.includes(".") ? "[redacted]" : candidate
    );
