import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Result, Schema, Stream } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import declines from "../../model-bridge/test/claude-code-declines.json" with { type: "json" };
import { promptEvents } from "../src/box/prompt-events.js";
import { workspaceCompletion } from "../src/pi-output.js";
import recordings from "./pi-retry-recordings.json" with { type: "json" };

const model = "peon/gpt-6.2-sol";

const CHUNK = 4096;

const linesOf = (events: readonly unknown[]) =>
  events.map((event) => `${JSON.stringify(event)}\n`);

const chunksOf = (bytes: Uint8Array, size: number) => {
  const chunks: Uint8Array[] = [];

  for (let start = 0; start < bytes.byteLength; start += size) {
    chunks.push(bytes.subarray(start, start + size));
  }

  return chunks;
};

const readBox = (
  stdout: string,
  exit: number,
  size: number,
  provider: string
) =>
  Effect.gen(function* readStream() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const file = yield* fs.open(path.join(dir, "events.jsonl"), { flag: "w" });
    const events = promptEvents(file, provider);

    yield* events.consume(
      Stream.fromIterable(chunksOf(new TextEncoder().encode(stdout), size))
    );

    return yield* Effect.result(events.finish(exit));
  }).pipe(Effect.scoped, Effect.orDie);

const readBoth = Effect.fnUntraced(function* readBoth(
  stdout: string,
  exit: number,
  size: number,
  provider: string = model
) {
  const box = yield* readBox(stdout, exit, size, provider);

  const plan = yield* Effect.result(
    workspaceCompletion(stdout, exit, provider)
  );

  expect(box.pipe(Result.map(({ completion }) => completion))).toEqual(plan);

  return box;
});

const Recorded = Schema.Struct({
  message: Schema.optionalKey(
    Schema.Struct({
      role: Schema.String,
      stopReason: Schema.optionalKey(Schema.String),
    })
  ),
  type: Schema.String,
});

const assistantEnd = (message: Readonly<Record<string, Schema.Json>>) => ({
  message: {
    content: [{ text: "answer", type: "text" }],
    role: "assistant",
    stopReason: "stop",
    usage: { cacheRead: 0, cacheWrite: 0, input: 1, output: 1 },
    ...message,
  },
  type: "message_end",
});

const opus = "claude-bridge/claude-opus-5-6";

const readOpus = (events: readonly unknown[]) =>
  readBoth(linesOf(events).join(""), 0, CHUNK, opus).pipe(
    Effect.flatMap(Effect.fromResult)
  );

