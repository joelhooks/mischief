import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Thinker } from "@mischief/core";
import { gatewayThinkerOptions, piThinker } from "@mischief/thinking";
import type { GatewayConfig } from "@mischief/thinking";
import { nodeSqliteStorageFor } from "@mischief/thinking/node";
import { Effect, FileSystem, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vitest";

import { BODY_LIMIT, TEXT_LIMIT } from "../src/peon-research-http.js";
import { peonResearch } from "../src/peon-research.js";

const BRAVE_KEY = "fixture-brave-credential";

const GITHUB_TOKEN = "fixture-github-credential";

const PUBLIC = "https://example.com";

const DOC = "Public source";

const signal = () => AbortSignal.timeout(60_000);

const inputUrl = (input: Parameters<typeof fetch>[0]) => {
  if (input instanceof Request) {
    return input.url;
  }

  return input instanceof URL ? input.href : input;
};

const fixture = (respond: (url: URL) => Response) => {
  // @effect-diagnostics-next-line asyncFunction:off -- The fixture implements the Fetch Promise API.
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const url = new URL(inputUrl(input));
    const headers = new Headers(init?.headers);
    expect(headers.has("cookie")).toBe(false);
    expect(headers.has("proxy-authorization")).toBe(false);

    if (headers.has("authorization")) {
      expect(url.origin).toBe("https://api.github.com");
      expect(headers.get("authorization")).toBe(`Bearer ${GITHUB_TOKEN}`);
    }

    if (headers.has("x-subscription-token")) {
      expect(url.origin).toBe("https://api.search.brave.com");
      expect(headers.get("x-subscription-token")).toBe(BRAVE_KEY);
    }

    return await Promise.resolve(respond(url));
  });

  return fetcher;
};

const dns = (url: URL, address = "93.184.216.34") => {
  expect(url.origin).toBe("https://cloudflare-dns.com");

  return Response.json({
    Status: 0,
    Answer:
      url.searchParams.get("type") === "A" ? [{ data: address, type: 1 }] : [],
  });
};

const toolsFor = (fetcher: typeof fetch, token?: string) => {
  const env = { MISCHIEF_BRAVE_KEY: BRAVE_KEY, MISCHIEF_PEON_TOOLS: "on" };

  const tools = peonResearch(
    token === undefined ? env : { ...env, MISCHIEF_GITHUB_READ_TOKEN: token },
    fetcher
  );

  if (tools === undefined) {
    throw new Error("Expected research handlers with the flag on");
  }

  return tools;
};

it("does not read the key bindings with the flag absent or off", () => {
  const fetcher = fixture(() => {
    throw new Error("Unexpected fetch");
  });

  const env = {
    get MISCHIEF_BRAVE_KEY(): string {
      throw new Error("Read Brave key when off");
    },
    get MISCHIEF_GITHUB_READ_TOKEN(): string {
      throw new Error("Read GitHub token when off");
    },
  };

  expect(peonResearch(env, fetcher)).toBeUndefined();
  expect(
    peonResearch(Object.assign(env, { MISCHIEF_PEON_TOOLS: "off" }), fetcher)
  ).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
});

// @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
it("bounds Brave results and only returns sanitized source fields", async () => {
  const fetcher = fixture((url) => {
    expect(url.origin + url.pathname).toBe(
      "https://api.search.brave.com/res/v1/web/search"
    );
    expect(url.searchParams.get("count")).toBe("10");
    expect(url.searchParams.get("q")).toBe("durable systems");

    return Response.json({
      web: {
        results: Array.from({ length: 12 }, () => ({
          description: `${BRAVE_KEY} ghp_fixture123\nAuthorization: fixture-echo`,
          title: "Public result",
          url: PUBLIC,
        })),
      },
    });
  });

  const result = await toolsFor(fetcher).web_search(
    { count: 10, query: "durable systems" },
    signal()
  );

  expect(result.body).toEqual({
    results: Array.from({ length: 10 }, () => ({
      snippet: "[redacted] [redacted]\n[redacted]",
      title: "Public result",
      url: PUBLIC,
    })),
  });
  expect(
    new Headers(fetcher.mock.calls[0]?.[1]?.headers).has("x-subscription-token")
  ).toBe(true);
});

