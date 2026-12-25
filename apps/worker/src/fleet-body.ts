import { Schema } from "effect";

export const MAX_FLEET_BODY_BYTES = 1_048_576;

export const FLEET_BODY_TOO_LARGE = `Requests may carry at most ${MAX_FLEET_BODY_BYTES} bytes. This one is larger, so nothing was stored or run. Send only the parts of each doc the steps need, or split the work into several runs, then retry.`;

export const bodyTooLarge = () =>
  Response.json(
    { error: "FleetBodyTooLarge", message: FLEET_BODY_TOO_LARGE },
    { status: 413 }
  );

export const withReadBody = (request: Request, body: string) => {
  if (!request.bodyUsed) {
    return request;
  }

  const headers = new Headers(request.headers);
  headers.delete("content-length");

  return new Request(request.url, { body, headers, method: request.method });
};

const readChunk = Schema.decodeUnknownSync(Schema.Uint8Array);

// @effect-diagnostics-next-line asyncFunction:off -- Worker request admission reads a native stream at the HTTP boundary.
export const readFleetBody = async (
  request: Request
): Promise<string | null> => {
  const declared = request.headers.get("content-length");

  if (
    declared !== null &&
    /^\d+$/u.test(declared) &&
    Number(declared) > MAX_FLEET_BODY_BYTES
  ) {
    return null;
  }

  if (request.body === null) {
    return "";
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  const pieces: string[] = [];
  let bytes = 0;

  try {
    let next = await reader.read();

    while (!next.done) {
      const chunk = readChunk(next.value);
      bytes += chunk.byteLength;

      if (bytes > MAX_FLEET_BODY_BYTES) {
        return null;
      }

      pieces.push(decoder.decode(chunk, { stream: true }));
      // oxlint-disable-next-line eslint/no-await-in-loop -- enforce the byte cap before requesting another chunk.
      next = await reader.read();
    }

    return pieces.join("") + decoder.decode();
  } finally {
    void reader.cancel().catch(() => null);
    reader.releaseLock();
  }
};
