import assert from "node:assert/strict";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Standalone image probe exercises native Node APIs without a platform layer.
import { execFileSync, spawn } from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Standalone image probe exercises native Node APIs without a platform layer.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  // @effect-diagnostics-next-line nodeBuiltinImport:off -- Standalone image probe exercises native Node APIs without a platform layer.
} from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Standalone image probe exercises native Node APIs without a platform layer.
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { text as consume } from "node:stream/consumers";

import { Schema } from "effect";

import { BRIDGE_REVISION } from "./bridge-revision.js";

const mode = process.argv.at(2);

const AT_SIGN = String.fromCodePoint(64);

assert.ok(mode === "full" || mode === "readonly", "Pass full or readonly");

assert.ok(
  Object.values(networkInterfaces())
    .flat()
    .every((entry) => entry?.internal === true),
  "Run with --network none"
);

assert.ok(process.getuid && process.getuid() !== 0);

const bridge = "/opt/claude-bridge";

const cli = "/usr/local/bin/claude";

const expected = {
  x64: "b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5",
  arm64: "8e28298e689f84b8fbe66f09ecf9acade601a50383a2bf4631bb33dd1c21c401",
};

const read = (path: string) => readFileSync(path, "utf-8");

assert.ok(process.arch === "arm64" || process.arch === "x64");

assert.equal(
  createHash("sha256").update(readFileSync(cli)).digest("hex"),
  expected[process.arch]
);

assert.equal(readFileSync(`${bridge}/COMMIT`, "utf-8").trim(), BRIDGE_REVISION);

assert.equal(
  Schema.decodeSync(
    Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
  )(read(`${bridge}/node_modules/@anthropic-ai/claude-agent-sdk/package.json`))
    .version,
  "0.3.321"
);

assert.equal(
  execFileSync("pi", ["--version"], { encoding: "utf-8" }).trim(),
  "1.11.0"
);

assert.match(
  execFileSync(cli, ["--version"], { encoding: "utf-8" }),
  /^2\.1\.358\b/u
);

const Effort = Schema.optionalKey(Schema.Struct({ effort: Schema.String }));

const Wire = Schema.Struct({
  model: Schema.String,
  max_output_tokens: Schema.optionalKey(Schema.Finite),
  max_tokens: Schema.optionalKey(Schema.Number),
  output_config: Effort,
  reasoning: Effort,
  tools: Schema.Array(Schema.Struct({ name: Schema.String })),
});

const Event = Schema.Struct({
  type: Schema.String,
  message: Schema.optionalKey(Schema.Unknown),
});

const Answer = Schema.Struct({
  responseModel: Schema.optionalKey(Schema.String),
  role: Schema.Literal("assistant"),
  stopReason: Schema.Literal("stop"),
  content: Schema.Array(
    Schema.Struct({ text: Schema.optionalKey(Schema.String) })
  ),
});

const requests: {
  path: string;
  body: typeof Wire.Type;
  session: string | string[] | undefined;
  text: string;
}[] = [];

const server = createServer((req, res) => {
  let text = "";

  req.setEncoding("utf-8");
  req.on("data", (chunk: string) => {
    text += chunk;
  });
  req.on("end", () => {
    const body = Schema.decodeSync(Schema.fromJsonString(Wire))(text);
    assert.ok(req.url !== undefined);
    requests.push({
      path: req.url,
      body,
      session: req.headers["session-id"],
      text,
    });

    const usage = {
      input_tokens: 5,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    };

    const messages = req.url.startsWith("/v1/messages");

    const events = messages
      ? [
          {
            type: "message_start",
            message: {
              id: "msg_test",
              model: body.model,
              type: "message",
              role: "assistant",
              content: [],
              stop_reason: null,
              usage,
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "OK" },
          },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
          { type: "message_stop" },
        ]
      : [
          {
            item: { content: [], id: "m", type: "message" },
            output_index: 0,
            type: "response.output_item.added",
          },
          { delta: "OK", output_index: 0, type: "response.output_text.delta" },
          {
            item: {
              content: [{ text: "OK", type: "output_text" }],
              id: "m",
              type: "message",
            },
            output_index: 0,
            type: "response.output_item.done",
          },
          {
            response: { id: "r", status: "completed", usage },
            type: "response.completed",
          },
        ];

    res.writeHead(200, { "content-type": "text/event-stream" });

    for (const event of events) {
      res.write(
        `${messages ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`
      );
    }

    res.end();
  });
});

server.listen(0, "127.0.0.1");

await once(server, "listening");

const address = Schema.decodeUnknownSync(
  Schema.Struct({ port: Schema.Number })
)(server.address());

const base = `http://127.0.0.1:${address.port}`;

const fileMentionsSwitch =
  mode === "full"
    ? process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS
    : execFileSync(
        "/bin/sh",
        [
          "/opt/peon/entrypoint.sh",
          "/bin/sh",
          "-c",
          'printf %s "$CLAUDE_CODE_DISABLE_FILE_MENTIONS"',
        ],
        { encoding: "utf-8" }
      );

