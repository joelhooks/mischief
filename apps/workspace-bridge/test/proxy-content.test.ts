import { expect, it } from "@effect/vitest";
import { Effect, Ref, Schema } from "effect";
import * as Arbitrary from "effect/Arbitrary";

import piCaptures from "./browser-tools-pi-captures.json" with { type: "json" };
import { capturedBody } from "./messages-fixture.js";
import { messages, responses, sealedProxy } from "./sealed-proxy-fixture.js";

type Json = Schema.Json;

const address = "https://outside.invalid/item?detail=fixture";

const pixel = "data:image/png;base64,eA==";

const responsesBody = {
  input: [
    {
      content: [{ text: "Review the checkout.", type: "input_text" }],
      role: "user",
    },
  ],
  model: "gpt-6.1-sol",
  store: false,
  stream: true,
  tools: [{ name: "read", parameters: { type: "object" }, type: "function" }],
};

const input = (...items: Json[]) => ({ ...responsesBody, input: items });

const userInput = (block: Json) => input({ content: [block], role: "user" });

const turns = (...items: Json[]) => ({ ...capturedBody, messages: items });

const userTurn = (block: Json) => turns({ content: [block], role: "user" });

const toolResult = (...content: Json[]) => ({
  content,
  tool_use_id: "tool-1",
  type: "tool_result",
});

const readCall = (args: Json) => ({
  id: "tool-1",
  input: args,
  name: "mcp__custom-tools__read",
  type: "tool_use",
});

const imageAt = (url: string) => ({
  source: { type: "url", url },
  type: "image",
});

const inlineImage = {
  source: { data: "eA==", media_type: "image/png", type: "base64" },
  type: "image",
};

const providerTool = { name: "web_fetch", type: "web_fetch_20260309" };

const readTool = {
  description: "Read a file",
  input_schema: { type: "object" },
  name: "mcp__custom-tools__read",
};

const toolAddition = (definition: Json) => ({
  tool: { definition, type: "tool_definition" },
  type: "tool_addition",
});

const systemTurn = (...content: Json[]) => turns({ content, role: "system" });

