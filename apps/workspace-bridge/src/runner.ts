import type { BridgeFailure } from "@mischief/model-bridge/bridge-failure";
import { Context, Effect, Layer, Stream } from "effect";
import type { PlatformError } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { refusal } from "./protocol.js";

export const OUTPUT_LIMIT = 16 * 1024 * 1024;

export interface Command {
  readonly args: readonly string[];
  readonly executable: string;
  readonly input?: string;
  readonly onStdout?: (chunk: Uint8Array) => Effect.Effect<void>;
  readonly consumeStdout?: (
    stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>
  ) => Effect.Effect<void, BridgeFailure | PlatformError.PlatformError>;
}

export interface ProcessOutput {
  readonly stderr?: string;
  readonly stderrTruncated?: boolean;
  readonly exit: number;
  readonly stdout: string;
}

export const collectBytes = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  limit: number
) =>
  Effect.gen(function* collectOutput() {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    yield* Stream.runForEach(stream, (chunk) => {
      bytes += chunk.byteLength;

      if (bytes > limit) {
        return Effect.fail(
          refusal(
            "Workspace command exceeded its output cap. Reduce the request and resume the run.",
            502
          )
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

    return joined;
  });

const commandName = (executable: string) => {
  const name = executable.split("/").at(-1) ?? "";

  return [
    "git",
    "docker",
    "tar",
    "sha256sum",
    "du",
    "chmod",
    "cp",
    "stat",
    "id",
    "env",
    "mv",
    "sync",
    "sh",
  ].includes(name)
    ? name
    : "host command";
};

export const collectStdout = (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  executable: string
) =>
  collectBytes(stream, OUTPUT_LIMIT).pipe(
    Effect.catchTag("BridgeFailure", () =>
      Effect.fail(
        refusal(
          `${commandName(executable)} stdout exceeded the 16 MiB limit. Reduce command output or the workspace size before retrying.`,
          400
        )
      )
    ),
    Effect.map((bytes) => new TextDecoder().decode(bytes))
  );

export const drainStderr = Effect.fnUntraced(function* drainStderr(
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>
) {
  const prefix = new Uint8Array(64 * 1024);
  let used = 0;
  let stderrTruncated = false;
  yield* Stream.runForEach(stream, (chunk) =>
    Effect.sync(() => {
      const length = Math.min(chunk.byteLength, prefix.length - used);
      prefix.set(chunk.subarray(0, length), used);
      used += length;

      if (length < chunk.byteLength) {
        stderrTruncated = true;
      }
    })
  );

  return {
    stderr: new TextDecoder().decode(prefix.subarray(0, used)),
    stderrTruncated,
  };
});

export class Runner extends Context.Service<
  Runner,
  {
    readonly run: (
      command: Command
    ) => Effect.Effect<ProcessOutput, BridgeFailure>;
  }
>()("@mischief/workspace-bridge/Runner") {
  static readonly layer = Layer.effect(
    Runner,
    Effect.gen(function* makeRunner() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const run = Effect.fn("WorkspaceRunner.run")(
        function* run(command: Command) {
          const child = yield* spawner.spawn(
            ChildProcess.make(command.executable, command.args, {
              env: {
                GIT_TERMINAL_PROMPT: "0",
                LANG: "C.UTF-8",
                PATH: "/usr/local/bin:/usr/bin:/bin",
              },
              extendEnv: false,
              forceKillAfter: "2 seconds",
              stdin:
                command.input === undefined
                  ? "ignore"
                  : Stream.make(new TextEncoder().encode(command.input)),
            })
          );

          const [stdout, diagnostics, exit] = yield* Effect.all(
            [
              collectStdout(
                command.onStdout === undefined
                  ? child.stdout
                  : child.stdout.pipe(Stream.tap(command.onStdout)),
                command.executable
              ),
              drainStderr(child.stderr),
              child.exitCode,
            ],
            { concurrency: "unbounded" }
          );

          return { exit: Number(exit), stdout, ...diagnostics };
        },
        Effect.scoped,
        Effect.catchTag("PlatformError", () =>
          Effect.fail(
            refusal(
              "Workspace command could not start. Check the host git, tar and Docker installation, then resume the run.",
              503
            )
          )
        )
      );

      return Runner.of({ run });
    })
  );
}

const operation = (command: Command) => {
  if (command.executable === "git") {
    const subcommand =
      command.args[0] === "--git-dir" ? command.args[2] : command.args[0];

    if (subcommand === "clone" || subcommand === "fetch") {
      return `git ${subcommand}`;
    }

    if (subcommand === "cat-file") {
      return "git pinned commit check";
    }
  }

  return commandName(command.executable);
};

export const checked = (command: Command, failureStatus: 400 | 503 = 400) =>
  Runner.use(({ run }) => run(command)).pipe(
    Effect.flatMap((output) =>
      output.exit === 0
        ? Effect.succeed(output.stdout)
        : Effect.fail(
            refusal(
              `Host ${operation(command)} exited ${output.exit}. Check the allowlisted mirror and host installation, then retry the pinned sha.`,
              failureStatus
            )
          )
    )
  );
