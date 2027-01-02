import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  Effect,
  FileSystem,
  Layer,
  Logger,
  Path,
  Redacted,
  Schema,
} from "effect";
import { vi } from "vitest";

import { PiProcess } from "../src/pi-process.js";
import { request } from "./fixtures.js";

const ChildReceipt = Schema.Struct({
  agentDir: Schema.String,
  args: Schema.Array(Schema.String),
  cwd: Schema.String,
  debug: Schema.String,
  files: Schema.Array(Schema.String),
  home: Schema.String,
  resumed: Schema.Boolean,
  hasUserSettings: Schema.Boolean,
  proxy: Schema.NullOr(Schema.String),
  inheritedOwner: Schema.NullOr(Schema.String),
  input: Schema.String,
  maxTokens: Schema.String,
  noFileMentions: Schema.NullOr(Schema.String),
  noModelFallback: Schema.NullOr(Schema.String),
  ratking: Schema.String,
  settings: Schema.Struct({
    compaction: Schema.Struct({ enabled: Schema.Boolean }),
    retry: Schema.Struct({
      enabled: Schema.Boolean,
      maxRetries: Schema.Int,
      provider: Schema.Struct({ maxRetries: Schema.Int }),
    }),
  }),
});

const fakeConfig = Path.Path.use((path) =>
  Effect.gen(function* config() {
    const fs = yield* FileSystem.FileSystem;

    return {
      home: path.join(yield* fs.makeTempDirectoryScoped(), "private"),
      claude: "/unused/claude",
      cliproxyKey: Redacted.make("private-cliproxy-key"),
      cliproxyUrl: "https://cliproxy.invalid",
      extension: "/only/claude-bridge.ts",
      pi: path.join(import.meta.dirname, "fake-pi.ts"),
    };
  })
);