const refused: readonly {
  readonly body: Json;
  readonly field: string;
  readonly name: string;
  readonly route: string;
}[] = [
  {
    body: userInput({ image_url: address, type: "input_image" }),
    field: "input[0].content[0].image_url",
    name: "an input_image address",
    route: responses,
  },
  {
    body: userInput({ image_url: { url: pixel }, type: "input_image" }),
    field: "input[0].content[0].image_url",
    name: "an input_image that is not a data URL string",
    route: responses,
  },
  {
    body: userInput({ file_id: "file-1", type: "input_image" }),
    field: "input[0].content[0].file_id",
    name: "an input_image file ID",
    route: responses,
  },
  {
    body: userInput({ file_url: address, type: "input_file" }),
    field: "input[0].content[0].file_url",
    name: "an input_file address",
    route: responses,
  },
  {
    body: userInput({ file_id: "file-1", type: "input_file" }),
    field: "input[0].content[0].file_id",
    name: "an input_file file ID",
    route: responses,
  },
  {
    body: input({
      call_id: "call-1",
      output: [{ image_url: address, type: "input_image" }],
      type: "function_call_output",
    }),
    field: "input[0].output[0].image_url",
    name: "an image address in function_call_output",
    route: responses,
  },
  {
    body: userInput({ later: address, type: "later_block" }),
    field: "input[0].content[0].type",
    name: "a content type Pi does not send",
    route: responses,
  },
  {
    body: userTurn(imageAt(address)),
    field: "messages[0].content[0].source.type",
    name: "an image address",
    route: messages,
  },
  {
    body: userTurn({
      source: { type: "url", url: address },
      type: "document",
    }),
    field: "messages[0].content[0].source.type",
    name: "a document address",
    route: messages,
  },
  {
    body: userTurn({
      source: { content: [imageAt(address)], type: "content" },
      type: "document",
    }),
    field: "messages[0].content[0].source.type",
    name: "an image address in document content",
    route: messages,
  },
  {
    body: userTurn({ source: address, type: "image" }),
    field: "messages[0].content[0].source",
    name: "an image whose source is the address itself",
    route: messages,
  },
  {
    body: userTurn({
      later: { source: address, type: "image" },
      type: "later_block",
    }),
    field: "messages[0].content[0].*",
    name: "an image without inline data inside an unknown block",
    route: messages,
  },
  {
    body: userTurn(toolResult(imageAt(address))),
    field: "messages[0].content[0].content[0].source.type",
    name: "an image address in tool_result",
    route: messages,
  },
  {
    body: userTurn({
      source: { file_id: "file-1", type: "file" },
      type: "document",
    }),
    field: "messages[0].content[0].source.type",
    name: "a file source",
    route: messages,
  },
  {
    body: { ...capturedBody, system: [imageAt(address)] },
    field: "system[0].source.type",
    name: "an image address in system",
    route: messages,
  },
  {
    body: userTurn(readCall({ url: address })),
    field: "messages[0].content[0].input.url",
    name: "a tool_use in a user turn",
    route: messages,
  },
  {
    body: { ...capturedBody, system: [readCall({ url: address })] },
    field: "system[0].input.url",
    name: "a tool_use in system",
    route: messages,
  },
  {
    body: turns({
      content: [toolResult(readCall({ url: address }))],
      role: "assistant",
    }),
    field: "messages[0].content[0].content[0].input.url",
    name: "a tool_use inside a tool_result",
    route: messages,
  },
  {
    body: turns({
      content: [{ ...readCall({}), source: { type: "url", url: address } }],
      role: "assistant",
    }),
    field: "messages[0].content[0].source.type",
    name: "a tool_use that also carries a source",
    route: messages,
  },
  {
    body: turns({
      content: [{ input: { url: address }, type: "text" }],
      role: "assistant",
    }),
    field: "messages[0].content[0].input.url",
    name: "input on a block that is not a tool_use",
    route: messages,
  },
  {
    body: systemTurn(toolAddition(providerTool)),
    field: "messages[0].content[0].type",
    name: "a provider tool added in a system turn",
    route: messages,
  },
  {
    body: systemTurn(toolAddition({ ...readTool, type: "web_fetch_20260309" })),
    field: "messages[0].content[0].type",
    name: "an added tool with an approved name and a type",
    route: messages,
  },
  {
    body: systemTurn(toolAddition(readTool)),
    field: "messages[0].content[0].type",
    name: "an approved tool added in a system turn",
    route: messages,
  },
  {
    body: systemTurn({
      tool: { name: readTool.name, type: "tool_reference" },
      type: "tool_removal",
    }),
    field: "messages[0].content[0].type",
    name: "a tool removal",
    route: messages,
  },
  {
    body: userTurn(toolAddition(readTool)),
    field: "messages[0].content[0].type",
    name: "a tool added in a user turn",
    route: messages,
  },
  {
    body: userTurn(toolResult(toolAddition(readTool))),
    field: "messages[0].content[0].content[0].type",
    name: "a tool added in a tool result",
    route: messages,
  },
  {
    body: { ...capturedBody, system: [toolAddition(readTool)] },
    field: "system[0].type",
    name: "a tool added in system",
    route: messages,
  },
  ...[
    "container_upload",
    "later_block",
    "mcp_tool_use",
    "server_tool_use",
    "tool_reference",
    "web_search_tool_result",
  ].flatMap((type) => [
    {
      body: userTurn({ type }),
      field: "messages[0].content[0].type",
      name: `${type} in a user turn`,
      route: messages,
    },
    {
      body: systemTurn({ type }),
      field: "messages[0].content[0].type",
      name: `${type} in a system turn`,
      route: messages,
    },
    {
      body: turns({ content: [toolResult({ type })], role: "assistant" }),
      field: "messages[0].content[0].content[0].type",
      name: `${type} in a tool result`,
      route: messages,
    },
    {
      body: { ...capturedBody, system: [{ type }] },
      field: "system[0].type",
      name: `${type} in system`,
      route: messages,
    },
  ]),
  {
    body: turns({ content: { type: "text" }, role: "user" }),
    field: "messages[0].content",
    name: "content that is neither text nor a list",
    route: messages,
  },
  {
    body: input({
      content: [{ text: "x", type: "input_text" }],
      role: "developer",
      tools: [{ type: "web_search" }],
      type: "message",
    }),
    field: "input[0].tools",
    name: "a Responses message that carries tools",
    route: responses,
  },
  {
    body: input({
      call_id: "call-1",
      output: [{ detail: { tools: [] }, type: "input_text" }],
      type: "function_call_output",
    }),
    field: "input[0].output[0].*.tools",
    name: "tools deep in a Responses output",
    route: responses,
  },
  {
    body: userInput({ type: "web_search_call" }),
    field: "input[0].content[0].type",
    name: "a hosted call in a Responses message",
    route: responses,
  },
  {
    body: userTurn({ [address]: { url: address }, type: "text" }),
    field: "messages[0].content[0].*",
    name: "an address used as a field name",
    route: messages,
  },
];

