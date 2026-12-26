import { NodeServices } from "@effect/platform-node";
import { it, expect, vi } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";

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

const allowed = {
  DOCKER_API_VERSION: "1.47",
  DOCKER_CERT_PATH: "/fixture/certificates",
  DOCKER_CONFIG: "/fixture/docker",
  DOCKER_CONTEXT: "fixture",
  DOCKER_HOST: "unix:///fixture/docker.sock",
  DOCKER_TLS_VERIFY: "1",
  HOME: "/fixture/home",
  PATH: "/fixture/bin:/usr/bin:/bin",
  RATKING_CONFIG: "/fixture/rat-king.json",
};

const fixed = { GIT_TERMINAL_PROMPT: "0", LANG: "C.UTF-8" };

const expectOnly = (
  environment: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>
) => {
  expect(new Set(Object.keys(environment))).toEqual(
    new Set(Object.keys(expected))
  );
  expect(environment).toEqual(expected);
};

const childEnvironment = Effect.fnUntraced(function* childEnvironment(
  service: Readonly<Record<string, string>>,
  searchPath?: string
) {
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      for (const name of Object.keys(allowed)) {
        vi.stubEnv(name, service[name]);
      }

      for (const [name, value] of Object.entries(service)) {
        vi.stubEnv(name, value);
      }
    }),
    () => Effect.sync(() => vi.unstubAllEnvs())
  );

  const output = yield* Runner.use(({ run }) =>
    run({ args: ["-0"], executable: "/usr/bin/env" })
  ).pipe(
    Effect.provide(
      Layer.suspend(() =>
        boxRunnerLayer(searchPath).pipe(
          Layer.provide(NodeServices.layer),
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv()))
        )
      )
    )
  );

  return Object.fromEntries(
    output.stdout
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf("=");

        return [line.slice(0, at), line.slice(at + 1)];
      })
  );
}, Effect.scoped);

it.effect(
  "a box host command gets every allowed setting the service has and nothing else from it",
  () =>
    Effect.gen(function* allowedOnly() {
      const environment = yield* childEnvironment({
        ...allowed,
        MISCHIEF_FIXTURE_SECRET: "must-not-reach-a-child",
      });

      expectOnly(environment, { ...allowed, ...fixed });
    })
);

it.effect(
  "a box host command gets no allowed setting the service lacks, and an explicit search path wins",
  () =>
    Effect.gen(function* missingSettings() {
      const service = { HOME: allowed.HOME, PATH: allowed.PATH };
      expectOnly(yield* childEnvironment(service), { ...service, ...fixed });
      expectOnly(yield* childEnvironment(service, "/fixture/other"), {
        ...service,
        ...fixed,
        PATH: "/fixture/other",
      });
    })
);