it.effect(
  "a declined turn ends as a final 400 in fixed words, at the start and after a tool; a box is told to start a new one, a checkout is not",
  () =>
    Effect.gen(function* declinedTurn() {
      for (const before of [[], [assistantEnd({ stopReason: "toolUse" })]]) {
        for (const { client: errorMessage } of [
          ...declines.recorded,
          ...declines.live,
        ]) {
          const stdout = linesOf([
            ...before,
            assistantEnd({ errorMessage, stopReason: "error" }),
          ]).join("");

          const box = yield* readBox(stdout, 0, CHUNK, opus).pipe(
            Effect.flatMap(Effect.fromResult),
            Effect.flip
          );

          const checkout = yield* Effect.flip(
            workspaceCompletion(stdout, 0, opus)
          );

          for (const failure of [box, checkout]) {
            expect(failure.status).toBe(400);
            expect(failure.message).toMatch(
              /^The model declined this request\./u
            );
            expect(failure.message).not.toMatch(/safeguard|cyber|anthropic/iu);
          }

          expect(box.message).toContain("Save the work, start a new box");
          expect(box.message).not.toContain("submit it as new work");
          expect(checkout.message).toContain("submit it as new work");
          expect(checkout.message).not.toContain("box");
        }
      }
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "every named answering model in a box or checkout must be the requested one; a failed turn keeps its own error",
  () =>
    Effect.gen(function* servedModels() {
      const own = { responseModel: "claude-opus-5-6" };
      const other = { responseModel: "claude-opus-4-8" };

      for (const events of [
        [assistantEnd(own)],
        [assistantEnd({})],
        [assistantEnd({ responseModel: "claude-opus-5-6-20261201" })],
      ]) {
        expect((yield* readOpus(events)).completion.text).toBe("answer");
      }

      for (const events of [
        [assistantEnd(other)],
        [assistantEnd({ ...other, stopReason: "toolUse" }), assistantEnd(own)],
      ]) {
        const failure = yield* Effect.flip(readOpus(events));
        expect(failure.status).toBe(400);
        expect(failure.message).toContain(
          "claude-opus-4-8 answered a request for claude-opus-5-6"
        );
      }

      const failed = yield* Effect.flip(
        readOpus([
          assistantEnd({
            errorMessage: "API Error: 503 busy",
            responseModel: "<synthetic>",
            stopReason: "error",
          }),
        ])
      );

      expect(failed.status).toBe(503);
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect("a turn Pi recovered by itself is done, as recorded from Pi", () =>
  Effect.gen(function* recovered() {
    for (const [events, toolCalls, turns] of [
      [recordings.recoveredAfterHttp503, ["bash"], 2],
      [recordings.recoveredAfterCutStream, [], 1],
    ] as const) {
      const output = yield* readBoth(linesOf(events).join(""), 0, CHUNK).pipe(
        Effect.flatMap(Effect.fromResult)
      );

      expect(output.completion.text).toBe("final finding");
      expect(output.completion.stopReason).toBe("stop");
      expect(output.toolCalls).toEqual(toolCalls);
      expect(output.completion.usage).toEqual({
        cacheRead: 5 * turns,
        cacheWrite: 0,
        input: 15 * turns,
        output: 7 * turns,
      });
    }
  }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "a turn whose attempts all failed stays failed although Pi exits with zero, as recorded from Pi",
  () =>
    Effect.gen(function* exhausted() {
      const failure = yield* readBoth(
        linesOf(recordings.everyAttemptFailed).join(""),
        0,
        CHUNK
      ).pipe(Effect.flatMap(Effect.fromResult), Effect.flip);

      expect(failure.status).toBe(503);
      expect(failure.message).toContain("Provider returned HTTP 503");
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "a recorded recovery cut off anywhere before its complete answer is failed",
  () =>
    Effect.gen(function* cutOff() {
      const events = recordings.recoveredAfterHttp503;
      const lines = linesOf(events);

      const answer = events.findIndex((event) => {
        const { message, type } = Schema.decodeUnknownSync(Recorded)(event);

        return type === "message_end" && message?.stopReason === "stop";
      });

      expect(answer).toBeGreaterThan(0);

      for (let kept = 0; kept <= lines.length; kept += 1) {
        for (const exit of [0, 137]) {
          const outcome = yield* readBoth(
            lines.slice(0, kept).join(""),
            exit,
            CHUNK
          );

          expect(Result.isSuccess(outcome), `${kept} lines, exit ${exit}`).toBe(
            kept > answer && exit === 0
          );
        }
      }
    }).pipe(Effect.provide(NodeServices.layer))
);

const Attempt = Schema.Struct({
  reason: Schema.Literals(["stop", "length", "toolUse", "error", "aborted"]),
  tokens: Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 0 })),
});

const outcomeOf = (reason: (typeof Attempt.Type)["reason"], index: number) =>
  reason === "error" || reason === "aborted"
    ? { errorMessage: `HTTP 503 at attempt ${index}`, stopReason: reason }
    : { stopReason: reason };

const following = {
  aborted: [],
  error: [{ type: "auto_retry_start", attempt: 1 }, { type: "agent_start" }],
  length: [],
  stop: [],
  toolUse: [{ type: "tool_execution_start", toolName: "bash" }],
} satisfies Record<(typeof Attempt.Type)["reason"], readonly unknown[]>;

const eventsOf = (
  { reason, tokens }: typeof Attempt.Type,
  index: number
): readonly unknown[] => [
  {
    type: "message_end",
    message: {
      ...outcomeOf(reason, index),
      role: "assistant",
      content:
        reason === "toolUse"
          ? [{ arguments: {}, id: "t", name: "bash", type: "toolCall" }]
          : [{ text: `answer ${index}`, type: "text" }],
      usage: {
        cacheRead: tokens,
        cacheWrite: tokens,
        input: tokens,
        output: tokens,
      },
    },
  },
  ...following[reason],
];

it.effect.prop(
  "the last assistant message decides how a turn ended, and every attempt's tokens count",
  {
    attempts: Arbitrary.schema(
      Schema.Array(Attempt).check(Schema.isMaxLength(6))
    ),
    chunk: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 300, minimum: 1 }))
    ),
    exit: Arbitrary.schema(Schema.Literals([0, 1, 137])),
  },
  ({ attempts, chunk, exit }) =>
    Effect.gen(function* lastDecides() {
      const outcome = yield* readBoth(
        linesOf(attempts.flatMap(eventsOf)).join(""),
        exit,
        chunk
      );

      const last = attempts.at(-1);
      const index = attempts.length - 1;

      if (last?.reason === "error" || last?.reason === "aborted") {
        const failure = yield* Effect.flip(Effect.fromResult(outcome));
        expect(failure.status).toBe(503);
        expect(failure.message).toContain(`HTTP 503 at attempt ${index}`);
      } else if (last === undefined || last.reason === "toolUse") {
        const failure = yield* Effect.flip(Effect.fromResult(outcome));
        expect(failure.status).toBe(502);
        expect(failure.message).toContain("without a final answer");
      } else if (exit === 0) {
        const { completion, toolCalls } = yield* Effect.fromResult(outcome);
        const total = attempts.reduce((sum, { tokens }) => sum + tokens, 0);

        expect(completion).toEqual({
          stopReason: last.reason,
          text: `answer ${index}`,
          usage: {
            cacheRead: total,
            cacheWrite: total,
            input: total,
            output: total,
          },
        });
        expect(toolCalls).toHaveLength(
          attempts.filter(({ reason }) => reason === "toolUse").length
        );
      } else {
        expect((yield* Effect.flip(Effect.fromResult(outcome))).status).toBe(
          500
        );
      }
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "output that cannot be read keeps a turn failed even when a complete answer follows",
  () =>
    Effect.gen(function* unreadable() {
      const answer = linesOf(eventsOf({ reason: "stop", tokens: 1 }, 0)).join(
        ""
      );

      for (const line of [
        "not JSON",
        '{"type":"message_end"}',
        '{"type":"message_end","message":{"role":"assistant","content":[]}}',
      ]) {
        const failure = yield* readBoth(`${line}\n${answer}`, 0, CHUNK).pipe(
          Effect.flatMap(Effect.fromResult),
          Effect.flip
        );

        expect(failure.status).toBe(502);
        expect(failure.message).toContain("Pi returned ");
      }
    }).pipe(Effect.provide(NodeServices.layer))
);