const RefusalJson = Schema.fromJsonString(
  Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })
);

it.effect(
  "a sealed checkout's references are refused by field before a slot, spend or the provider",
  () =>
    Effect.gen(function* references() {
      const { booked, post, sent } = yield* sealedProxy();
      expect(refused.length).toBeGreaterThan(8);

      for (const { body, field, name, route } of refused) {
        const reply = yield* post(route, JSON.stringify(body));
        expect(reply.status, name).toBe(403);
        const { error } = yield* Schema.decodeEffect(RefusalJson)(reply.text);
        expect(error.message, name).toContain(`Refused ${field}`);
        expect(error.message, name).toContain("inline");
        expect(reply.text, name).not.toContain("outside");
        expect(reply.text, name).not.toContain("browser");
      }

      expect(yield* Ref.get(sent)).toEqual([]);
      expect(yield* Ref.get(booked)).toBe(0);

      const next = yield* post(messages, JSON.stringify(capturedBody));
      expect(next.status, next.text).toBe(200);
    }).pipe(Effect.scoped)
);

const setting = (name: string, value: Json) => ({
  body: { ...capturedBody, [name]: value },
  name: `${name} ${JSON.stringify(value)}`,
  route: messages,
});

const turn = (value: Json) => ({
  body: turns(value),
  name: `the turn ${JSON.stringify(value)}`,
  route: messages,
});

const clearThinking = { keep: "all", type: "clear_thinking_20251015" };

const closed: readonly {
  readonly body: Json;
  readonly name: string;
  readonly route: string;
}[] = [
  setting("context_management", {
    edits: [{ keep: "all", type: "clear_tool_uses_20250919" }],
  }),
  setting("context_management", { edits: [{ type: "compact_20260112" }] }),
  setting("context_management", {
    edits: [{ ...clearThinking, trigger: 1 }],
  }),
  setting("context_management", {
    edits: [{ ...clearThinking, keep: { type: "thinking_turns", value: 1 } }],
  }),
  setting("context_management", { edits: [], later: true }),
  setting("context_management", "clear"),
  setting("thinking", { budget_tokens: 1024, type: "adaptive" }),
  setting("thinking", { type: "later" }),
  turn({ content: [], role: "system", tools: [providerTool] }),
  turn({ container: "container-1", content: "x", role: "user" }),
  turn({ content: "x", mcp_servers: [], role: "assistant" }),
  turn({ content: "x", output_config: { effort: "low" }, role: "user" }),
  turn({
    content: [],
    output_config: { effort: "low", task_budget: 1 },
    role: "system",
  }),
  turn({ content: "x", role: "developer" }),
  turn({ content: [toolAddition(providerTool)], type: "tool_addition" }),
  turn("x"),
  setting("messages", {}),
  ...[
    {
      role: "developer",
      tools: [{ type: "web_search" }],
      type: "additional_tools",
    },
    { id: "ws-1", status: "completed", type: "web_search_call" },
    { id: "mcp-1", type: "mcp_call" },
    { id: "rs-1", type: "item_reference" },
    { tools: [], type: "tool_search_output" },
  ].map((item) => ({
    body: input(item),
    name: `the Responses item ${item.type}`,
    route: responses,
  })),
];

