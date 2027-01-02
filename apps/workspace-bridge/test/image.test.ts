import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Schema } from "effect";

import { Runner } from "../src/runner.js";
import { dockerArguments } from "../src/sandbox.js";
import { BRIDGE_REVISION } from "./bridge-revision.js";
import { image, name, sha } from "./fixtures.js";

const namelessRevision = "54432754ca2054159f5f464892c596415dedbe6a";

const bridgeCheck = Effect.fnUntraced(function* bridgeCheck(
  file: string,
  start: string
) {
  const fs = yield* FileSystem.FileSystem;

  const line = (yield* fs.readFileString(file))
    .split("\n")
    .find((instruction) => instruction.startsWith(`RUN ${start}`));

  return line?.slice(4) ?? `echo 'No bridge check in ${file}'; exit 1`;
});

const shell = (bin: string, command: string, cwd = "/") =>
  Runner.use(({ run }) =>
    run({
      executable: "/usr/bin/env",
      args: [
        `PATH=${bin}:/usr/bin:/bin`,
        "/bin/sh",
        "-c",
        `exec 2>&1; cd '${cwd}'; ${command}`,
      ],
    })
  );

const scratch = FileSystem.FileSystem.use((fs) =>
  fs.makeTempDirectoryScoped({
    directory: process.cwd(),
    prefix: ".native-claude-test-",
  })
);

