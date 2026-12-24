import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  Drive,
  Judge,
  Mail,
  Operator,
  RedriveAttempts,
  RunHost,
  RunStore,
  Thinker,
} from "@mischief/core";
import { webCrypto } from "@mischief/plan-run";
import { gatewayThinkerOptions, piThinker } from "@mischief/thinking";
import type { GatewayConfig } from "@mischief/thinking";
import { nodeSqliteStorageFor } from "@mischief/thinking/node";
import { Effect, FileSystem, Layer, Logger, Redacted, Schema } from "effect";
import { constVoid } from "effect/Function";
import { TestClock } from "effect/testing";
import { vi } from "vitest";

import { BODY_LIMIT, TEXT_LIMIT } from "../src/peon-research-http.js";
import { peonResearch } from "../src/peon-research.js";
import submission from "./fixtures/research-submission.json" with { type: "json" };

const BRAVE_KEY = "fixture-brave-credential";

const GITHUB_TOKEN = "fixture-github-credential";

const PUBLIC = "https://example.com";

const DOC = "Public source";

const signal = () => AbortSignal.timeout(60_000);

const proxyUrl = "http://127.0.0.1:31890/research";

const targetUrl = ([, init]: Parameters<typeof fetch>) =>
  new URL(new Headers(init?.headers).get("x-mischief-research-target") ?? "");

const fixture = (respond: (url: URL) => Response) => {
  // @effect-diagnostics-next-line asyncFunction:off -- The fixture implements the Fetch Promise API.
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    expect(input).toBe(proxyUrl);
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const url = targetUrl([input, init]);
    const headers = new Headers(init?.headers);
    expect(headers.has("cookie")).toBe(false);
    expect(headers.has("proxy-authorization")).toBe(false);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("x-subscription-token")).toBe(false);
    expect(headers.get("x-mischief-research-provider")).toBe(
      url.hostname === "api.search.brave.com" ? "brave" : null
    );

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

const RUN_ID = "research-fixture";

const toolsFor = (fetcher: typeof fetch, runId = RUN_ID) => {
  const tools = peonResearch(
    {
      MISCHIEF_PEON_TOOLS: "on",
      MISCHIEF_RESEARCH_PROXY_URL: proxyUrl,
    },
    fetcher
  )?.(runId);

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

  expect(peonResearch({}, fetcher)).toBeUndefined();
  expect(
    peonResearch(Object.assign(env, { MISCHIEF_PEON_TOOLS: "off" }), fetcher)
  ).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
});