it.effect(
  "tools, servers and settings the pinned clients do not send are refused before a slot, spend or the provider",
  () =>
    Effect.gen(function* settings() {
      const { booked, post, sent } = yield* sealedProxy();
      expect(closed.length).toBeGreaterThan(8);

      for (const { body, name, route } of closed) {
        const reply = yield* post(route, JSON.stringify(body));
        expect(reply.status, name).toBe(403);
        expect(reply.text, name).not.toContain("web_fetch");
      }

      expect(yield* Ref.get(sent)).toEqual([]);
      expect(yield* Ref.get(booked)).toBe(0);

      const next = yield* post(messages, JSON.stringify(capturedBody));
      expect(next.status, next.text).toBe(200);
    }).pipe(Effect.scoped)
);

const accepted: readonly {
  readonly body: Json;
  readonly name: string;
  readonly route: string;
}[] = [
  { body: responsesBody, name: "plain Responses text", route: responses },
  {
    body: userInput({ text: `See ${address}`, type: "input_text" }),
    name: "Responses text that mentions an address",
    route: responses,
  },
  {
    body: userInput({ detail: "auto", image_url: pixel, type: "input_image" }),
    name: "an inline Responses image",
    route: responses,
  },
  {
    body: input(
      {
        content: [{ text: "thought", type: "reasoning_text" }],
        encrypted_content: "opaque",
        id: "rs_1",
        summary: [{ text: "short", type: "summary_text" }],
        type: "reasoning",
      },
      {
        content: [{ annotations: [], text: "Reading.", type: "output_text" }],
        id: "msg_1",
        role: "assistant",
        status: "completed",
        type: "message",
      },
      {
        arguments: JSON.stringify({ path: "a.png", url: address }),
        call_id: "call-1",
        id: "fc_1",
        name: "read",
        type: "function_call",
      },
      {
        call_id: "call-1",
        output: [
          { text: address, type: "input_text" },
          { detail: "auto", image_url: pixel, type: "input_image" },
        ],
        type: "function_call_output",
      }
    ),
    name: "Pi's Responses history with an address among the tool arguments",
    route: responses,
  },
  { body: capturedBody, name: "the captured Claude body", route: messages },
  {
    body: turns(
      { content: [{ text: `See ${address}`, type: "text" }], role: "user" },
      { content: address, output_config: { effort: "high" }, role: "system" },
      {
        content: [
          { signature: "c2ln", thinking: address, type: "thinking" },
          { data: "ZGF0YQ==", type: "redacted_thinking" },
          readCall({
            nested: [
              { file_id: "f", source: { type: "url", url: address } },
              { tool_choice: "any", tools: [toolAddition(providerTool)] },
            ],
            url: address,
          }),
        ],
        role: "assistant",
      },
      {
        content: [toolResult({ text: address, type: "text" }, inlineImage)],
        role: "user",
      }
    ),
    name: "Claude Code's history with an address among the tool arguments",
    route: messages,
  },
  {
    body: userTurn({
      source: { data: address, media_type: "text/plain", type: "text" },
      type: "document",
    }),
    name: "a plain text document",
    route: messages,
  },
  {
    body: {
      ...turns(
        { content: "x", role: "user" },
        { content: [], output_config: { effort: "high" }, role: "system" }
      ),
      context_management: { edits: [clearThinking] },
      thinking: { type: "disabled" },
    },
    name: "a turn that only sets the effort, with the client's context edit",
    route: messages,
  },
  ...piCaptures.map(({ body, image, route, version }) => ({
    body:
      route === responses
        ? body
        : { ...capturedBody, messages: body.messages, system: body.system },
    name: `the pi-ai ${version} ${route} ${image === true ? "image" : "text"} capture`,
    route: route === responses ? route : messages,
  })),
].map(({ body, name, route }) => ({
  body: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(
    JSON.stringify(body)
  ),
  name,
  route,
}));

for (const { body, name, route } of accepted) {
  it.effect(`forwards ${name} unchanged`, () =>
    Effect.gen(function* inline() {
      const { booked, post, sent } = yield* sealedProxy();
      const wire = JSON.stringify(body);
      const reply = yield* post(route, wire);
      expect(reply.status, reply.text).toBe(200);
      expect(yield* Ref.get(sent)).toEqual([wire]);
      expect(yield* Ref.get(booked)).toBe(1);
    }).pipe(Effect.scoped)
  );
}