it.each([
  "http://example.com",
  "https://localhost",
  "https://a.ts.net",
  "https://a.internal",
  "https://a.local",
  "https://127.0.0.1",
  "https://0x7f000001",
  "https://[::1]",
  "https://10.0.0.1",
  "https://192.168.0.1",
  "https://169.254.169.254",
  "https://100.64.0.1",
  "https://user:secret@example.com",
  "https://example.com:8443",
  // @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
])("rejects %s without a DNS or origin request", async (url) => {
  const fetcher = fixture(() => {
    throw new Error("Unexpected fetch");
  });

  const result = await toolsFor(fetcher).web_fetch({ url }, signal());
  expect(result).toHaveProperty("body._tag", "ResearchRefused");
  expect(result.isError).toBe(true);
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  "10.0.0.1",
  "172.16.0.1",
  "192.168.0.1",
  "169.254.2.2",
  "100.64.0.1",
  "100.127.255.254",
])(
  "checks a redirected hostname's DNS before fetching its origin (%s)",
  // @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
  async (address) => {
    const fetcher = fixture((url) => {
      if (url.origin === PUBLIC) {
        return new Response(null, {
          headers: { Location: "https://redirect.example.org/private" },
          status: 302,
        });
      }

      return dns(
        url,
        url.searchParams.get("name") === "redirect.example.org"
          ? address
          : undefined
      );
    });

    const result = await toolsFor(fetcher).web_fetch({ url: PUBLIC }, signal());

    const origins = fetcher.mock.calls.map(
      ([url]) => new URL(inputUrl(url)).origin
    );

    expect(result).toHaveProperty("body._tag", "ResearchRefused");
    expect(result.isError).toBe(true);
    expect(
      origins.filter((origin) => origin !== "https://cloudflare-dns.com")
    ).toEqual([PUBLIC]);
  }
);

it.each([
  ["https://100.64.0.1", 1],
  ["/next", 6],
])(
  "checks redirect target %s before its next fetch",
  // @effect-diagnostics-next-line asyncFunction:off -- The fixture exercises the Fetch Promise API.
  async (location, count) => {
    const fetcher = fixture((url) =>
      url.origin === PUBLIC
        ? new Response(null, { headers: { Location: location }, status: 302 })
        : dns(url)
    );

    const result = await toolsFor(fetcher).web_fetch({ url: PUBLIC }, signal());

    const origins = fetcher.mock.calls.map(
      ([url]) => new URL(inputUrl(url)).origin
    );

    expect(result).toHaveProperty("body._tag", "ResearchRefused");
    expect(result.isError).toBe(true);
    expect(origins.filter((origin) => origin === PUBLIC)).toHaveLength(count);
    expect(origins.filter((origin) => origin !== PUBLIC)).toHaveLength(
      count * 2
    );
  }
);

// @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
it("follows a public redirect without credentials and extracts only text", async () => {
  const fetcher = fixture((url) => {
    if (url.href === `${PUBLIC}/`) {
      return new Response(null, { headers: { Location: "/ok" }, status: 301 });
    }

    if (url.href === `${PUBLIC}/ok`) {
      return new Response(
        `<p>${DOC} &amp; text</p><script>not data</script><style>not data</style>`,
        { headers: { "content-type": "text/html" } }
      );
    }

    return dns(url);
  });

  const result = await toolsFor(fetcher, GITHUB_TOKEN).web_fetch(
    { url: PUBLIC },
    signal()
  );

  expect(result.body).toEqual({
    status: 200,
    text: `${DOC} & text`,
    truncated: false,
    url: `${PUBLIC}/ok`,
  });

  for (const [, init] of fetcher.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("x-subscription-token")).toBe(false);
  }
});

// @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
it("caps source bytes before extraction and caps returned UTF-8 with a marker", async () => {
  const encoder = new TextEncoder();
  const source = `<script>${"x".repeat(BODY_LIMIT)}</script>must not read`;
  const cancelled = vi.fn();

  const fetcher = fixture((url) => {
    if (url.pathname === "/large-body") {
      return new Response(
        new ReadableStream<Uint8Array>({
          cancel: cancelled,
          start(controller) {
            controller.enqueue(encoder.encode(source));
          },
        }),
        { headers: { "content-type": "text/html" } }
      );
    }

    return url.pathname === "/wide-text"
      ? new Response("🐀".repeat(TEXT_LIMIT))
      : dns(url);
  });

  const { web_fetch: fetchPage } = toolsFor(fetcher);
  const large = await fetchPage({ url: `${PUBLIC}/large-body` }, signal());
  expect(large.body).toMatchObject({ text: "\n[truncated]", truncated: true });
  expect(cancelled).toHaveBeenCalledOnce();
  const wide = await fetchPage({ url: `${PUBLIC}/wide-text` }, signal());

  const cutoff = Schema.decodeUnknownSync(
    Schema.Struct({ text: Schema.String })
  )(wide.body);

  expect(cutoff.text.endsWith("\n[truncated]")).toBe(true);
  expect(encoder.encode(cutoff.text).byteLength).toBeLessThanOrEqual(
    TEXT_LIMIT
  );
});