// @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
it("bounds Brave results and redacts an Authorization line after a public word", async () => {
  const fetcher = fixture((url) => {
    expect(url.origin + url.pathname).toBe(
      "https://api.search.brave.com/res/v1/web/search"
    );
    expect(url.searchParams.get("count")).toBe("10");
    expect(url.searchParams.get("q")).toBe("durable systems");

    return Response.json({
      web: {
        results: Array.from({ length: 12 }, () => ({
          description:
            "ghp_fixture123 Public word\u0007\nAuthorization: Bearer fixture-echo\r\nX-Subscription-Token: [redacted]",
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
      snippet: "[redacted] Public word\n[redacted]\r\n[redacted]",
      title: "Public result",
      url: PUBLIC,
    })),
  });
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

const privateTargets = [
  { range: "loopback 127.0.0.0/8", data: "127.1.2.3", type: 1 },
  { range: "loopback ::1", data: "::1", type: 28 },
  { range: "RFC 1918 10.0.0.0/8", data: "10.0.0.1", type: 1 },
  { range: "RFC 1918 172.16.0.0/12", data: "172.31.0.1", type: 1 },
  { range: "RFC 1918 192.168.0.0/16", data: "192.168.0.1", type: 1 },
  {
    range: "CGNAT and tailnet 100.64.0.0/10 start",
    data: "100.64.0.1",
    type: 1,
  },
  {
    range: "CGNAT and tailnet 100.64.0.0/10 end",
    data: "100.127.255.254",
    type: 1,
  },
  { range: "link-local 169.254.0.0/16", data: "169.254.2.2", type: 1 },
  { range: "metadata 169.254.169.254", data: "169.254.169.254", type: 1 },
  { range: "IPv6 ULA fc00::/7", data: "fc00::1", type: 28 },
  { range: "IPv6 ULA fd00:: within fc00::/7", data: "fd00::1", type: 28 },
  { range: "IPv6 link-local fe80::/10", data: "febf::1", type: 28 },
  { range: "mapped IPv4 loopback", data: "::ffff:127.1.2.3", type: 28 },
  { range: "mapped IPv4 RFC 1918 10/8", data: "::ffff:10.0.0.1", type: 28 },
  {
    range: "mapped IPv4 RFC 1918 172.16/12",
    data: "::ffff:172.16.0.1",
    type: 28,
  },
  {
    range: "mapped IPv4 RFC 1918 192.168/16",
    data: "::ffff:192.168.0.1",
    type: 28,
  },
  { range: "mapped IPv4 CGNAT", data: "::ffff:100.64.0.1", type: 28 },
  {
    range: "mapped IPv4 link-local metadata",
    data: "::ffff:a9fe:a9fe",
    type: 28,
  },
  { range: "tailnet *.ts.net", data: "a.ts.net.", type: 5 },
  { range: "localhost", data: "localhost.", type: 5 },
  { range: ".internal", data: "a.internal.", type: 5 },
  { range: ".local", data: "a.local.", type: 5 },
];

const dnsOrigin = "https://cloudflare-dns.com";

const redirectOrigin = "https://redirect.example.org";

const privateOrigin = "https://private.example.org";

const privateDns = (url: URL, target: (typeof privateTargets)[number]) => {
  const a = url.searchParams.get("type") === "A";

  const answer: { data: string; type: number }[] = a
    ? [{ data: "93.184.216.34", type: 1 }]
    : [];

  if (a === (target.type !== 28)) {
    answer.push({ data: target.data, type: target.type });
  }

  return Response.json({ Status: 0, Answer: answer });
};

it.each(privateTargets)(
  "rejects DNS answers for $range before contacting the origin",
  // @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
  async (target) => {
    const fetcher = fixture((url) => privateDns(url, target));

    const result = await toolsFor(fetcher).web_fetch(
      { url: privateOrigin },
      signal()
    );

    const calls = fetcher.mock.calls.map(targetUrl);

    expect(result).toHaveProperty("body._tag", "ResearchRefused");
    expect(calls.map((url) => url.origin)).toEqual([dnsOrigin, dnsOrigin]);
    expect(calls.map((url) => url.searchParams.get("type"))).toEqual([
      "A",
      "AAAA",
    ]);
  }
);

it.each(privateTargets)(
  "rejects $range on a later redirect hop before contacting that origin",
  // @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
  async (target) => {
    const fetcher = fixture((url) => {
      if (url.origin === PUBLIC || url.origin === redirectOrigin) {
        return new Response(null, {
          headers: {
            Location: url.origin === PUBLIC ? redirectOrigin : privateOrigin,
          },
          status: 302,
        });
      }

      return url.searchParams.get("name") === "private.example.org"
        ? privateDns(url, target)
        : dns(url);
    });

    const result = await toolsFor(fetcher).web_fetch({ url: PUBLIC }, signal());
    const calls = fetcher.mock.calls.map(targetUrl);

    expect(result).toHaveProperty("body._tag", "ResearchRefused");
    expect(calls.map((url) => url.origin)).toEqual([
      dnsOrigin,
      dnsOrigin,
      PUBLIC,
      dnsOrigin,
      dnsOrigin,
      redirectOrigin,
      dnsOrigin,
      dnsOrigin,
    ]);
    expect(
      calls
        .filter((url) => url.origin === dnsOrigin)
        .map((url) => url.searchParams.get("name"))
    ).toEqual([
      "example.com",
      "example.com",
      "redirect.example.org",
      "redirect.example.org",
      "private.example.org",
      "private.example.org",
    ]);
  }
);

it.each([
  ["https://100.64.0.1", 1],
  ["https://a.ts.net", 1],
  ["https://localhost", 1],
  ["https://a.internal", 1],
  ["https://a.local", 1],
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

    const origins = fetcher.mock.calls.map((call) => targetUrl(call).origin);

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
        `<p title="1 > 0">${DOC} &amp; text</p><script data-test=">">hiddenScript()</script><style data-test='>'>hiddenStyle</style><noscript>hiddenFallback</noscript><template><template>hiddenNested</template>hiddenOuter</template><svg/><br><p>visible after SVG</p><svg data-x=a/>hiddenUnquotedSlash</svg><svg data-x=a />after spaced slash<svg data-x="a"/>after quoted value<svg><script/>hiddenForeignRawText</svg>after SVG script`,
        { headers: { "content-type": "text/html" } }
      );
    }

    return dns(url);
  });

  const result = await toolsFor(fetcher).web_fetch({ url: PUBLIC }, signal());

  expect(result.body).toEqual({
    status: 200,
    text: `${DOC} & text visible after SVG after spaced slash after quoted value after SVG script`,
    truncated: false,
    url: `${PUBLIC}/ok`,
  });

  for (const [, init] of fetcher.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("x-subscription-token")).toBe(false);
  }
});

