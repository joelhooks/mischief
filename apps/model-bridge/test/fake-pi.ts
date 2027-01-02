#!/usr/bin/env node
// @effect-diagnostics-next-line nodeBuiltinImport:off -- This process fixture records the actual child stdin and empty working directory.
import { writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- This process fixture reads the child-specific settings path.
import path from "node:path";

const userSettings = path.join(
  process.env.HOME ?? "",
  ".claude",
  "settings.json"
);

if (process.argv.includes("--list-models")) {
  if (process.argv.includes("/isolated.ts") && existsSync(userSettings)) {
    process.exit(17);
  }

  if (process.argv.includes("/slow.ts")) {
    const { setTimeout: delay } = await import("node:timers/promises");
    await delay(4500);
  }

  if (process.argv.includes("/empty.ts")) {
    process.stdout.write('No models matching "claude-opus-5-"\n');
    process.exit(0);
  }

  if (process.argv.includes("/broken.ts")) {
    process.stderr.write("private catalogue diagnostic");
    process.exit(17);
  }

  process.stdout.write("claude-bridge  claude-opus-5-5  1M  128K  yes  yes\n");

  if (process.argv.includes("/small.ts")) {
    process.stdout.write(
      "claude-bridge  claude-opus-5-6  200K  128K  yes  yes\n"
    );
  } else if (!process.argv.includes("/old.ts")) {
    process.stdout.write(
      "claude-bridge  claude-opus-5-6  1M  128K  yes  yes\n"
    );
  }

  process.exit(0);
}

if (
  process.argv.includes("/unloaded.ts") ||
  (process.argv.includes("/partial.ts") &&
    process.argv.includes("claude-bridge/claude-opus-5-6"))
) {
  process.stderr.write(
    'Error: Model "claude-bridge/claude-opus-5-6" not found. Use --list-models to see available models.\nWarning: No models available.\n'
  );
  process.exit(1);
}

const input = readFileSync(0, "utf-8");

const { Schema } = await import("effect");

const agentDir = Schema.decodeUnknownSync(Schema.String)(
  process.env.PI_CODING_AGENT_DIR
);

const home = Schema.decodeUnknownSync(Schema.String)(process.env.HOME);

const marker = path.join(home, "review-fixture");

const resumed = process.argv.includes("/restart.ts") && existsSync(marker);

if (process.argv.includes("/restart.ts") && !resumed) {
  writeFileSync(marker, "saved review", { flag: "wx" });
}

const text = JSON.stringify({
  resumed,
  agentDir,
  args: process.argv.slice(2),
  cwd: process.cwd(),
  debug: process.env.CLAUDE_BRIDGE_DEBUG,
  files: readdirSync(process.cwd()),
  home: process.env.HOME,
  hasUserSettings: existsSync(userSettings),
  proxy: process.env.ANTHROPIC_BASE_URL ?? null,
  inheritedOwner: process.env.MUSTER_OWNER_NAME ?? null,
  input,
  maxTokens: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
  noFileMentions: process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS ?? null,
  noModelFallback: process.env.CLAUDE_CODE_NO_MODEL_FALLBACK ?? null,
  ratking: process.env.RATKING_NAME,
  settings: Schema.decodeSync(Schema.fromJsonString(Schema.Json))(
    readFileSync(path.join(agentDir, "settings.json"), "utf-8")
  ),
});

if (process.argv.includes("/race.ts")) {
  process.stderr.write(
    'Warning: Model "claude-opus-5-6" not found for provider "claude-bridge". Using custom model id.\n'
  );
}

process.stderr.write(`diagnostic must not be logged: ${input}`);

const requested = process.argv[process.argv.indexOf("--model") + 1]?.replace(
  "claude-bridge/",
  ""
);

const responseModel = process.argv.includes("/switched.ts")
  ? "claude-opus-4-8"
  : requested;

const unreported = process.argv.includes("/unreported.ts");

process.stdout.write(
  `${JSON.stringify({
    message: {
      content: [{ text, type: "text" }],
      responseModel: unreported ? undefined : responseModel,
      role: "assistant",
      stopReason: "stop",
      usage: { cacheRead: 3, cacheWrite: 4, input: 1, output: 2 },
    },
    type: "message_end",
  })}\n`
);
