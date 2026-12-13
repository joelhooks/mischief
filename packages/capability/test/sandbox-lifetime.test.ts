import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  Clock,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Queue,
  Schedule,
  Schema,
  Stream,
} from "effect";
import type { Cause } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import { Sandbox } from "../src/sandbox-service.js";
import { RUNNER_SOURCE, layerSubprocess } from "../src/sandbox-subprocess.js";

const parentScript = new URL(
  "../scripts/sandbox-lifetime-parent.mjs",
  import.meta.url
).pathname;

const exitWithOwner = `const owner = Number(process.argv[1]); setInterval(() => { try { process.kill(owner, 0); } catch (error) { if (error.code !== "EPERM") process.exit(0); } }, 100);`;

const descendantSource = `process.on("SIGTERM", () => {}); process.stdout.write("ready"); ${exitWithOwner}`;

const stubbornSource = `
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
const descendant = spawn(process.execPath, ["-e", ${JSON.stringify(descendantSource)}, "--", process.argv[1]], { stdio: ["ignore", "pipe", "ignore"] });
descendant.stdout.once("data", () => {
  process.stdout.write(JSON.stringify({ type: "call", id: 1, name: "ready", input: { descendant: descendant.pid } }) + "\\n");
});
${exitWithOwner}
`;

const ownerSource = `
import { spawn } from "node:child_process";
const leader = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(stubbornSource)}, "--", String(process.pid), process.argv[1]], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
let buffered = "";
leader.stdout.on("data", (chunk) => {
  buffered += chunk;
  const end = buffered.indexOf("\\n");
  if (end === -1) return;
  leader.stdout.removeAllListeners("data");
  const { input } = JSON.parse(buffered.slice(0, end));
  process.stdout.write(leader.pid + " " + input.descendant + "\\n");
});
setInterval(() => {}, 1000);
`;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }

    throw error;
  }
};

const awaitDeath = (pid: number) =>
  Effect.sync(() => isAlive(pid)).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("5 millis"),
      while: (alive) => alive,
    })
  );

const reapIfAlive = (pid: number) => {
  if (isAlive(pid)) {
    process.kill(pid, "SIGKILL");
  }
};

const reapStarted = Effect.fnUntraced(function* reapStarted(
  ...pids: readonly Deferred.Deferred<number>[]
) {
  for (const pid of pids) {
    if (yield* Deferred.isDone(pid)) {
      reapIfAlive(yield* Deferred.await(pid));
    }
  }
});

const decodePids = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.FiniteFromString, Schema.FiniteFromString])
);

const markedSandboxes = Effect.fn("markedSandboxes")(function* markedSandboxes(
  marker: string
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const table = yield* spawner.string(
    ChildProcess.make("ps", ["-axo", "pid,command"])
  );

  return table
    .split("\n")
    .filter(
      (row) =>
        row.includes("--disallow-code-generation-from-strings") &&
        row.endsWith(marker)
    );
});

const Called = Schema.Struct({ descendant: Schema.Int });

const escalation = Effect.fn("sandboxEscalation")(
  function* escalation(close: "interrupt" | "scope") {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const marker = `sandbox-lifetime-${close}-${process.pid}`;
    const sandboxPid = yield* Deferred.make<number>();
    const descendantPid = yield* Deferred.make<number>();

    yield* Effect.addFinalizer(() => reapStarted(sandboxPid, descendantPid));

    const observed = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
      ...spawner,
      spawn: (command) =>
        Predicate.isTagged(command, "StandardCommand")
          ? spawner
              .spawn(
                ChildProcess.make(
                  command.command,
                  [
                    "--input-type=module",
                    "-e",
                    stubbornSource,
                    "--",
                    String(process.pid),
                    marker,
                  ],
                  command.options
                )
              )
              .pipe(
                Effect.tap((handle) => Deferred.succeed(sandboxPid, handle.pid))
              )
          : Effect.die("Expected a standard sandbox command"),
    });

    yield* Effect.scoped(
      Effect.gen(function* closeOwningScope() {
        const fiber = yield* Sandbox.use((sandbox) =>
          sandbox.run("tools.ready({}); for (;;) {}", (_name, input) =>
            Schema.decodeUnknownEffect(Called)(input).pipe(
              Effect.flatMap(({ descendant }) =>
                Deferred.succeed(descendantPid, descendant)
              ),
              Effect.as({ ok: true, value: null } as const),
              Effect.orDie
            )
          )
        ).pipe(Effect.forkScoped);

        yield* Deferred.await(descendantPid);

        if (close === "interrupt") {
          yield* Fiber.interrupt(fiber);
        }
      })
    ).pipe(
      Effect.provide(
        layerSubprocess({ timeout: "60 seconds" }).pipe(Layer.provide(observed))
      )
    );

    yield* awaitDeath(yield* Deferred.await(sandboxPid));
    yield* awaitDeath(yield* Deferred.await(descendantPid));
    expect(yield* markedSandboxes(marker)).toEqual([]);
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
);

