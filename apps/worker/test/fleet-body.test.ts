import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  MAX_FLEET_BODY_BYTES,
  readFleetBody,
  withReadBody,
} from "../src/fleet-body.js";

it.effect("caps unknown-length bodies before requesting the next chunk", () =>
  Effect.gen(function* cappedStream() {
    let pulls = 0;
    let cancelled = false;

    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(
            new Uint8Array(pulls === 1 ? MAX_FLEET_BODY_BYTES : 1)
          );
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );

    const streamInit = { body, duplex: "half", method: "POST" };

    const request = new Request(
      "https://example.invalid/submitPlan",
      streamInit
    );

    expect(yield* Effect.promise(readFleetBody.bind(null, request))).toBeNull();
    expect(pulls).toBe(2);
    expect(cancelled).toBe(true);
  })
);

it.effect(
  "accepts exactly the byte limit and rejects an oversized declared body without reading",
  () =>
    Effect.gen(function* declaredSize() {
      const url = "https://example.invalid/submitPlan";
      const text = "é".repeat(MAX_FLEET_BODY_BYTES / 2);
      const atLimit = new Request(url, { body: text, method: "POST" });

      const oversized = new Request(url, {
        body: text,
        headers: { "content-length": String(MAX_FLEET_BODY_BYTES + 1) },
        method: "POST",
      });

      expect(yield* Effect.promise(readFleetBody.bind(null, atLimit))).toBe(
        text
      );
      expect(
        yield* Effect.promise(readFleetBody.bind(null, oversized))
      ).toBeNull();
      expect(oversized.bodyUsed).toBe(false);
    })
);

it.effect("hands a read body on with the request it came in", () =>
  Effect.gen(function* handsOn() {
    const text = '{"runId":"é"}';

    const request = new Request("https://example.invalid/submitPlan", {
      body: text,
      headers: { "content-length": "14", "content-type": "application/json" },
      method: "POST",
    });

    expect(withReadBody(request, text)).toBe(request);
    yield* Effect.promise(readFleetBody.bind(null, request));

    const again = withReadBody(request, text);

    expect(again.url).toBe(request.url);
    expect(again.method).toBe("POST");
    expect([...again.headers]).toEqual([["content-type", "application/json"]]);
    expect(yield* Effect.promise(again.text.bind(again))).toBe(text);
  })
);
