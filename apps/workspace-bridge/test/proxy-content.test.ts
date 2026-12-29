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
            nested: [{ file_id: "f", source: { type: "url", url: address } }],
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

const messagesReferences = {
  document: { source: { type: "url", url: address }, type: "document" },
  file: { source: { file_id: "file-1", type: "file" }, type: "later_block" },
  fileId: { file_id: "file-1", type: "container_upload" },
  image: imageAt(address),
  imageUrl: { image_url: address },
  sourceText: { source: address, type: "image" },
} satisfies Record<string, Json>;

const messagesWrappers = {
  call: (value: Json) => readCall({ value }),
  detail: (value: Json) => ({ detail: { nested: [value] }, type: "text" }),
  later: (value: Json) => ({ content: value, type: "later_block" }),
  result: (value: Json) => toolResult(value),
} satisfies Record<string, (value: Json) => Json>;

const responsesReferences = {
  file: { file_url: address, type: "input_text" },
  fileId: { file_id: "file-1", type: "input_text" },
  image: { image_url: address, type: "input_image" },
  source: { source: { type: "url" }, type: "input_text" },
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
  "a Messages reference is refused at any depth, except inside the arguments of an assistant's tool call",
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
      ])
    ),
    wrappers: Arbitrary.schema(
      Schema.Array(
        Schema.Literals(["call", "detail", "later", "result"])
      ).check(depth)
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
  "a Responses reference is refused at any depth",
  {
    outer: Arbitrary.schema(Schema.Literals(["message", "output"])),
    reference: Arbitrary.schema(
      Schema.Literals(["file", "fileId", "image", "source"])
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