const ownerDeath = Effect.fn("stubbornOwnerDeath")(
  function* ownerDeath() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const marker = `sandbox-lifetime-owner-${process.pid}`;

    const owner = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [
        "--input-type=module",
        "-e",
        ownerSource,
        "--",
        marker,
      ])
    );

    const line = yield* owner.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runHead
    );

    const [leader, descendant] = yield* decodePids(
      line.pipe(Option.getOrElse(() => "")).split(" ")
    );

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        reapIfAlive(leader);
        reapIfAlive(descendant);
      })
    );

    yield* owner.kill({ killSignal: "SIGKILL" });
    yield* Effect.all([awaitDeath(leader), awaitDeath(descendant)], {
      concurrency: "unbounded",
    }).pipe(Effect.timeout("5 seconds"));
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
);

interface RunnerExit {
  readonly code: number;
  readonly stderr: string;
  readonly stdout: string;
}

const runnerExit = Effect.fn("sandboxRunnerExit")(
  function* runnerExit(mode: "cpu" | "deadline" | "eof") {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const handle = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [
          "--permission",
          "--disallow-code-generation-from-strings",
          "--input-type=module",
          "-e",
          RUNNER_SOURCE,
          "--",
          `sandbox-lifetime-${mode}-${process.pid}`,
        ],
        { env: {}, extendEnv: false }
      )
    );

    const inbox = yield* Queue.unbounded<Uint8Array, Cause.Done>();

    yield* Stream.fromQueue(inbox).pipe(
      Stream.run(handle.stdin),
      Effect.ignore,
      Effect.forkScoped
    );

    yield* Queue.offer(
      inbox,
      new TextEncoder().encode(
        `${JSON.stringify({
          code: mode === "cpu" ? "for (;;) {}" : "await new Promise(() => {})",
          names: [],
          timeoutMillis: mode === "eof" ? 60_000 : 50,
          type: "run",
        })}\n`
      )
    );

    if (mode === "eof") {
      yield* Queue.end(inbox);
    }

    const [code, stderr, stdout] = yield* Effect.all(
      [
        handle.exitCode,
        Stream.mkString(Stream.decodeText(handle.stderr)),
        Stream.mkString(Stream.decodeText(handle.stdout)),
      ],
      { concurrency: "unbounded" }
    );

    return { code, stderr, stdout } satisfies RunnerExit;
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
);

const killedParent = Effect.fn("sandboxKilledParent")(
  function* killedParent() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const marker = `sandbox-lifetime-kill-parent-${process.pid}`;

    const parent = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [parentScript, marker])
    );

    const lines = yield* parent.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.takeUntil((line) => line === "READY"),
      Stream.runCollect
    );

    const sandboxPid = Number(
      lines.find((line) => line.startsWith("PID "))?.slice("PID ".length)
    );

    expect(Number.isInteger(sandboxPid)).toBe(true);
    expect(lines.at(-1)).toBe("READY");

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (isAlive(sandboxPid)) {
          process.kill(sandboxPid, "SIGKILL");
        }
      })
    );

    yield* parent.kill({ killSignal: "SIGKILL" });
    yield* awaitDeath(sandboxPid);
    expect(yield* markedSandboxes(marker)).toEqual([]);
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
);