// @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
it("uses raw anonymous reads and REST for directory and README discovery", async () => {
  const entry = {
    html_url: "https://github.com/a/b/blob/main/README.rst",
    name: "README.rst",
    path: "README.rst",
    type: "file",
  };

  const fetcher = fixture((url) => {
    switch (url.href) {
      case "https://raw.githubusercontent.com/a/b/v1/src/index.ts": {
        return new Response(DOC);
      }

      case "https://raw.githubusercontent.com/a/b/HEAD/README.rst": {
        return new Response(DOC);
      }

      case "https://raw.githubusercontent.com/a/b/HEAD/README.md":
      case "https://raw.githubusercontent.com/a/b/HEAD/src": {
        return new Response(null, { status: 404 });
      }

      case "https://api.github.com/repos/a/b/readme": {
        return Response.json(entry);
      }

      case "https://api.github.com/repos/a/b/contents/src": {
        return Response.json([entry]);
      }

      default: {
        throw new Error(`Unexpected fixture URL: ${url.href}`);
      }
    }
  });

  const { github_read: read } = toolsFor(fetcher);

  const file = await read(
    { path: "src/index.ts", ref: "v1", repo: "a/b" },
    signal()
  );

  const readme = await read({ repo: "a/b" }, signal());
  const listing = await read({ path: "src", repo: "a/b" }, signal());
  expect(file.body).toMatchObject({
    authenticated: false,
    kind: "file",
    text: DOC,
  });
  expect(readme.body).toMatchObject({
    authenticated: false,
    kind: "file",
    path: "README.rst",
    text: DOC,
  });
  expect(listing.body).toMatchObject({
    authenticated: false,
    entries: [{ name: "README.rst" }],
    kind: "directory",
  });

  for (const [, init] of fetcher.mock.calls) {
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
  }
});

// @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
it("refuses anonymous GitHub code search before making a request", async () => {
  const fetcher = fixture(() => new Response(null, { status: 401 }));

  const result = await toolsFor(fetcher).github_search(
    { kind: "code", query: "effect" },
    signal()
  );

  expect(fetcher).not.toHaveBeenCalled();
  expect(result.isError).toBe(true);
  expect(result.body).toHaveProperty("_tag", "GitHubError");
  expect(result.body).toMatchObject({ authenticated: false, status: 401 });
  expect(result.body).toHaveProperty(
    "message",
    expect.stringContaining("needs a GitHub token")
  );
});

// @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
it("searches anonymously and reports throttling without echoing a provider body", async () => {
  const fetcher = fixture((url) => {
    expect(url.origin).toBe("https://api.github.com");
    expect(url.searchParams.get("q")).toBe("effect is:public");

    if (url.pathname === "/search/repositories") {
      return Response.json({
        items: [
          {
            full_name: "a/b",
            html_url: "https://github.com/a/b",
            private: false,
          },
        ],
      });
    }

    return new Response(`Authorization: ${GITHUB_TOKEN}`, {
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "1800000000",
      },
      status: 403,
    });
  });

  const { github_search: search } = toolsFor(fetcher);
  const results = await search({ kind: "repos", query: "effect" }, signal());
  const limited = await search({ kind: "issues", query: "effect" }, signal());
  expect(results.body).toEqual({
    authenticated: false,
    kind: "repos",
    results: [{ title: "a/b", url: "https://github.com/a/b", snippet: "" }],
  });
  expect(limited).toHaveProperty("body._tag", "RateLimited");
  expect(limited).toMatchObject({
    body: {
      authenticated: false,
      resetAt: "2027-01-15T08:00:00.000Z",
    },
    isError: true,
  });
});

// @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
it("uses the token only on the GitHub API, refuses redirect targets, and redacts echoed credentials", async () => {
  const fetcher = fixture((url) => {
    switch (url.pathname) {
      case "/repos/a/b": {
        return Response.json({ private: false, visibility: "public" });
      }

      case "/repos/a/b/readme": {
        return Response.json({
          content: btoa(`token ${GITHUB_TOKEN}`),
          encoding: "base64",
          html_url: null,
          name: "README",
          path: "README",
          type: "file",
        });
      }

      case "/search/repositories": {
        return new Response(null, {
          headers: { Location: `${PUBLIC}/credentials` },
          status: 302,
        });
      }

      default: {
        throw new Error(`Unexpected fixture URL: ${url.href}`);
      }
    }
  });

  const { github_read: read, github_search: search } = toolsFor(
    fetcher,
    GITHUB_TOKEN
  );

  const file = await read({ repo: "a/b" }, signal());
  const redirect = await search({ kind: "repos", query: "effect" }, signal());
  expect(file.body).toMatchObject({
    authenticated: true,
    text: "token [redacted]",
  });
  expect(redirect).toHaveProperty("body._tag", "GitHubError");
  expect(redirect).toMatchObject({
    body: { status: 302 },
    isError: true,
  });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(
    new Headers(fetcher.mock.calls[1]?.[1]?.headers).has("authorization")
  ).toBe(true);
});