const cached = (control: Json) => ({
  cache_control: control,
  text: "x",
  type: "text",
});

const cachedPlaces = {
  "messages[0].content[0].cache_control": (control: Json) =>
    userTurn(cached(control)),
  "messages[0].content[0].content[0].cache_control": (control: Json) =>
    userTurn(toolResult(cached(control))),
  "system[0].cache_control": (control: Json) => ({
    ...capturedBody,
    system: [cached(control)],
  }),
};

it.effect("cache_control holds only the type and ttl the client sends", () =>
  Effect.gen(function* cacheControl() {
    const { booked, post, sent } = yield* sealedProxy();
    const wires: string[] = [];

    for (const [field, bodyWith] of Object.entries(cachedPlaces)) {
      for (const control of [
        { type: "ephemeral" },
        { ttl: "5m", type: "ephemeral" },
        { ttl: "1h", type: "ephemeral" },
      ]) {
        const wire = JSON.stringify(bodyWith(control));
        const reply = yield* Effect.scoped(post(messages, wire));
        expect(reply.status, reply.text).toBe(200);
        wires.push(wire);
      }

      for (const control of [
        null,
        "ephemeral",
        [],
        {},
        { type: "later" },
        { ttl: "2h", type: "ephemeral" },
        { scope: "global", type: "ephemeral" },
        { type: "ephemeral", x: { detail: [{}] } },
      ]) {
        const reply = yield* post(messages, JSON.stringify(bodyWith(control)));
        expect(reply.status, JSON.stringify(control)).toBe(403);
        expect(reply.text).toContain(`Refused ${field}:`);
      }
    }

    expect(yield* Ref.get(sent)).toEqual(wires);
    expect(yield* Ref.get(booked)).toBe(wires.length);
  }).pipe(Effect.scoped)
);

const named = (body: Json) =>
  JSON.stringify(body).replaceAll('"PROTO"', '"__proto__"');

it.effect("a __proto__ key is refused anywhere but in tool arguments", () =>
  Effect.gen(function* protoKey() {
    const { booked, post, sent } = yield* sealedProxy();

    for (const value of [{}, { a: 1 }, { tools: [] }, "x"]) {
      const text = { PROTO: value, text: "x", type: "text" };

      for (const [route, body, field] of [
        [messages, { ...capturedBody, PROTO: value }, "__proto__"],
        [
          messages,
          turns({ PROTO: value, content: "x", role: "user" }),
          "messages turn",
        ],
        [messages, userTurn(text), "messages[0].content[0].__proto__"],
        [responses, { ...responsesBody, PROTO: value }, "Responses field"],
        [
          responses,
          input({ PROTO: value, content: [], role: "user" }),
          "input[0].__proto__",
        ],
        [
          responses,
          userInput({ ...text, type: "input_text" }),
          "input[0].content[0].__proto__",
        ],
      ] as const) {
        const reply = yield* post(route, named(body));
        expect(reply.status, field).toBe(
          field === "Responses field" ? 400 : 403
        );
        expect(reply.text.toLowerCase()).toContain(field.toLowerCase());
      }
    }

    expect(yield* Ref.get(sent)).toEqual([]);
    expect(yield* Ref.get(booked)).toBe(0);

    const call = named(
      turns({ content: [readCall({ PROTO: {} })], role: "assistant" })
    );

    expect((yield* post(messages, call)).status).toBe(200);
    expect(yield* Ref.get(sent)).toEqual([call]);
  }).pipe(Effect.scoped)
);

it.effect.prop(
  "the refusal of unknown top-level fields names the known ones and never repeats another",
  {
    known: Arbitrary.schema(
      Schema.Array(
        Schema.Literals([
          "container",
          "fallbacks",
          "mcp_servers",
          "service_tier",
        ])
      )
    ),
    unknown: Arbitrary.schema(Schema.NonEmptyArray(Schema.String)),
  },
  ({ known, unknown }) =>
    Effect.gen(function* unknownFields() {
      const { post, sent } = yield* sealedProxy();
      const names = [...known, ...unknown.map((name) => `acct-fixture${name}`)];

      const reply = yield* post(
        messages,
        JSON.stringify({
          ...capturedBody,
          ...Object.fromEntries(names.map((name) => [name, 1])),
        })
      );

      expect(reply.status).toBe(403);
      expect(reply.text).toContain(
        `fields: ${[...new Set([...known, "*"])].join(", ")}; headers: none.`
      );
      expect(reply.text).not.toContain("acct-fixture");
      expect(yield* Ref.get(sent)).toEqual([]);
    }).pipe(Effect.scoped)
);