const scopedRun = Effect.fn("scopedSandboxRun")(function* scopedRun(
  interrupt: boolean
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const started =
    yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();

  const observed = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
    ...spawner,
    spawn: (command) =>
      spawner
        .spawn(command)
        .pipe(Effect.tap((handle) => Deferred.succeed(started, handle))),
  });

  const handle = yield* Effect.scoped(
    Effect.gen(function* handle() {
      const sandbox = yield* Sandbox;

      const fiber = yield* sandbox
        .run("for (;;) {}", () => Effect.succeed({ ok: true, value: null }))
        .pipe(Effect.forkScoped);

      const child = yield* Deferred.await(started);

      if (interrupt) {
        yield* Fiber.interrupt(fiber);
      }

      return child;
    }).pipe(
      Effect.provide(
        layerSubprocess({ timeout: "60 seconds" }).pipe(Layer.provide(observed))
      )
    )
  );

  expect(yield* handle.isRunning).toBe(false);
}, Effect.provide(NodeServices.layer));

describe("sandbox lifetime", () => {
  it.live("kills its child when the run is interrupted", () => scopedRun(true));
  it.live("kills its child when the owning scope closes", () =>
    scopedRun(false)
  );
  it.live("escalates scope close and kills resistant descendants", () =>
    escalation("scope")
  );
  it.live("escalates interruption and kills resistant descendants", () =>
    escalation("interrupt")
  );
  it.live(
    "its resistant fixtures exit when the test process dies",
    () => ownerDeath(),
    15_000
  );
  it.live(
    "bounds a busy loop after a capability reply",
    () =>
      Effect.gen(function* boundsBusyLoop() {
        const sandbox = yield* Sandbox;
        const replies: number[] = [];

        const error = yield* sandbox.run(
          "await tools.ready({}); for (;;) {}",
          () =>
            Clock.currentTimeMillis.pipe(
              Effect.tap((now) =>
                Effect.sync(() => {
                  replies.push(now);
                })
              ),
              Effect.as({ ok: true, value: null })
            )
        );

        const finishedAt = yield* Clock.currentTimeMillis;

        expect(replies).toHaveLength(1);
        expect(error.diagnostic?.kind).toBe("TimeoutExceeded");
        const afterReply = finishedAt - (replies[0] ?? finishedAt);

        expect(afterReply).toBeGreaterThanOrEqual(500);
        expect(afterReply).toBeLessThan(2500);
      }).pipe(
        Effect.provide(
          layerSubprocess({ timeout: "3 seconds" }).pipe(
            Layer.provide(NodeServices.layer)
          )
        )
      ),
    60_000
  );
  it.effect("bounds a stalled continuation after a capability reply", () =>
    Effect.gen(function* boundsContinuation() {
      const sandbox = yield* Sandbox;
      const continued = yield* Deferred.make<true>();

      const run = yield* sandbox
        .run(
          "await tools.first({}); await tools.continued({}); await new Promise(() => {})",
          (name) =>
            (name === "continued"
              ? Deferred.succeed(continued, true)
              : Effect.void
            ).pipe(Effect.as({ ok: true, value: null } as const))
        )
        .pipe(Effect.forkScoped);

      yield* Deferred.await(continued);
      expect(run.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("60 seconds");
      const error = yield* Fiber.join(run);
      expect(error.diagnostic?.kind).toBe("TimeoutExceeded");
    }).pipe(
      Effect.provide(
        layerSubprocess({ timeout: "60 seconds" }).pipe(
          Layer.provide(NodeServices.layer)
        )
      )
    )
  );
  it.live("exits on stdin EOF", () =>
    runnerExit("eof").pipe(
      Effect.tap((exit) =>
        Effect.sync(() => {
          expect(exit).toEqual({ code: 1, stderr: "", stdout: "" });
        })
      )
    )
  );
  it.live("bounds a synchronous infinite loop inside the child", () =>
    runnerExit("cpu").pipe(
      Effect.tap((exit) =>
        Effect.sync(() => {
          expect(exit.code).toBe(0);
          expect(exit.stderr).toBe("");
          expect(exit.stdout).toContain('"reason":"timeout"');
        })
      )
    )
  );
  it.live("enforces a child-side wall clock without a caller", () =>
    runnerExit("deadline").pipe(
      Effect.tap((exit) =>
        Effect.sync(() => {
          expect(exit).toEqual({ code: 1, stderr: "", stdout: "" });
        })
      )
    )
  );
  it.live("survives SIGKILL of its parent without an orphan", () =>
    killedParent()
  );
});
