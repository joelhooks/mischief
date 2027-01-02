import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Redacted,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { BridgeFailure } from "./bridge-failure.js";
import { catalogueFailure, monitorCatalogue } from "./catalogue.js";
import type { Health } from "./catalogue.js";
import { completionOf } from "./pi-output.js";
import { promptOf } from "./protocol.js";
import type { Completion, ResponsesRequest } from "./protocol.js";

export const CALL_TIMEOUT_MS = 1_380_000;

export const OUTPUT_LIMIT = 16 * 1024 * 1024;

export interface PiConfig {
  readonly claude: string;
  readonly cliproxyKey: Redacted.Redacted;
  readonly cliproxyUrl: string;
  readonly extension: string;
  readonly home: string;
  readonly pi: string;
}

const privateHome = (override: string) =>
  Effect.gen(function* prepareHome() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const service = process.env.HOME;

    if (service === undefined || !path.isAbsolute(service)) {
      return yield* Effect.fail(
        new BridgeFailure({
          status: 500,
          message:
            "Cannot isolate Claude settings without an absolute service HOME. Set HOME to the service user’s home and restart the bridge.",
        })
      );
    }

    const requested =
      override === ""
        ? path.join(service, ".local/state/mischief/opus-home")
        : override;

    const invalid = new BridgeFailure({
      status: 500,
      message:
        "MISCHIEF_OPUS_HOME must be a dedicated absolute directory, not the service home or its ancestor. Unset MISCHIEF_OPUS_HOME and restart to isolate Claude settings.",
    });

    if (!path.isAbsolute(requested)) {
      return yield* invalid;
    }

    const parent = yield* fs.realPath(service);
    yield* fs.makeDirectory(requested, { recursive: true, mode: 0o700 });
    const home = yield* fs.realPath(requested);

    if (parent === home || parent.startsWith(path.join(home, "/"))) {
      return yield* invalid;
    }

    yield* fs.chmod(home, 0o700);

    return home;
  });

export const childEnvironment = (
  home: string,
  agentDir: string,
  maxTokens: number
) => ({
  CLAUDE_BRIDGE_DEBUG: "0",
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens),
  CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
  HOME: home,
  LANG: "C.UTF-8",
  PATH: process.env.PATH,
  PI_CODING_AGENT_DIR: agentDir,
  PI_OFFLINE: "1",
  PI_SKIP_VERSION_CHECK: "1",
  PI_TELEMETRY: "0",
  RATKING_NAME: "off",
});

export const piArguments = (
  extension: string,
  { model, reasoning }: ResponsesRequest
) => [
  "--no-session",
  "-p",
  "--no-tools",
  "--no-extensions",
  "-e",
  extension,
  "--no-skills",
  "--no-prompt-templates",
  "--model",
  `claude-bridge/${model}`,
  "--thinking",
  reasoning.effort === "max" ? "xhigh" : reasoning.effort,
  "--mode",
  "json",
  "--system-prompt",
  "You are a review peon. The input is a JSON envelope with instructions and text messages. Follow its instructions and review only the supplied text. You have no tools.",
];

const collect = <E>(stream: Stream.Stream<Uint8Array, E>, limit: number) =>
  Effect.gen(function* boundedOutput() {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    yield* Stream.runForEach(stream, (chunk) => {
      bytes += chunk.byteLength;

      if (bytes > limit) {
        return Effect.fail(
          new BridgeFailure({
            message:
              "Pi output exceeded the bridge's byte limit. Reduce this review's input and output cap before resubmitting.",
            status: 502,
          })
        );
      }

      chunks.push(chunk);

      return Effect.void;
    });
    const joined = new Uint8Array(bytes);
    let offset = 0;

    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return new TextDecoder().decode(joined);
  });

export class PiProcess extends Context.Service<
  PiProcess,
  {
    readonly health: Effect.Effect<Health>;
    readonly run: (
      request: ResponsesRequest
    ) => Effect.Effect<Completion, BridgeFailure>;
  }