it.effect(
  "a duplicate key cannot carry a value to the provider that was not checked",
  () =>
    Effect.gen(function* duplicates() {
      const { post, sent } = yield* sealedProxy();

      const outside = JSON.stringify([
        { content: [imageAt(address)], role: "user" },
      ]);

      const source = JSON.stringify(imageAt(address).source);

      const first = [
        {
          body: capturedBody,
          key: "messages",
          route: messages,
          value: outside,
        },
        {
          body: userTurn(inlineImage),
          key: "source",
          route: messages,
          value: source,
        },
        { body: responsesBody, key: "input", route: responses, value: outside },
      ].map(({ body, key, route, value }) => {
        const wire = JSON.stringify(body);

        return {
          route,
          text: wire.replace(`"${key}":`, `"${key}":${value},"${key}":`),
          wire,
        };
      });

      for (const { route, text } of first) {
        const reply = yield* post(route, text);
        expect(reply.status, reply.text).toBe(200);
      }

      const last = yield* post(
        messages,
        `${JSON.stringify(capturedBody).slice(0, -1)},"messages":${outside}}`
      );

      expect(last.status).toBe(403);
      expect(yield* Ref.get(sent)).toEqual(first.map(({ wire }) => wire));
    }).pipe(Effect.scoped)
);

it.effect("the provider gets the checked body as plain application/json", () =>
  Effect.gen(function* contentType() {
    const { contentTypes, post } = yield* sealedProxy();

    for (const [route, body] of [
      [messages, capturedBody],
      [responses, responsesBody],
    ] as const) {
      const reply = yield* post(
        route,
        JSON.stringify(body),
        "application/json; charset=utf-7"
      );

      expect(reply.status, reply.text).toBe(200);
    }

    expect(yield* Ref.get(contentTypes)).toEqual([
      "application/json",
      "application/json",
    ]);
  }).pipe(Effect.scoped)
);

const nested = (body: Json, levels: number) =>
  JSON.stringify(body).replace(
    '"deep"',
    "[".repeat(levels) + "]".repeat(levels)
  );

it.effect(
  "a body nested past the limit is refused before a slot, spend or the provider",
  () =>
    Effect.gen(function* nesting() {
      const { booked, post, sent } = yield* sealedProxy();

      const call = turns({ content: [readCall("deep")], role: "assistant" });
      const block = userTurn({ detail: "deep", type: "text" });
      const output = userInput({ detail: "deep", type: "input_text" });

      for (const [route, body] of [
        [messages, call],
        [messages, block],
        [responses, output],
      ] as const) {
        for (const levels of [256, 5000, 200_000]) {
          const reply = yield* post(route, nested(body, levels));
          expect(reply.status, String(levels)).toBe(403);
          expect(reply.text).toContain("the request body as a whole");
          expect(reply.text).toContain("deeper than 256 levels");
        }
      }

      expect(yield* Ref.get(sent)).toEqual([]);
      expect(yield* Ref.get(booked)).toBe(0);

      const shallow = nested(call, 200);
      const reply = yield* post(messages, shallow);
      expect(reply.status, reply.text).toBe(200);
      expect(yield* Ref.get(sent)).toEqual([shallow]);
    }).pipe(Effect.scoped)
);

const messagesReferences = {
  document: { source: { type: "url", url: address }, type: "document" },
  file: { source: { file_id: "file-1", type: "file" }, type: "text" },
  fileId: { file_id: "file-1", type: "text" },
  image: imageAt(address),
  imageUrl: { image_url: address },
  sourceText: { source: address, type: "image" },
  toolAddition: toolAddition(readTool),
  toolDefinition: { definition: providerTool, type: "tool_definition" },
  tools: { tools: [], type: "text" },
} satisfies Record<string, Json>;

