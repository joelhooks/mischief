import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { RunReportSchema } from "@mischief/core";
import { Effect, FileSystem, Path, Schema } from "effect";
import { vi } from "vitest";

import { peonResearch } from "../src/peon-research.js";

const proxy = "http://127.0.0.1:31890/research";

const fixtureUrl = "https://public.example/";

const runId = "peon-fixture";

const path = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 1 }));

const refuseDirect = (respond: (target: URL, headers: Headers) => Response) =>
  // @effect-diagnostics-next-line asyncFunction:off -- The fixture implements the Fetch Promise API.
  vi.fn<typeof fetch>(async (input, init) => {
    expect(input).toBe(proxy);
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("manual");
    expect(init?.body).toBeUndefined();
    const headers = new Headers(init?.headers);
    expect(headers.has("x-subscription-token")).toBe(false);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("cookie")).toBe(false);
    expect(headers.get("x-mischief-research-run")).toBe(runId);

    return await Promise.resolve(
      respond(new URL(headers.get("x-mischief-research-target") ?? ""), headers)
    );
  });

it.effect.prop(
  "all celld research requests use only the loopback proxy, including DNS and each public redirect",
  {
    githubKind: Schema.Literals(["issues", "repos", "code"]),
    hops: Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 })),
    queryId: path,
    redirect: Schema.Literals(["public", "private-name", "loopback", "mapped"]),
  },
  ({ githubKind, hops, queryId, redirect }) =>
    Effect.gen(function* publicRequests() {
      const publicPages: string[] = [];
      const visited = new Set<string>();

      const fetcher = refuseDirect((target, headers) => {
        visited.add(target.hostname);

        if (target.hostname === "cloudflare-dns.com") {
          expect(headers.get("x-mischief-research-provider")).toBeNull();

          return Response.json({
            Answer:
              target.searchParams.get("type") === "A"
                ? [{ data: "93.184.216.34", type: 1 }]
                : [],
            Status: 0,
          });
        }

        if (target.hostname === "api.search.brave.com") {
          expect(headers.get("x-mischief-research-provider")).toBe("brave");
          expect(target.searchParams.get("q")).toBe(`query ${queryId}`);

          return Response.json({ web: { results: [] } });
        }

        expect(headers.has("x-mischief-research-provider")).toBe(false);

        if (target.hostname === "raw.githubusercontent.com") {
          return new Response("README");
        }

        if (target.hostname === "api.github.com") {
          return Response.json({ items: [] });
        }

        expect(target.hostname).toBe("public.example");
        publicPages.push(target.pathname);

        if (publicPages.length < hops) {
          return new Response(null, {
            headers: { Location: `/hop-${publicPages.length}` },
            status: 302,
          });
        }

        if (publicPages.length === hops && redirect !== "public") {
          const destinations = {
            loopback: "https://127.0.0.1/path",
            mapped: "https://[::ffff:127.0.0.1]/path",
            "private-name": "https://resolver.ts.net/path",
          };

          return new Response(null, {
            headers: { Location: destinations[redirect] },
            status: 302,
          });
        }

        if (publicPages.length === hops) {
          return new Response(null, {
            headers: { Location: "/final" },
            status: 302,
          });
        }

        return new Response("public page", {
          headers: { "Content-Type": "text/plain" },
        });
      });

      const env = {
        get MISCHIEF_BRAVE_KEY(): string {
          throw new Error("Read celld Brave key");
        },
        get MISCHIEF_GITHUB_READ_TOKEN(): string {
          throw new Error("Read celld GitHub token");
        },
        MISCHIEF_PEON_TOOLS: "on",
        MISCHIEF_RESEARCH_PROXY_URL: proxy,
      };

      const tools = peonResearch(env, fetcher)?.(runId);

      if (tools === undefined) {
        throw new Error("Expected opted-in research");
      }

      const results = yield* Effect.promise(
        // @effect-diagnostics-next-line asyncFunction:off -- These fixtures exercise the Fetch Promise boundary.
        async (signal) =>
          await Promise.all([
            tools.github_read({ repo: `owner/repo-${queryId}` }, signal),
            tools.github_search(
              { kind: githubKind, query: `query ${queryId}` },
              signal
            ),
            tools.web_fetch({ url: fixtureUrl }, signal),
            tools.web_search({ query: `query ${queryId}` }, signal),
          ])
      );

      expect(results.map((result) => result.isError === true)).toEqual([
        false,
        githubKind === "code",
        redirect !== "public",
        false,
      ]);
      expect(publicPages).toHaveLength(hops + Number(redirect === "public"));
      expect(visited.has("raw.githubusercontent.com")).toBe(true);
      expect(visited.has("api.search.brave.com")).toBe(true);
      expect(visited.has("api.github.com")).toBe(githubKind !== "code");
      expect(visited.has("cloudflare-dns.com")).toBe(true);
    })
);