it.effect.each(["Dockerfile", "image/full/Dockerfile"])(
  "%s accepts only the pinned bridge, links the native Claude binary for each supported architecture and names a missing binary",
  (file) =>
    Effect.gen(function* nativeClaude() {
      const fs = yield* FileSystem.FileSystem;

      const check = yield* bridgeCheck(
        file,
        "set -eu; test -s /opt/claude-bridge/COMMIT"
      );

      for (const [machine, arch] of [
        ["x86_64", "x64"],
        ["aarch64", "arm64"],
        ["arm64", "arm64"],
      ]) {
        const root = yield* scratch;
        const bridge = `${root}/bridge`;
        const bin = `${root}/bin`;
        const cli = `${bridge}/native/linux-${arch}/claude`;
        yield* fs.makeDirectory(cli.slice(0, cli.lastIndexOf("/")), {
          recursive: true,
        });
        yield* fs.makeDirectory(bin);
        yield* fs.writeFileString(
          `${bin}/uname`,
          `#!/bin/sh\nprintf '%s\\n' '${machine}'\n`,
          { mode: 0o700 }
        );
        yield* fs.writeFileString(
          cli,
          "#!/bin/sh\ntest \"$1\" = --version && printf 'native-cli-proof\\n'\n",
          { mode: 0o700 }
        );

        const execute = shell(
          bin,
          check
            .replaceAll("/opt/claude-bridge", bridge)
            .replaceAll("/usr/local/bin", bin)
        );

        yield* fs.writeFileString(`${bridge}/COMMIT`, `${namelessRevision}\n`);
        expect(yield* execute).toMatchObject({ exit: 1, stdout: "" });
        expect(yield* fs.exists(`${bin}/claude`)).toBe(false);

        yield* fs.writeFileString(`${bridge}/COMMIT`, `${BRIDGE_REVISION}\n`);
        expect(yield* execute).toMatchObject({
          exit: 0,
          stdout: "native-cli-proof\n",
          stderr: "",
        });
        expect(yield* fs.realPath(`${bin}/claude`)).toBe(cli);
        yield* fs.remove(cli);
        const missing = yield* execute;
        expect(missing.exit).not.toBe(0);
        expect(missing.stdout).toContain(
          `Missing executable Claude Code binary: ${cli}`
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Runner.layer.pipe(Layer.provideMerge(NodeServices.layer)))
    )
);

it.effect(
  "the bridge stage installs only the pinned revision, and the rollout steps build that revision",
  () =>
    Effect.gen(function* bridgeStage() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* scratch;

      const check = yield* bridgeCheck(
        "image/bridge.Dockerfile",
        'set -eu; test "$(cat COMMIT)"'
      );

      yield* fs.writeFileString(
        `${root}/npm`,
        "#!/bin/sh\nprintf 'installed\\n'\n",
        { mode: 0o700 }
      );
      yield* fs.writeFileString(
        `${root}/node`,
        "#!/bin/sh\nprintf '0.3.321\\n'\n",
        { mode: 0o700 }
      );

      for (const [commit, expected] of [
        [namelessRevision, { exit: 1, stdout: "" }],
        [BRIDGE_REVISION, { exit: 0, stdout: "installed\n" }],
      ] as const) {
        yield* fs.writeFileString(`${root}/COMMIT`, `${commit}\n`);
        expect(yield* shell(root, check, root)).toMatchObject(expected);
      }

      const rollout = yield* fs.readFileString("image/rollout.md");
      expect(rollout).toContain(`\nrev=${BRIDGE_REVISION}\n`);
      expect(rollout).toContain(
        ` mischief-claude-bridge:${BRIDGE_REVISION.slice(0, 7)}-358 `
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Runner.layer.pipe(Layer.provideMerge(NodeServices.layer)))
    )
);

const Probe = Schema.Struct({
  agent: Schema.String,
  bakedModelsMode: Schema.Int,
  bakedSettingsMode: Schema.Int,
  bridgeMode: Schema.Int,
  bridgeText: Schema.String,
  canary: Schema.Null,
  home: Schema.String,
  modelsMode: Schema.Int,
  modelsText: Schema.String,
  providerEnv: Schema.Record(Schema.String, Schema.String),
  settingsMode: Schema.Int,
  settingsText: Schema.String,
});

const probe = [
  'const fs = require("node:fs");',
  "const agent = process.env.PI_CODING_AGENT_DIR;",
  'const models = agent + "/models.json";',
  'const settings = agent + "/settings.json";',
  'const modelsText = fs.readFileSync(models, "utf8");',
  'const settingsText = fs.readFileSync(settings, "utf8");',
  "fs.writeFileSync(models, modelsText);",
  "fs.writeFileSync(settings, settingsText);",
  'const bridge = agent + "/claude-bridge.json";',
  'const bridgeText = fs.readFileSync(bridge, "utf8");',
  "fs.writeFileSync(bridge, bridgeText);",
  'const providerEnv = Object.fromEntries(["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_AUTOUPDATER", "DISABLE_TELEMETRY", "CLAUDE_CODE_MAX_RETRIES", "CLAUDE_CODE_NO_MODEL_FALLBACK", "CLAUDE_CODE_DISABLE_FILE_MENTIONS"].map(key => [key, process.env[key]]));',
  'console.log(JSON.stringify({ agent, home: process.env.HOME, canary: process.env.ANTHROPIC_API_KEY ?? null, modelsMode: fs.statSync(models).mode & 0o777, settingsMode: fs.statSync(settings).mode & 0o777, modelsText, settingsText, bridgeText, bridgeMode: fs.statSync(bridge).mode & 0o777, providerEnv, bakedModelsMode: fs.statSync(process.argv[1] + "/models.json").mode & 0o777, bakedSettingsMode: fs.statSync(process.argv[1] + "/settings.json").mode & 0o777 }));',
].join("\n");

it.effect(
  "the image bakes its config without config mounts; its relocated entrypoint gives private writable copies and HOME on tmpfs without inheriting a key",
  () =>
    Effect.gen(function* imageContract() {
      const fs = yield* FileSystem.FileSystem;
      const recipe = yield* fs.readFileString("Dockerfile");

      const full = yield* fs.readFileString("image/full/Dockerfile");
      expect(full).toMatch(/^ENV .*\bCLAUDE_CODE_NO_MODEL_FALLBACK=1$/mu);
      expect(full).toMatch(/^ENV .*\bCLAUDE_CODE_DISABLE_FILE_MENTIONS=1\b/mu);

      const copies = recipe
        .split("\n")
        .map((line) => line.trim().split(/\s+/u))
        .filter(([instruction]) => instruction === "COPY");

      for (const asset of [
        "models.json",
        "settings.json",
        "entrypoint.sh",
        "claude-bridge.json",
      ]) {
        expect(
          copies.some(
            (copy) =>
              copy.at(-1) === "/opt/peon/" && copy.includes(`image/${asset}`)
          )
        ).toBe(true);
      }

      expect(recipe).toContain(
        "chmod 0444 /opt/peon/models.json /opt/peon/settings.json"
      );

      const root = yield* fs.makeTempDirectoryScoped({
        directory: process.cwd(),
        prefix: ".workspace-image-test-",
      });

      const baked = `${root}/opt/peon`;
      const home = `${root}/tmp/peon`;
      yield* fs.makeDirectory(baked, { recursive: true });
      yield* fs.makeDirectory(`${root}/tmp`);
      const modelsText = yield* fs.readFileString("image/models.json");
      const settingsText = yield* fs.readFileString("image/settings.json");
      const bridgeText = yield* fs.readFileString("image/claude-bridge.json");
      yield* fs.writeFileString(`${baked}/claude-bridge.json`, bridgeText);
      yield* fs.chmod(`${baked}/claude-bridge.json`, 0o444);
      yield* fs.writeFileString(`${baked}/models.json`, modelsText);
      yield* fs.writeFileString(`${baked}/settings.json`, settingsText);
      yield* fs.chmod(`${baked}/models.json`, 0o444);
      yield* fs.chmod(`${baked}/settings.json`, 0o444);

      const entrypoint = (yield* fs.readFileString("image/entrypoint.sh"))
        .replaceAll("172.30.211.1", "192.0.2.1")
        .replaceAll("/opt/peon", baked)
        .replaceAll("/tmp/peon", home);

      const script = `${root}/entrypoint.sh`;
      yield* fs.writeFileString(script, entrypoint);

      const result = yield* Runner.use(({ run }) =>
        run({
          args: [
            "HOME=/nonexistent",
            "ANTHROPIC_API_KEY=not-a-real-key",
            "/bin/sh",
            script,
            process.execPath,
            "-e",
            probe,
            baked,
          ],
          executable: "/usr/bin/env",
        })
      );

      expect(result.exit).toBe(0);

      const actual = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Probe)
      )(result.stdout);

      expect(actual).toEqual({
        agent: home,
        bakedModelsMode: 0o444,
        bakedSettingsMode: 0o444,
        bridgeMode: 0o600,
        bridgeText,
        canary: null,
        home,
        modelsMode: 0o600,
        modelsText,
        providerEnv: {
          ANTHROPIC_AUTH_TOKEN: "proxy",
          ANTHROPIC_BASE_URL: "http://192.0.2.1:28012",
          CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          CLAUDE_CODE_MAX_RETRIES: "1",
          CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
          DISABLE_AUTOUPDATER: "1",
          DISABLE_TELEMETRY: "1",
        },
        settingsMode: 0o600,
        settingsText,
      });

      const args = dockerArguments(image, `/exports/${sha}`, name, "medium");

      const mountFlags = args.filter((value) =>
        /^(?:-v|--volume|--mount|--tmpfs)(?:=|$)/u.test(value)
      );

      expect(mountFlags).toEqual(["--tmpfs", "-v"]);
      expect(args[args.indexOf("--tmpfs") + 1]).toBe("/tmp:size=256m");
      expect(args[args.indexOf("-v") + 1]).toBe(`/exports/${sha}:/work:ro`);
      expect(args).not.toContain("-e");
      expect(args).not.toContain("--env");
      expect(args).not.toContain("--env-file");
    }).pipe(
      Effect.scoped,
      Effect.provide(Runner.layer.pipe(Layer.provideMerge(NodeServices.layer)))
    )
);