const DeepSeekRequest = Schema.fromJsonString(
  Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({ function: Schema.Struct({ name: Schema.String }) })
    ),
    messages: Schema.Array(
      Schema.Struct({
        role: Schema.String,
        content: Schema.optionalKey(Schema.Unknown),
      })
    ),
  })
);

const chunk = (body: Schema.Json, stop: string | null) => ({
  choices: [{ delta: body, finish_reason: stop, index: 0 }],
  id: "fake-deepseek",
  model: "deepseek-v4.1-flash",
});

const turn = (delta: Record<string, Schema.Json>, reason: string) => {
  const chunks = [
    chunk({ role: "assistant", ...delta }, null),
    chunk({}, reason),
  ];

  return new Response(
    `${chunks.map((item) => `data: ${JSON.stringify(item)}\n\n`).join("")}data: [DONE]\n\n`,
    {
      headers: { "content-type": "text/event-stream" },
    }
  );
};

const researchCalls = [
  { name: "github_read", args: { repo: "a/b" } },
  { name: "github_search", args: { kind: "repos", query: "durable" } },
  { name: "web_fetch", args: { url: PUBLIC } },
  { name: "web_search", args: { query: "workflows" } },
];

it.effect(
  "a DeepSeek tool turn consumes all four Worker fetch fixtures and recorded replay makes no requests",
  () =>
    Effect.gen(function* deepSeekResearchTurn() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.makeTempDirectoryScoped({
        prefix: "worker-research-",
      });

      const fetcher = fixture((url) => {
        switch (url.origin) {
          case "https://api.github.com": {
            return Response.json({
              items: [
                {
                  full_name: "a/b",
                  html_url: "https://github.com/a/b",
                  private: false,
                },
              ],
            });
          }

          case "https://raw.githubusercontent.com": {
            return new Response("README from raw");
          }

          case "https://api.search.brave.com": {
            return Response.json({
              web: {
                results: [
                  {
                    description: "Brave snippet",
                    title: "source",
                    url: PUBLIC,
                  },
                ],
              },
            });
          }

          case PUBLIC: {
            return new Response("public web text");
          }

          default: {
            return dns(url);
          }
        }
      });

      // @effect-diagnostics-next-line asyncFunction:off -- The mock implements the model provider Fetch Promise API.
      const proxy: NonNullable<GatewayConfig["fetch"]> = async (
        _input,
        init
      ) => {
        const sent = Schema.decodeUnknownSync(DeepSeekRequest)(init?.body);
        expect(
          sent.tools.map(({ function: tool }) => tool.name).toSorted()
        ).toEqual(researchCalls.map(({ name }) => name));

        const toolResults = sent.messages
          .filter(({ role }) => role === "tool")
          .map(({ content }) => content);

        if (toolResults.length === 0) {
          return await Promise.resolve(
            turn(
              {
                tool_calls: researchCalls.map(({ name, args }, index) => ({
                  function: { arguments: JSON.stringify(args), name },
                  id: `call_${index}`,
                  index,
                  type: "function",
                })),
              },
              "tool_calls"
            )
          );
        }

        expect(toolResults).toHaveLength(4);
        expect(JSON.stringify(toolResults)).toContain("README from raw");
        expect(JSON.stringify(toolResults)).toContain("https://github.com/a/b");
        expect(JSON.stringify(toolResults)).toContain("public web text");
        expect(JSON.stringify(toolResults)).toContain("Brave snippet");

        return await Promise.resolve(
          turn({ content: "four verified sources" }, "stop")
        );
      };

      const config = {
        apiKey: Redacted.make("cliproxy-fixture-key"),
        baseUrl: "https://cliproxy.invalid/v1",
        deepseekGo: {
          apiKey: Redacted.make("go-fixture-key"),
          baseUrl: "https://go.invalid/v1",
          fetch: vi.fn(proxy),
        },
      };

      const call = {
        agent: {
          model: "deepseek",
          tools: researchCalls.map(({ name }) => name),
        },
        ceiling: "high",
        epoch: 0,
        key: "research",
        prompt: "Gather primary sources on durable workflows",
        runId: "research",
        visit: 1,
      } as const;

      const ask = () =>
        Thinker.use(({ think }) => think(call)).pipe(
          Effect.provide(
            piThinker({
              ...gatewayThinkerOptions(nodeSqliteStorageFor(dir), config),
              research: toolsFor(fetcher),
            })
          )
        );

      expect((yield* ask()).output).toBe("four verified sources");
      expect((yield* ask()).output).toBe("four verified sources");
      expect(config.deepseekGo.fetch).toHaveBeenCalledTimes(2);
      expect(fetcher).toHaveBeenCalledTimes(6);
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      TestClock.withLive
    )
);
