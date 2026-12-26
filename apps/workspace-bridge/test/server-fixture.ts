import type { createServer } from "@mischief/model-bridge/server";
import { Deferred, Effect, Schema } from "effect";

export const observedServer = Effect.fnUntraced(function* observedServer(
  create: () => ReturnType<typeof createServer>
) {
  const listening = yield* Deferred.make<number>();

  return {
    makeServer: () => {
      const server = create();
      server.once("listening", () => {
        const { port } = Schema.decodeUnknownSync(
          Schema.Struct({ port: Schema.Finite })
        )(server.address());

        Deferred.doneUnsafe(listening, Effect.succeed(port));
      });

      return server;
    },
    port: Deferred.await(listening),
  };
});