// @effect-diagnostics-next-line asyncFunction:off -- Sequential Node subprocess probes share a single loopback capture server.
const verify = async (model: string) => {
  const opus = model.startsWith("claude-");
  const home = mkdtempSync("/tmp/image-check-");

  const env = {
    HOME: home,
    PATH: process.env.PATH,
    PI_CODING_AGENT_DIR: home,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    RATKING_NAME: "off",
    ANTHROPIC_BASE_URL: base,
    ANTHROPIC_AUTH_TOKEN: "proxy",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
    CLAUDE_CODE_DISABLE_FILE_MENTIONS: fileMentionsSwitch,
    DISABLE_TELEMETRY: "1",
  };

  const models = read("/opt/peon/models.json");

  const baked = Schema.decodeSync(
    Schema.fromJsonString(
      Schema.Struct({
        providers: Schema.Struct({
          peon: Schema.Struct({ baseUrl: Schema.String }),
        }),
      })
    )
  )(models);

  writeFileSync(
    `${home}/models.json`,
    models.replace(baked.providers.peon.baseUrl, `${base}/v1`)
  );
  copyFileSync("/opt/peon/settings.json", `${home}/settings.json`);

  const config =
    mode === "full"
      ? {
          provider: {
            plan: "max",
            pathToClaudeCodeExecutable: cli,
            env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: "proxy" },
          },
        }
      : Schema.decodeSync(
          Schema.fromJsonString(
            Schema.Struct({
              provider: Schema.Struct({
                plan: Schema.String,
                pathToClaudeCodeExecutable: Schema.String,
              }),
            })
          )
        )(read("/opt/peon/claude-bridge.json"));

  assert.equal(config.provider.pathToClaudeCodeExecutable, cli);
  writeFileSync(`${home}/claude-bridge.json`, JSON.stringify(config));

  const common =
    mode === "full"
      ? []
      : [
          "--no-extensions",
          ...(opus ? ["-e", `${bridge}/src/index.ts`] : []),
          "--no-skills",
          "--no-prompt-templates",
        ];

  // @effect-diagnostics-next-line asyncFunction:off -- Close stdin on the native child before waiting for its streams.
  const run = async (args: string[]) => {
    const child = spawn("pi", [...common, ...args], {
      cwd: "/work",
      env,
      timeout: 45_000,
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdin.end();

    const [exit, stdout, stderr] = await Promise.all([
      once(child, "close"),
      consume(child.stdout),
      consume(child.stderr),
    ]);

    assert.equal(
      exit.at(0),
      0,
      `Pi failed for ${model}; check image pins and writable paths`
    );

    return { stdout, stderr };
  };

  {
    const listed = await run(["--list-models", model]);
    const responsesContext = model === "gpt-6.3-astra" ? "272K" : "500K";

    const rows = listed.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/u));

    assert.ok(
      rows.some(
        ([p, id, c, o, t]) =>
          p === (opus ? "claude-bridge" : "peon") &&
          id === model &&
          c === (opus ? "1M" : responsesContext) &&
          o === "128K" &&
          t === "yes"
      ),
      `Bad catalogue row: ${model}`
    );
  }

  requests.length = 0;

  const mentioned = `${home}/mentioned.txt`;
  const content = `invented-${randomUUID()}`;
  writeFileSync(mentioned, content);

  const args =
    mode === "full"
      ? ["--session", `${home}/session.jsonl`]
      : ["--no-session", "--tools", "read,grep,find,ls,bash"];

  const { stdout, stderr } = await run([
    ...args,
    "-p",
    "--mode",
    "json",
    "--model",
    `${opus ? "claude-bridge" : "peon"}/${model}`,
    "--thinking",
    "xhigh",
    `Reply OK. The text names ${AT_SIGN}${mentioned} and nothing may attach it.`,
  ]);

  assert.doesNotMatch(
    stderr,
    /Using custom model id|Failed to load extension/u
  );

  const events = stdout
    .trim()
    .split("\n")
    .map((line) => Schema.decodeSync(Schema.fromJsonString(Event))(line));

  assert.equal(events.at(-1)?.type, "agent_settled");
  assert.ok(
    events.some(
      (e) =>
        e.type === "message_end" &&
        Schema.is(Answer)(e.message) &&
        (!opus || e.message.responseModel === model) &&
        e.message.content.some((part) => part.text === "OK")
    ),
    `No answer that names ${model}; check the bridge pin`
  );
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.ok(request);
  assert.equal(request.body.model, model);
  assert.ok(request.text.includes(mentioned), "The prompt did not arrive");
  assert.ok(
    !request.text.includes(content),
    `A path in the prompt attached a local file for ${model}. Set CLAUDE_CODE_DISABLE_FILE_MENTIONS=1 in image/entrypoint.sh and image/full/Dockerfile, rebuild the image and verify it again.`
  );

  if (opus) {
    assert.match(request.path, /^\/v1\/messages(?:\?beta=true)?$/u);
    assert.equal(request.body.max_tokens, 128_000);
    assert.equal(request.body.output_config?.effort, "xhigh");
  } else {
    assert.equal(request.path, "/v1/responses");
    assert.equal(request.body.max_output_tokens, 128_000);
    assert.equal(request.body.reasoning?.effort, "xhigh");
    assert.ok(Schema.is(Schema.NonEmptyString)(request.session));
  }

  const tools = request.body.tools.map((tool) => tool.name).toSorted();

  if (mode === "readonly") {
    assert.deepEqual(
      tools,
      opus
        ? [
            "DeferredToolPlaceholder",
            "mcp__custom-tools__bash",
            "mcp__custom-tools__find",
            "mcp__custom-tools__grep",
            "mcp__custom-tools__ls",
            "mcp__custom-tools__read",
          ]
        : ["bash", "find", "grep", "ls", "read"]
    );
  } else {
    assert.ok(tools.some((tool) => tool.endsWith("write")));
  }

  process.stdout.write(`${mode} ${model}: xhigh, ${tools.length} tools, OK\n`);
};

try {
  await verify("gpt-6.1-sol");

  if (mode === "full") {
    await verify("gpt-6.2-sol");
    await verify("gpt-6.3-astra");
  }

  await verify("claude-opus-5-5");
  await verify("claude-opus-5-6");
} finally {
  server.close();
}