it.effect.each(["public", "private"])(
  "rechecks redirect DNS (%s) and never escalates an ordinary request to Brave",
  (resolution) =>
    Effect.gen(function* noEscalation() {
      const brave =
        "https://api.search.brave.com/res/v1/web/search?q=target&count=1";

      const visited: string[] = [];

      const fetcher = refuseDirect((target, headers) => {
        expect(headers.has("x-mischief-research-provider")).toBe(false);

        if (target.hostname === "cloudflare-dns.com") {
          const host = target.searchParams.get("name");
          const type = target.searchParams.get("type");

          const address =
            host === "api.search.brave.com" && resolution === "private"
              ? "10.0.0.1"
              : "93.184.216.34";

          visited.push(`${host}:${type}`);

          return Response.json({
            Answer: type === "A" ? [{ data: address, type: 1 }] : [],
            Status: 0,
          });
        }

        visited.push(target.href);

        if (target.href === fixtureUrl) {
          return new Response(null, {
            headers: { Location: brave },
            status: 302,
          });
        }

        expect(target.href).toBe(brave);

        return new Response(null, {
          headers: { "x-mischief-research-error": "1" },
          status: 502,
        });
      });

      const tools = peonResearch(
        { MISCHIEF_PEON_TOOLS: "on", MISCHIEF_RESEARCH_PROXY_URL: proxy },
        fetcher
      )?.(runId);

      if (tools === undefined) {
        throw new Error("Expected opted-in research");
      }

      const result = yield* Effect.promise(
        // @effect-diagnostics-next-line asyncFunction:off -- This calls the Fetch Promise boundary.
        async (signal) => await tools.web_fetch({ url: fixtureUrl }, signal)
      );

      expect(result.body).toHaveProperty("_tag", "ResearchRefused");
      expect(visited.slice(0, 5)).toEqual([
        "public.example:A",
        "public.example:AAAA",
        fixtureUrl,
        "api.search.brave.com:A",
        "api.search.brave.com:AAAA",
      ]);
      expect(visited.slice(5)).toEqual(resolution === "public" ? [brave] : []);
    })
);

it.effect(
  "admits an exact 2048-byte URL but refuses larger encoded targets before sending",
  () =>
    Effect.gen(function* boundedUrl() {
      const targets: string[] = [];

      const fetcher = refuseDirect((target) => {
        if (target.hostname === "cloudflare-dns.com") {
          return Response.json({
            Answer:
              target.searchParams.get("type") === "A"
                ? [{ data: "93.184.216.34", type: 1 }]
                : [],
            Status: 0,
          });
        }

        targets.push(target.href);

        return new Response("public fixture", {
          headers: { "content-type": "text/plain" },
        });
      });

      const tools = peonResearch(
        { MISCHIEF_PEON_TOOLS: "on", MISCHIEF_RESEARCH_PROXY_URL: proxy },
        fetcher
      )?.(runId);

      if (tools === undefined) {
        throw new Error("Expected opted-in research");
      }

      const exact = fixtureUrl.padEnd(2048, "x");

      const accepted = yield* Effect.promise(
        // @effect-diagnostics-next-line asyncFunction:off -- This calls the Fetch Promise boundary.
        async (signal) => await tools.web_fetch({ url: exact }, signal)
      );

      expect(accepted.body).toHaveProperty("text", "public fixture");
      expect(targets).toEqual([exact]);
      const prior = fetcher.mock.calls.length;

      const rejected = yield* Effect.promise(
        // @effect-diagnostics-next-line asyncFunction:off -- These fixtures exercise the Fetch Promise boundary.
        async (signal) =>
          await Promise.all([
            tools.web_fetch({ url: `${exact}x` }, signal),
            tools.web_fetch({ url: fixtureUrl + "é".repeat(400) }, signal),
            tools.web_search({ query: "é".repeat(400) }, signal),
            tools.github_search(
              { kind: "issues", query: "é".repeat(400) },
              signal
            ),
          ])
      );

      for (const result of rejected) {
        expect(result.body).toHaveProperty("_tag", "ResearchRefused");
        expect(JSON.stringify(result.body)).toContain("2048 bytes");
      }

      expect(fetcher).toHaveBeenCalledTimes(prior);
    })
);

it.effect.each([
  undefined,
  "http://127.0.0.1:31890/research?other",
  "https://other.example/research",
])(
  "refuses every celld tool without the exact configured endpoint (%s)",
  (endpoint) =>
    Effect.gen(function* unconfiguredProxy() {
      const fetcher = refuseDirect(() => {
        throw new Error("Unconfigured research tried to fetch");
      });

      const env = {
        MISCHIEF_PEON_TOOLS: "on",
        MISCHIEF_RESEARCH_TRANSPORT: "cloudflare",
      };

      const tools = peonResearch(
        endpoint === undefined
          ? env
          : { ...env, MISCHIEF_RESEARCH_PROXY_URL: endpoint },
        fetcher
      )?.(runId);

      if (tools === undefined) {
        throw new Error("Expected a configuration refusal");
      }

      const results = yield* Effect.promise(
        // @effect-diagnostics-next-line asyncFunction:off -- These fixtures exercise the Fetch Promise boundary.
        async (signal) =>
          await Promise.all([
            tools.github_read({ repo: "owner/repo" }, signal),
            tools.github_search({ kind: "code", query: "search" }, signal),
            tools.web_fetch({ url: fixtureUrl }, signal),
            tools.web_search({ query: "search" }, signal),
          ])
      );

      expect(fetcher).not.toHaveBeenCalled();

      for (const result of results) {
        expect(result.isError).toBe(true);
        expect(result.body).toHaveProperty("_tag", "ResearchRefused");
        expect(JSON.stringify(result.body)).toContain(
          "MISCHIEF_RESEARCH_PROXY_URL"
        );
      }
    })
);

it.effect("the proxy logs exactly the run ids Mischief accepts", () =>
  Effect.gen(function* runIdPattern() {
    const fs = yield* FileSystem.FileSystem;
    const files = yield* Path.Path;

    const source = yield* fs.readFileString(
      files.resolve(import.meta.dirname, "../../research-egress/proxy.py")
    );

    const { schema } = Schema.toJsonSchemaDocument(
      RunReportSchema.fields.runId
    );

    const assignments = source
      .split("\n")
      .filter((line) => line.startsWith("RUN = "));

    const [opening, pattern, closing] = assignments.join("\n").split("'");

    expect([opening, `^${pattern}$`, closing]).toEqual([
      "RUN = re.compile(r",
      schema.pattern,
      ")",
    ]);
  }).pipe(Effect.provide(NodeServices.layer))
);