const messagesWrappers = {
  call: (value: Json) => readCall({ value }),
  detail: (value: Json) => ({ detail: { nested: [value] }, type: "text" }),
  result: (value: Json) => toolResult(value),
} satisfies Record<string, (value: Json) => Json>;

const responsesReferences = {
  file: { file_url: address, type: "input_text" },
  fileId: { file_id: "file-1", type: "input_text" },
  image: { image_url: address, type: "input_image" },
  source: { source: { type: "url" }, type: "input_text" },
  toolDefinition: { detail: { type: "tool_definition" }, type: "input_text" },
  tools: { detail: { tools: [] }, type: "input_text" },
} satisfies Record<string, Json>;

const responsesWrappers = {
  detail: (value: Json) => ({
    detail: { nested: [value] },
    type: "input_text",
  }),
  message: (value: Json) => ({
    content: [value],
    role: "user",
    type: "message",
  }),
  output: (value: Json) => ({
    call_id: "call-1",
    output: [value],
    type: "function_call_output",
  }),
} satisfies Record<string, (value: Json) => Json>;

const depth = Schema.isMaxLength(6);

it.effect.prop(
  "a Messages reference or tool declaration is refused at any depth, except inside the arguments of an assistant's tool call",
  {
    place: Arbitrary.schema(
      Schema.Literals(["user", "assistant", "system turn", "system"])
    ),
    reference: Arbitrary.schema(
      Schema.Literals([
        "document",
        "file",
        "fileId",
        "image",
        "imageUrl",
        "sourceText",
        "toolAddition",
        "toolDefinition",
        "tools",
      ])
    ),
    wrappers: Arbitrary.schema(
      Schema.Array(Schema.Literals(["call", "detail", "result"])).check(depth)
    ),
  },
  ({ place, reference, wrappers }) => {
    const bodyWith = (leaf: Json) => {
      let block = leaf;

      for (const wrapper of wrappers) {
        block = messagesWrappers[wrapper](block);
      }

      return JSON.stringify(
        place === "system"
          ? { ...capturedBody, system: [...capturedBody.system, block] }
          : {
              ...capturedBody,
              messages: [
                ...capturedBody.messages,
                {
                  content: [{ text: "before", type: "text" }, block],
                  role: place === "system turn" ? "system" : place,
                },
              ],
            }
      );
    };

    return Effect.gen(function* planted() {
      const { post, sent } = yield* sealedProxy();

      const inline = bodyWith({ text: address, type: "text" });
      const outside = bodyWith(messagesReferences[reference]);

      const argument =
        place === "assistant" && wrappers.at(-1) === "call" ? [outside] : [];

      expect((yield* post(messages, inline)).status).toBe(200);
      expect((yield* post(messages, outside)).status).toBe(
        argument.length === 0 ? 403 : 200
      );
      expect(yield* Ref.get(sent)).toEqual([inline, ...argument]);
    }).pipe(Effect.scoped);
  }
);

it.effect.prop(
  "a Responses reference or tool declaration is refused at any depth",
  {
    outer: Arbitrary.schema(Schema.Literals(["message", "output"])),
    reference: Arbitrary.schema(
      Schema.Literals([
        "file",
        "fileId",
        "image",
        "source",
        "toolDefinition",
        "tools",
      ])
    ),
    wrappers: Arbitrary.schema(
      Schema.Array(Schema.Literals(["detail", "message", "output"])).check(
        depth
      )
    ),
  },
  ({ outer, reference, wrappers }) => {
    const bodyWith = (leaf: Json) => {
      let block = leaf;

      for (const wrapper of [...wrappers, outer]) {
        block = responsesWrappers[wrapper](block);
      }

      return JSON.stringify(input(...responsesBody.input, block));
    };

    return Effect.gen(function* planted() {
      const { post, sent } = yield* sealedProxy();

      const inline = bodyWith({ text: address, type: "input_text" });

      expect((yield* post(responses, inline)).status).toBe(200);
      expect(
        (yield* post(responses, bodyWith(responsesReferences[reference])))
          .status
      ).toBe(403);
      expect(yield* Ref.get(sent)).toEqual([inline]);
    }).pipe(Effect.scoped);
  }
);