it.effect(
  "review state survives a bridge restart, but the proxy key and temporary agent files do not",
  () =>
    Effect.gen(function* restart() {
      const fs = yield* FileSystem.FileSystem;
      const config = { ...(yield* fakeConfig), extension: "/restart.ts" };

      const call = PiProcess.use(({ run }) =>
        Effect.gen(function* review() {
          const result = yield* run(request);
          expect(yield* fs.readDirectory(config.home)).toEqual([
            "review-fixture",
          ]);

          return result;
        })
      ).pipe(
        Effect.provide(PiProcess.layer(config)),
        Effect.flatMap(({ text }) =>
          Schema.decodeEffect(Schema.fromJsonString(ChildReceipt))(text)
        )
      );

      const first = yield* call;
      expect(first.resumed).toBe(false);
      expect(yield* fs.exists(first.agentDir)).toBe(false);
      const next = yield* call;
      expect(next.resumed).toBe(true);
      expect(next.agentDir).not.toBe(first.agentDir);
      expect(yield* fs.exists(next.agentDir)).toBe(false);
      expect((yield* fs.stat(config.home)).mode % 0o1000).toBe(0o700);
      expect(yield* fs.readDirectory(config.home)).toEqual(["review-fixture"]);
      expect(yield* fs.readFileString(`${config.home}/review-fixture`)).toBe(
        "saved review"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "the default home is private and the service home cannot be selected through a link",
  () =>
    Effect.gen(function* refuseHome() {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* fakeConfig;
      const parent = yield* fs.makeTempDirectoryScoped();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.stubEnv("HOME", parent);
        }),
        () =>
          Effect.sync(() => {
            vi.unstubAllEnvs();
          })
      );
      const alias = `${parent}/alias`;
      yield* fs.symlink(parent, alias);

      for (const home of [parent, alias]) {
        const error = yield* Layer.build(
          PiProcess.layer({ ...config, home })
        ).pipe(Effect.flip);

        expect(error.message).toContain("MISCHIEF_OPUS_HOME");
      }

      const { text } = yield* PiProcess.use(({ run }) => run(request)).pipe(
        Effect.provide(PiProcess.layer({ ...config, home: "" }))
      );

      const receipt = yield* Schema.decodeEffect(
        Schema.fromJsonString(ChildReceipt)
      )(text);

      expect(receipt.home).toBe(`${parent}/.local/state/mischief/opus-home`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "an unloaded extension parks only the matching request without permanently disabling either ID",
  () =>
    Effect.gen(function* catalogueSeam() {
      const config = yield* fakeConfig;

      for (const extension of ["/empty.ts", "/unloaded.ts"]) {
        const unavailable = yield* PiProcess.use(({ run }) =>
          run({ ...request, model: "claude-opus-5-6" })
        ).pipe(
          Effect.provide(PiProcess.layer({ ...config, extension })),
          Effect.flip
        );

        expect(unavailable).toMatchObject({ status: 503, retryAfter: 120 });
        expect(unavailable.message).toContain("MISCHIEF_OPUS_EXTENSION");
      }

      yield* PiProcess.use(({ run, health }) =>
        Effect.gen(function* otherModel() {
          const other = yield* Effect.flip(run(request));
          expect(other.status).toBe(500);
          expect((yield* health).models["claude-opus-5-6"]).toBeNull();
        })
      ).pipe(
        Effect.provide(
          PiProcess.layer({ ...config, extension: "/unloaded.ts" })
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a think prompt is a JSON envelope, so text that starts with a slash cannot start the prompt",
  () =>
    Effect.gen(function* wrappedThink() {
      const config = yield* fakeConfig;

      const think = {
        ...request,
        input: [{ content: "/insights", role: "user" as const }],
        instructions: "/heapdump",
      };

      const { text } = yield* PiProcess.use(({ run }) => run(think)).pipe(
        Effect.provide(PiProcess.layer(config))
      );

      const receipt = yield* Schema.decodeEffect(
        Schema.fromJsonString(ChildReceipt)
      )(text);

      expect(receipt.input).toBe(
        '{"instructions":"/heapdump","messages":[{"content":"/insights","role":"user"}]}'
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "Claude Code starts with its model switch and file mentions off, and an answer from another or an unnamed model is refused",
  () =>
    Effect.gen(function* servedModel() {
      const config = yield* fakeConfig;

      const answered = (extension: string) =>
        PiProcess.use(({ run }) =>
          run({ ...request, model: "claude-opus-5-6" })
        ).pipe(Effect.provide(PiProcess.layer({ ...config, extension })));

      const { text } = yield* answered("/only/claude-bridge.ts");

      const receipt = yield* Schema.decodeEffect(
        Schema.fromJsonString(ChildReceipt)
      )(text);

      expect(receipt.noModelFallback).toBe("1");
      expect(receipt.noFileMentions).toBe("1");

      const switched = yield* Effect.flip(answered("/switched.ts"));
      expect(switched).toMatchObject({ status: 400 });
      expect(switched.message).toContain(
        "claude-opus-4-8 answered a request for claude-opus-5-6"
      );
      expect(yield* Effect.flip(answered("/unreported.ts"))).toMatchObject({
        status: 503,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a 5.6 startup failure leaves 5.5 callable and both catalogue entries ready",
  () =>
    Effect.gen(function* partial() {
      const config = yield* fakeConfig;
      yield* PiProcess.use(({ run, health }) =>
        Effect.gen(function* followUp() {
          const issue = yield* Effect.flip(
            run({ ...request, model: "claude-opus-5-6" })
          );

          expect(issue).toMatchObject({ status: 503, retryAfter: 120 });
          expect((yield* run(request)).stopReason).toBe("stop");
          expect((yield* health).models).toEqual({
            "claude-opus-5-5": null,
            "claude-opus-5-6": null,
          });
        })
      ).pipe(
        Effect.provide(PiProcess.layer({ ...config, extension: "/partial.ts" }))
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "Pi distinguishes an old catalogue, wrong limits, a failed check and a custom-ID fallback",
  () =>
    Effect.gen(function* catalogueSeam() {
      const config = yield* fakeConfig;

      const unsupported = yield* PiProcess.use(({ run }) =>
        run({ ...request, model: "claude-opus-5-6" })
      ).pipe(
        Effect.provide(PiProcess.layer({ ...config, extension: "/old.ts" })),
        Effect.flip
      );

      expect(unsupported).toMatchObject({ status: 400 });
      expect(String(unsupported)).toContain("claude-opus-5-6");

      const small = yield* PiProcess.use(({ run }) =>
        run({ ...request, model: "claude-opus-5-6" })
      ).pipe(
        Effect.provide(PiProcess.layer({ ...config, extension: "/small.ts" })),
        Effect.flip
      );

      expect(small).toMatchObject({ status: 400 });
      expect(small.message).toContain("1M context");

      const failed = yield* PiProcess.use(({ run }) => run(request)).pipe(
        Effect.provide(PiProcess.layer({ ...config, extension: "/broken.ts" })),
        Effect.flip
      );

      expect(failed).toMatchObject({ status: 503, retryAfter: 120 });
      expect(String(failed)).toContain("exited with code 17");
      expect(String(failed)).not.toContain("private catalogue diagnostic");

      yield* PiProcess.use(({ run, health }) =>
        Effect.gen(function* race() {
          const response = yield* Effect.flip(
            run({ ...request, model: "claude-opus-5-6" })
          );

          expect(response.status).toBe(400);
          expect((yield* health).models["claude-opus-5-6"]?.status).toBe(400);
          expect((yield* run(request)).stopReason).toBe("stop");
        })
      ).pipe(
        Effect.provide(PiProcess.layer({ ...config, extension: "/race.ts" }))
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "real child calls get fresh empty directories, no identity or tools, disabled retries, stdin prompts, and metadata-only logs",
  () =>
    Effect.gen(function* processSeam() {
      const fs = yield* FileSystem.FileSystem;
      const logged: string[] = [];

      const parentHome = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${parentHome}/.claude`);
      const parentProxy = "https://parent.invalid";
      yield* fs.writeFileString(
        `${parentHome}/.claude/settings.json`,
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: parentProxy } })
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.stubEnv("HOME", parentHome);
          vi.stubEnv("ANTHROPIC_BASE_URL", parentProxy);
        }),
        () =>
          Effect.sync(() => {
            vi.unstubAllEnvs();
          })
      );
      const config = { ...(yield* fakeConfig), extension: "/isolated.ts" };

      const receipts = yield* Effect.gen(function* childCalls() {
        const pi = yield* PiProcess;

        return yield* Effect.forEach([16, 128_000], (max_output_tokens) =>
          pi
            .run({
              ...request,
              max_output_tokens,
              model:
                max_output_tokens === 16
                  ? "claude-opus-5-5"
                  : "claude-opus-5-6",
              reasoning: { effort: "max" },
            })
            .pipe(
              Effect.flatMap(({ text }) =>
                Schema.decodeEffect(Schema.fromJsonString(ChildReceipt))(text)
              )
            )
        );
      }).pipe(
        Effect.provide(
          Layer.merge(
            PiProcess.layer(config),
            Logger.layer([
              Logger.make(({ message }) => {
                logged.push(JSON.stringify(message));
              }),
            ])
          )
        )
      );

      expect(new Set(receipts.map(({ cwd }) => cwd)).size).toBe(2);
      expect(new Set(receipts.map(({ agentDir }) => agentDir)).size).toBe(1);

      for (const [index, receipt] of receipts.entries()) {
        expect(receipt.files).toEqual([]);
        expect(receipt.ratking).toBe("off");
        expect(receipt.inheritedOwner).toBeNull();
        expect(receipt.debug).toBe("0");
        expect(receipt.maxTokens).toBe(index === 0 ? "16" : "128000");
        expect(receipt.args[receipt.args.indexOf("--model") + 1]).toBe(
          index === 0
            ? "claude-bridge/claude-opus-5-5"
            : "claude-bridge/claude-opus-5-6"
        );
        expect(receipt.args[receipt.args.indexOf("--thinking") + 1]).toBe(
          "xhigh"
        );
        expect(receipt.args).toContain("--no-tools");
        expect(receipt.args).toContain("--no-extensions");
        expect(receipt.args).toContain("--no-session");
        expect(receipt.args).toContain("/isolated.ts");
        expect(receipt.home).not.toBe(parentHome);
        expect(receipt.home).toBe(config.home);
        expect(receipt.home).not.toBe(receipt.agentDir);
        expect(receipt.hasUserSettings).toBe(false);
        expect(receipt.proxy).toBeNull();
        expect(receipt.args.join(" ")).not.toContain("private review prompt");
        expect(receipt.input).toContain("private review prompt");
        expect(receipt.settings).toEqual({
          compaction: { enabled: false },
          retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
        });
        expect(yield* fs.exists(receipt.cwd)).toBe(false);
        expect(yield* fs.exists(receipt.agentDir)).toBe(false);
      }

      expect(logged).toHaveLength(2);
      expect(logged.join("\n")).not.toContain("private review prompt");
      expect(logged.join("\n")).not.toContain("private-cliproxy-key");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
