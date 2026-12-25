import { createServer } from "node:net";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, FileSystem, Layer, Path } from "effect";
import { FetchHttpClient } from "effect/http";

import { freePort, PortTaken, post, prepare, start } from "./workerd.js";

const services = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const takenPort = Effect.acquireRelease(
  Effect.gen(function* takePort() {
    const port = yield* freePort;
    const server = createServer();

    yield* Effect.callback<number>((resume) => {
      server.listen(port, "127.0.0.1", () => {
        resume(Effect.succeed(port));
      });
    });

    return { port, server };
  }),
  ({ server }) =>
    Effect.sync(() => {
      server.close();
    })
).pipe(Effect.map(({ port }) => port));

const portsFrom = (ports: readonly number[]) => {
  const given: number[] = [];

  return {
    given,
    next: Effect.suspend(() => {
      const port = ports[given.length];

      if (port === undefined) {
        return Effect.die("asked for one port too many");
      }

      given.push(port);

      return Effect.succeed(port);
    }),
  };
};

it.live(
  "workerd moves to a new port when its own is taken, up to three times",
  () =>
    Effect.gen(function* moves() {
      const taken = yield* takenPort;
      const free = yield* freePort;
      const world = yield* prepare(30_000);
      const { given, next } = portsFrom([taken, taken, free]);

      world.port = taken;
      yield* start(world, undefined, next);

      expect(given).toEqual([taken, taken, free]);
      expect(world.port).toBe(free);
      expect((yield* post(world, "inspectRun", { runId: "none" })).status).toBe(
        422
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "a port taken every time fails with that reason after three new ports",
  () =>
    Effect.gen(function* givesUp() {
      const taken = yield* takenPort;
      const world = yield* prepare(30_000);
      const { given, next } = portsFrom([taken, taken, taken]);

      world.port = taken;

      const error = yield* start(world, undefined, next).pipe(Effect.flip);

      expect(error).toBeInstanceOf(PortTaken);
      expect(given).toHaveLength(3);
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "a worker that crashes at startup fails at once with its own error",
  () =>
    Effect.gen(function* crashes() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const world = yield* prepare(30_000);
      const { given, next } = portsFrom([]);

      yield* fs.writeFileString(
        path.join(world.dir, "worker.js"),
        'throw new Error("bind(): Address already in use, says the worker");'
      );

      const exit = yield* start(world, undefined, next).pipe(Effect.exit);

      expect(given).toEqual([]);
      expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(
        "Address already in use, says the worker"
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);