it.each([
  { depth: 256, text: "Visible After", truncated: false },
  { depth: 257, text: "Visible\n[truncated]", truncated: true },
])(
  "bounds hidden HTML at depth $depth with incidental unmatched closing tags",
  // @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
  async ({ depth, text, truncated }) => {
    const markup = `<p>Visible</p>${"<template>".repeat(256)}${"</svg>".repeat(128)}${"<template>".repeat(depth - 256)}Hidden${"</template>".repeat(depth)}<p>After</p>`;

    const fetcher = fixture((url) =>
      url.origin === PUBLIC
        ? new Response(markup, { headers: { "content-type": "text/html" } })
        : dns(url)
    );

    const started = performance.now();
    const result = await toolsFor(fetcher).web_fetch({ url: PUBLIC }, signal());

    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.body).toMatchObject({ text, truncated });
  }
);

// @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
it("redacts a compact token in a 2 MiB text fixture while preserving ordinary undotted prefixes", async () => {
  const source =
    "Signed: eyJfixture.c2FtcGxl.c2ln. Another prefix eyJexample has no token.\n".padEnd(
      BODY_LIMIT,
      "Public notes mention eyJexample as an ordinary word.\n"
    );

  const fetcher = fixture((url) =>
    url.origin === PUBLIC ? new Response(source) : dns(url)
  );

  const started = performance.now();
  const result = await toolsFor(fetcher).web_fetch({ url: PUBLIC }, signal());

  expect(performance.now() - started).toBeLessThan(1000);
  expect(result).toHaveProperty("body.truncated", true);
  expect(result).toHaveProperty(
    "body.text",
    expect.stringContaining(
      "Signed: [redacted]. Another prefix eyJexample has no token."
    )
  );
  expect(JSON.stringify(result.body)).not.toContain("c2FtcGxl.c2ln");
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
it("pins a slash ref to a commit instead of reading an ambiguous raw path", async () => {
  const sha = "a".repeat(40);
  const commit = "https://api.github.com/repos/a/b/commits/topic%2Fguide";
  const pinned = `https://raw.githubusercontent.com/a/b/${sha}/docs/index.md`;

  const overlapping =
    "https://raw.githubusercontent.com/a/b/topic/guide/docs/index.md";

  const fetcher = fixture((url) => {
    if (url.href === commit) {
      return Response.json({ sha });
    }

    return new Response(
      url.href === pinned ? "slash branch file" : "nested path file"
    );
  });

  const read = toolsFor(fetcher).github_read;

  const slash = await read(
    { repo: "a/b", ref: "topic/guide", path: "docs/index.md" },
    signal()
  );

  const nested = await read(
    { repo: "a/b", ref: "topic", path: "guide/docs/index.md" },
    signal()
  );

  expect(slash.body).toMatchObject({
    authenticated: false,
    text: "slash branch file",
    url: pinned,
  });
  expect(nested.body).toMatchObject({
    authenticated: false,
    text: "nested path file",
    url: overlapping,
  });
  expect(fetcher.mock.calls.map((call) => targetUrl(call).href)).toEqual([
    commit,
    pinned,
    overlapping,
  ]);
  expect(
    fetcher.mock.calls.every(
      ([, init]) => !new Headers(init?.headers).has("authorization")
    )
  ).toBe(true);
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
    expect.stringContaining("Search public repositories or issues")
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
  expect(JSON.stringify(limited.body)).not.toContain(GITHUB_TOKEN);
});

it.each([
  {
    message: "You have exceeded a secondary rate limit.",
    status: 403,
    tag: "RateLimited",
  },
  {
    message: "This request has triggered abuse detection.",
    status: 403,
    tag: "RateLimited",
  },
  {
    message: "Resource not accessible by integration.",
    status: 403,
    tag: "GitHubError",
  },
  { message: "Too many requests.", status: 429, tag: "RateLimited" },
])(
  "classifies a GitHub $status with quota remaining as $tag for '$message'",
  // @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
  async ({ message, status, tag }) => {
    const fetcher = fixture(() =>
      Response.json(
        {
          message: `${message} ${GITHUB_TOKEN}`,
          documentation_url: "https://docs.github.com/about-abuse",
        },
        {
          headers: {
            "x-ratelimit-remaining": "12",
            "x-ratelimit-reset": "1800000000",
          },
          status,
        }
      )
    );

    const result = await toolsFor(fetcher).github_search(
      { kind: "repos", query: "example" },
      signal()
    );

    expect(result).toMatchObject({
      body: { _tag: tag, authenticated: false },
      isError: true,
    });
    expect(result.body).not.toHaveProperty("resetAt");
    expect(result.body).not.toHaveProperty("retryAfterSeconds");
    expect(JSON.stringify(result.body)).not.toContain(GITHUB_TOKEN);
  }
);

it.each([
  { retry: "42", timing: { retryAfterSeconds: 42 } },
  {
    retry: "Wed, 21 Oct 2026 07:28:00 GMT",
    timing: { resetAt: "2026-10-21T07:28:00.000Z" },
  },
])(
  "searches public GitHub issues anonymously and honors Retry-After $retry",
  // @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
  async ({ retry, timing }) => {
    const issueUrl = "https://github.com/a/b/issues/42";

    const fetcher = fixture((url) => {
      expect(url.origin + url.pathname).toBe(
        "https://api.github.com/search/issues"
      );

      if (url.searchParams.get("q") === "rotation is:public") {
        return Response.json({
          items: [{ html_url: issueUrl, title: "Rotate deprecated examples" }],
        });
      }

      return new Response(null, {
        headers: { "Retry-After": retry },
        status: 429,
      });
    });

    const { github_search: search } = toolsFor(fetcher);
    const found = await search({ kind: "issues", query: "rotation" }, signal());
    const limited = await search({ kind: "issues", query: "later" }, signal());

    expect(found.body).toEqual({
      authenticated: false,
      kind: "issues",
      results: [
        { snippet: "", title: "Rotate deprecated examples", url: issueUrl },
      ],
    });
    expect(limited).toHaveProperty("body._tag", "RateLimited");
    expect(limited).toMatchObject({
      body: { authenticated: false, ...timing },
      isError: true,
    });
    expect(
      fetcher.mock.calls.every(
        ([, init]) => !new Headers(init?.headers).has("authorization")
      )
    ).toBe(true);
  }
);

// @effect-diagnostics-next-line asyncFunction:off -- This fixture exercises the Worker fetch and streams Promise boundary.
it("refuses GitHub API redirects rather than asking the proxy for their destination", async () => {
  const fetcher = fixture(
    () =>
      new Response(null, {
        headers: { Location: `${PUBLIC}/credentials` },
        status: 302,
      })
  );

  const redirect = await toolsFor(fetcher).github_search(
    { kind: "repos", query: "effect" },
    signal()
  );

  expect(redirect).toHaveProperty("body._tag", "GitHubError");
  expect(redirect).toMatchObject({ body: { status: 302 }, isError: true });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

const DeepSeekRequest = Schema.fromJsonString(
  Schema.Struct({
    tools: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({ function: Schema.Struct({ name: Schema.String }) })
      )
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

const gatePlan = (tools: string[]) => ({
  defaults: { agent: { model: "deepseek", tools } },
  envelope: {
    maxAgents: 2,
    maxDepth: 3,
    maxSteps: 10,
    maxThinking: "low",
    models: ["deepseek"],
    names: [],
    thresholds: { judge: 0.8 },
    tools: ["web_search"],
  },
  goal: "Find public material",
  id: "gate-six",
  machine: {
    id: "gate-six",
    initial: "research",
    states: {
      done: { type: "final" },
      research: {
        meta: {
          step: {
            kind: "think",
            prompt: "Find public material",
            writes: "result",
          },
        },
        on: { done: { target: "verify" } },
      },
      verify: {
        meta: {
          step: {
            agent: { tools },
            kind: "think",
            prompt: "Check the conclusion",
            writes: "checked",
          },
        },
        on: { done: { target: "done" } },
      },
    },
  },
});

const researchHost = (
  dir: string,
  config: GatewayConfig,
  fetcher: typeof fetch
) =>
  RunHost.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Drive.inline,
        Judge.unwired,
        Mail.unwired,
        RunStore.memory,
        webCrypto,
        Layer.succeed(Operator, Operator.of({ notify: () => Effect.void })),
        piThinker({
          ...gatewayThinkerOptions(nodeSqliteStorageFor(dir), config),
          researchFor: (runId) => toolsFor(fetcher, runId),
        })
      )
    ),
    Effect.provideService(RedriveAttempts, Number.MAX_SAFE_INTEGER)
  );

it.effect(
  "attached docs withhold research at every step and keep the no-grant model prompts",
  () =>
    Effect.gen(function* attachmentGate() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.makeTempDirectoryScoped({
        prefix: "worker-attachment-gate-",
      });

      const sent: (typeof DeepSeekRequest.Type)[] = [];

      // @effect-diagnostics-next-line asyncFunction:off -- The fixture implements the model provider Fetch Promise API.
      const model: NonNullable<GatewayConfig["fetch"]> = async (
        _input,
        init
      ) => {
        sent.push(Schema.decodeUnknownSync(DeepSeekRequest)(init?.body));

        return await Promise.resolve(turn({ content: "completed" }, "stop"));
      };

      const fetcher = fixture(() => {
        throw new Error("The model did not request any tools");
      });

      const config = {
        apiKey: Redacted.make("cliproxy-fixture-key"),
        baseUrl: "https://cliproxy.invalid/v1",
        deepseekGo: {
          apiKey: Redacted.make("go-fixture-key"),
          baseUrl: "https://go.invalid/v1",
          fetch: model,
        },
      };

      const host = yield* researchHost(dir, config, fetcher);

      const granted = gatePlan(["web_search"]);
      const enabled = yield* host.submit("granted", granted);
      const baseline = yield* host.submit("no-grant", gatePlan([]));

      expect(enabled.docs.checked).toBe("completed");
      expect(baseline.docs.checked).toBe("completed");

      const withGrants = sent.slice(0, 2);
      const noGrants = sent.slice(2, 4);

      for (const request of withGrants) {
        expect(
          request.tools?.map(({ function: tool }) => tool.name).toSorted()
        ).toEqual(["needs_tool", "web_search"]);
      }

      for (const request of noGrants) {
        expect(request.tools ?? []).toEqual([]);
      }

      for (const name of [
        "input",
        "brief-notes",
        "peon-frozen",
        "peon-input",
      ]) {
        const runId = `attached-${name}`;

        const submitted = yield* host.submit(runId, granted, {
          [name]: "not read by this step",
        });

        const record = yield* host.read(runId);
        const requests = sent.slice(-2);

        expect(submitted.docs.checked).toBe("completed");
        expect(requests.map((request) => request.tools ?? [])).toEqual([
          [],
          [],
        ]);
        expect(requests.map((request) => request.messages)).toEqual(
          noGrants.map((request) => request.messages)
        );

        for (const key of ["research", "verify"]) {
          expect(record.journal).toContainEqual({
            entry: { researchWithheld: "attached-docs" },
            key: `research:${key}#1@0`,
          });
        }
      }

      expect(sent).toHaveLength(12);
      expect(fetcher).not.toHaveBeenCalled();
    }).pipe(Effect.provide(NodeServices.layer))
);

const researchCalls = [
  { name: "github_read", args: { repo: "a/b" } },
  { name: "github_search", args: { kind: "repos", query: "durable" } },
  { name: "web_fetch", args: { url: PUBLIC } },
  { name: "web_search", args: { query: "workflows" } },
  { name: "web_search", args: { query: "write rejected with echoed headers" } },
];

const researchGrants = [...new Set(researchCalls.map(({ name }) => name))];

it.effect(
  "DeepSeek uses all four tools, replay makes no requests, and neither a Brave result nor an echoed provider error leaks its key",
  () =>
    Effect.gen(function* deepSeekResearchTurn() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.makeTempDirectoryScoped({
        prefix: "worker-research-",
      });

      const logs: string[] = [];

      const consoleLogs = yield* Effect.acquireRelease(
        Effect.sync(() =>
          (["debug", "error", "info", "log", "warn"] as const).map((name) =>
            vi.spyOn(console, name).mockImplementation(constVoid)
          )
        ),
        (spies) =>
          Effect.sync(() => {
            for (const spy of spies) {
              spy.mockRestore();
            }
          })
      );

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
            if (
              url.searchParams.get("q") === "write rejected with echoed headers"
            ) {
              return new Response(
                `X-Subscription-Token: ${BRAVE_KEY}\nAuthorization: Bearer ${BRAVE_KEY}`,
                {
                  headers: { "X-Subscription-Token": BRAVE_KEY },
                  status: 403,
                }
              );
            }

            return Response.json({
              web: {
                results: [
                  {
                    description: "Brave snippet with [redacted]",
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
          sent.tools?.map(({ function: tool }) => tool.name).toSorted()
        ).toEqual(researchGrants);
        expect(JSON.stringify(sent)).not.toContain(BRAVE_KEY);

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

        expect(toolResults).toHaveLength(5);
        expect(JSON.stringify(toolResults)).toContain("README from raw");
        expect(JSON.stringify(toolResults)).toContain("https://github.com/a/b");
        expect(JSON.stringify(toolResults)).toContain("public web text");
        expect(JSON.stringify(toolResults)).toContain(
          "Brave snippet with [redacted]"
        );
        expect(JSON.stringify(toolResults)).toContain("BraveError");
        expect(JSON.stringify(toolResults)).not.toContain(BRAVE_KEY);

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
          tools: researchGrants,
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
            Layer.merge(
              piThinker({
                ...gatewayThinkerOptions(nodeSqliteStorageFor(dir), config),
                researchFor: (runId) => toolsFor(fetcher, runId),
              }),
              Logger.layer([
                Logger.formatSimple.pipe(Logger.map((line) => logs.push(line))),
              ])
            )
          )
        );

      expect((yield* ask()).output).toBe("four verified sources");
      expect((yield* ask()).output).toBe("four verified sources");
      expect(config.deepseekGo.fetch).toHaveBeenCalledTimes(2);
      expect(fetcher).toHaveBeenCalledTimes(7);

      const recorded = new TextDecoder().decode(
        yield* fs.readFile(`${dir}/research.sqlite`)
      );

      expect(recorded).toContain("Brave snippet with [redacted]");
      expect(recorded).toContain("BraveError");
      expect(recorded).not.toContain(BRAVE_KEY);
      expect(JSON.stringify(logs)).not.toContain(BRAVE_KEY);
      expect(
        JSON.stringify(consoleLogs.map((spy) => spy.mock.calls))
      ).not.toContain(BRAVE_KEY);
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      TestClock.withLive
    )
);

const LunaRequest = Schema.fromJsonString(
  Schema.Struct({
    input: Schema.Array(
      Schema.Struct({
        output: Schema.optionalKey(Schema.Unknown),
        type: Schema.optionalKey(Schema.String),
      })
    ),
    tools: Schema.optionalKey(
      Schema.Array(Schema.Struct({ name: Schema.String }))
    ),
  })
);

const lunaTurn = (items: readonly Schema.JsonObject[]) => {
  const events = [
    { response: { id: "resp" }, type: "response.created" },
    ...items.flatMap((item, index) => [
      { item, output_index: index, type: "response.output_item.added" },
      { item, output_index: index, type: "response.output_item.done" },
    ]),
    {
      response: {
        id: "resp",
        status: "completed",
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      },
      type: "response.completed",
    },
  ];

  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } }
  );
};

const submittedCalls = [
  { args: { query: "node release" }, name: "web_search" },
  { args: { url: PUBLIC }, name: "web_fetch" },
  { args: { kind: "repos", query: "node" }, name: "github_search" },
  { args: { repo: "nodejs/node" }, name: "github_read" },
];

const toolHungryLuna = () => {
  const bodies: string[] = [];

  // @effect-diagnostics-next-line asyncFunction:off -- The fixture implements the model provider Fetch Promise API.
  const model: NonNullable<GatewayConfig["fetch"]> = async (_input, init) => {
    const body = Schema.decodeUnknownSync(Schema.String)(init?.body);
    const { input } = Schema.decodeSync(LunaRequest)(body);

    bodies.push(body);

    return await Promise.resolve(
      lunaTurn(
        input.some(({ type }) => type === "function_call_output")
          ? [
              {
                content: [{ text: "finished", type: "output_text" }],
                id: "msg",
                type: "message",
              },
            ]
          : submittedCalls.map(({ args, name }, index) => ({
              arguments: JSON.stringify(args),
              call_id: `call_${index}`,
              id: `fc_${index}`,
              name,
              type: "function_call",
            }))
      )
    );
  };

  return {
    config: {
      apiKey: Redacted.make("cliproxy-fixture-key"),
      baseUrl: "https://cliproxy.invalid/v1",
      fetch: model,
    },
    offered: () =>
      bodies.map((body) =>
        (Schema.decodeSync(LunaRequest)(body).tools ?? []).map(
          ({ name }) => name
        )
      ),
    sent: () => bodies,
  };
};

const submittedSource = () =>
  fixture((url) => {
    switch (url.origin) {
      case "https://api.search.brave.com": {
        return Response.json({ web: { results: [] } });
      }

      case "https://api.github.com": {
        return Response.json({ items: [] });
      }

      case "https://raw.githubusercontent.com":
      case PUBLIC: {
        return new Response(DOC, { headers: { "content-type": "text/plain" } });
      }

      default: {
        return dns(url);
      }
    }
  });

it.effect(
  "a real Peons research submission gives its think all four tools and no model call its frozen record",
  () =>
    Effect.gen(function* peonsSubmission() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.makeTempDirectoryScoped({
        prefix: "worker-peons-submission-",
      });

      const luna = toolHungryLuna();
      const fetcher = submittedSource();
      const host = yield* researchHost(dir, luna.config, fetcher);
      const { docs, plan, runId } = submission;
      const report = yield* host.submit(runId, plan, docs);
      const { journal } = yield* host.read(runId);

      expect(report).toMatchObject({
        docs: { artifact: "finished" },
        status: "done",
      });
      expect(luna.offered().map((names) => names.toSorted())).toEqual([
        researchGrants,
        researchGrants,
      ]);
      expect(
        new Set(fetcher.mock.calls.map((call) => targetUrl(call).hostname))
      ).toEqual(
        new Set([
          "api.github.com",
          "api.search.brave.com",
          "cloudflare-dns.com",
          "example.com",
          "raw.githubusercontent.com",
        ])
      );
      expect(
        new Set(
          fetcher.mock.calls.map(([, init]) =>
            new Headers(init?.headers).get("x-mischief-research-run")
          )
        )
      ).toEqual(new Set([runId]));
      expect(JSON.stringify(journal)).not.toContain("researchWithheld");

      const [heading = "", record = ""] = plan.goal.split("\n");
      expect(record).toContain('"schema":"peons.frozen.v1"');

      for (const body of luna.sent()) {
        expect(body).toContain("Find the current stable Node.js release");

        for (const internal of [
          heading,
          JSON.stringify(record).slice(1, -1),
          "peons.frozen",
          "tableVersion",
        ]) {
          expect(body).not.toContain(internal);
        }
      }
    }).pipe(Effect.provide(NodeServices.layer), TestClock.withLive)
);

it.effect(
  "the same plan with a peon-input doc from another caller gets no research even when its model asks",
  () =>
    Effect.gen(function* attachedSubmission() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.makeTempDirectoryScoped({
        prefix: "worker-attached-submission-",
      });

      const luna = toolHungryLuna();
      const fetcher = submittedSource();
      const host = yield* researchHost(dir, luna.config, fetcher);
      const runId = "notes-review";

      yield* host.submit(runId, submission.plan, {
        "peon-input": "private notes",
      });

      const { journal } = yield* host.read(runId);

      expect(luna.offered().length).toBeGreaterThan(0);
      expect(luna.offered().flat()).toEqual([]);
      expect(journal).toContainEqual({
        entry: { researchWithheld: "attached-docs" },
        key: "research:work#1@0",
      });
      expect(fetcher).not.toHaveBeenCalled();
    }).pipe(Effect.provide(NodeServices.layer), TestClock.withLive)
);
