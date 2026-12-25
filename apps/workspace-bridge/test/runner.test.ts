import { NodeServices } from "@effect/platform-node";
import { it, expect } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { boxRunnerLayer } from "../src/box/runner.js";
import { Runner } from "../src/runner.js";

for (const [name, layer] of [
  ["workspace", Runner.layer],
  ["box", boxRunnerLayer()],
] as const) {
  it.effect.each([0, 1])(
    `${name} drains 1 MiB of diagnostics and preserves exit %i`,
    (exit) =>
      Effect.gen(function* noisy() {
        const runner = yield* Runner;

        const result = yield* runner.run({
          executable: "sh",
          args: [
            "-c",
            `printf prefix >&2; head -c 1048576 /dev/zero >&2; printf done; exit ${exit}`,
          ],
        });

        expect(result.exit).toBe(exit);
        expect(result.stdout).toBe("done");
        expect(result.stderrTruncated).toBe(true);
        expect(result.stderr?.length).toBe(65_536);
        expect(result.stderr?.startsWith("prefix")).toBe(true);
      }).pipe(Effect.provide(layer.pipe(Layer.provide(NodeServices.layer))))
  );
  it.effect(
    `${name} refuses oversized stdout without exposing argv or paths`,
    () =>
      Effect.gen(function* tooLarge() {
        const runner = yield* Runner;

        const failure = yield* runner
          .run({
            executable: "/bin/sh",
            args: ["-c", "printf must-not-log; head -c 16777216 /dev/zero"],
          })
          .pipe(Effect.flip);

        expect(failure.status).toBe(400);
        expect(failure.message).toContain("sh");
        expect(failure.message).toContain("stdout");
        expect(failure.message).not.toMatch(/must-not-log|\/bin|\/dev/u);
      }).pipe(Effect.provide(layer.pipe(Layer.provide(NodeServices.layer))))
  );
}