>()("@mischief/model-bridge/PiProcess") {
  static readonly layer = (config: PiConfig) =>
    Layer.effect(
      PiProcess,
      Effect.gen(function* makePiProcess() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

        const home = yield* privateHome(config.home);

        const agentDir = yield* fs.makeTempDirectoryScoped({
          prefix: "mischief-opus-agent-",
        });

        yield* fs.chmod(agentDir, 0o700);
        yield* fs.writeFileString(
          path.join(agentDir, "settings.json"),
          JSON.stringify({
            cacheWarming: "off",
            compaction: { enabled: false },
            retry: {
              enabled: false,
              maxRetries: 0,
              provider: { maxRetries: 0 },
            },
          }),
          { mode: 0o600 }
        );
        yield* fs.writeFileString(
          path.join(agentDir, "claude-bridge.json"),
          JSON.stringify({
            provider: {
              env: {
                ANTHROPIC_AUTH_TOKEN: Redacted.value(config.cliproxyKey),
                ANTHROPIC_BASE_URL: config.cliproxyUrl,
              },
              pathToClaudeCodeExecutable: config.claude,
              plan: "max",
            },
          }),
          { mode: 0o600 }
        );

        const probe = Effect.scoped(
          Effect.gen(function* verifyCatalogue() {
            const child = yield* spawner.spawn(
              ChildProcess.make(
                config.pi,
                [
                  "--no-extensions",
                  "-e",
                  config.extension,
                  "--no-skills",
                  "--no-prompt-templates",
                  "--list-models",
                  "claude-opus-5-",
                ],
                {
                  cwd: agentDir,
                  env: childEnvironment(home, agentDir, 128_000),
                  extendEnv: false,
                  forceKillAfter: "2 seconds",
                  stdin: "ignore",
                }
              )
            );

            const [stdout, exit] = yield* Effect.all(
              [
                collect(child.stdout, 64 * 1024),
                child.exitCode,
                Stream.runDrain(child.stderr),
              ],
              { concurrency: "unbounded" }
            );

            if (Number(exit) !== 0) {
              return yield* catalogueFailure(
                `Pi catalogue check exited with code ${Number(exit)}.`
              );
            }

            return stdout;
          }).pipe(
            Effect.timeoutOrElse({
              duration: "30 seconds",
              orElse: () =>
                Effect.fail(
                  catalogueFailure(
                    "Pi catalogue check timed out after 30 seconds."
                  )
                ),
            })
          )
        );

        const { health, refuseCustom, admit } = yield* monitorCatalogue(
          probe.pipe(
            Effect.mapError((error) =>
              Predicate.isTagged(error, "BridgeFailure") && error.status === 503
                ? error
                : catalogueFailure(
                    "Pi catalogue check could not start or read Pi."
                  )
            )
          )
        );

        const run = Effect.fn("PiProcess.run")(
          function* run(request: ResponsesRequest) {
            yield* admit(request.model);

            const cwd = yield* fs.makeTempDirectoryScoped({
              prefix: "mischief-opus-call-",
            });

            const child = yield* spawner.spawn(
              ChildProcess.make(
                config.pi,
                piArguments(config.extension, request),
                {
                  cwd,
                  env: childEnvironment(
                    home,
                    agentDir,
                    request.max_output_tokens ?? 128_000
                  ),
                  extendEnv: false,
                  forceKillAfter: "2 seconds",
                  stdin: Stream.make(
                    new TextEncoder().encode(promptOf(request))
                  ),
                }
              )
            );

            const [stdout, stderr, exit] = yield* Effect.all(
              [
                collect(child.stdout, OUTPUT_LIMIT),
                collect(child.stderr, 64 * 1024),
                child.exitCode,
              ],
              { concurrency: "unbounded" }
            );

            yield* Effect.logInfo({
              event: "pi_exit",
              exitCode: Number(exit),
              stderrBytes: new TextEncoder().encode(stderr).byteLength,
              stdoutBytes: new TextEncoder().encode(stdout).byteLength,
            });

            if (
              stderr.includes(
                `Model "claude-bridge/${request.model}" not found. Use --list-models to see available models.`
              )
            ) {
              return yield* catalogueFailure(
                `Pi could not resolve claude-bridge/${request.model} when the call started.`
              );
            }

            yield* refuseCustom(request.model, stderr);

            return yield* completionOf(
              stdout,
              Number(exit),
              stderr,
              request.model
            );
          },
          Effect.scoped,
          Effect.catchTag("PlatformError", () =>
            Effect.fail(
              new BridgeFailure({
                message:
                  "The bridge could not start or collect Pi. Check MISCHIEF_OPUS_PI_BIN, MISCHIEF_OPUS_CLAUDE_BIN and MISCHIEF_OPUS_EXTENSION, then resume the run.",
                status: 500,
              })
            )
          )
        );

        return PiProcess.of({ health, run });
      })
    );
}
