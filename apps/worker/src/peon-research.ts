import { DEFAULT_WEB_SEARCH_COUNT } from "@mischief/thinking";
import type { ResearchHandlers, ResearchResponse } from "@mischief/thinking";
import { Schema } from "effect";

import { githubResearch } from "./peon-github.js";
import {
  cappedText,
  decodeJson,
  discard,
  get,
  publicText,
  ResearchFaultError,
} from "./peon-research-http.js";
import {
  RESEARCH_PROXY_URL,
  researchProxyFetch,
} from "./peon-research-proxy.js";
import { webFetch } from "./peon-web-fetch.js";

const BRAVE = "https://api.search.brave.com/res/v1/web/search";

const BraveResult = Schema.Struct({
  web: Schema.optionalKey(
    Schema.Struct({
      results: Schema.Array(
        Schema.Struct({
          description: Schema.String,
          title: Schema.String,
          url: Schema.String,
        })
      ),
    })
  ),
});

const ResearchRefused = Schema.TaggedStruct("ResearchRefused", {
  message: Schema.String,
});

const BraveError = Schema.TaggedStruct("BraveError", {
  message: Schema.String,
  status: Schema.Int,
});

interface ResearchEnv {
  readonly MISCHIEF_PEON_TOOLS?: string;
  readonly MISCHIEF_BRAVE_KEY?: string;
  readonly MISCHIEF_GITHUB_READ_TOKEN?: string;
  readonly MISCHIEF_RESEARCH_PROXY_URL?: string;
  readonly MISCHIEF_RESEARCH_TRANSPORT?: string;
}

const guarded =
  <A>(run: (input: A, signal: AbortSignal) => Promise<ResearchResponse>) =>
  // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
  async (input: A, signal: AbortSignal): Promise<ResearchResponse> => {
    try {
      return await run(input, signal);
    } catch (error) {
      if (error instanceof ResearchFaultError) {
        return {
          body: ResearchRefused.make({ message: error.message }),
          isError: true,
        };
      }

      throw error;
    }
  };

export const peonResearch = (
  env: ResearchEnv,
  fetcher: typeof fetch = globalThis.fetch
): ResearchHandlers | undefined => {
  if (env.MISCHIEF_PEON_TOOLS !== "on") {
    return undefined;
  }

  const endpoint = env.MISCHIEF_RESEARCH_PROXY_URL;

  const direct =
    endpoint === undefined && env.MISCHIEF_RESEARCH_TRANSPORT === "cloudflare";

  const brave = direct ? (env.MISCHIEF_BRAVE_KEY?.trim() ?? "") : "";
  const github = direct ? (env.MISCHIEF_GITHUB_READ_TOKEN?.trim() ?? "") : "";
  const sourceFetch = direct ? fetcher : researchProxyFetch(fetcher);

  const searchFetch = direct ? fetcher : researchProxyFetch(fetcher, true);

  const clean = (text: string) => publicText(text, [brave, github]);
  const display = (text: string) => cappedText(clean(text), false, 1024).text;
  const handlers = githubResearch(sourceFetch, github, clean);

  if (!direct && endpoint !== RESEARCH_PROXY_URL) {
    const unconfigured = guarded(() => {
      throw new ResearchFaultError(
        "Celld research requires its fixed loopback proxy. Set MISCHIEF_RESEARCH_PROXY_URL after the host operator proves the proxy, or disable MISCHIEF_PEON_TOOLS."
      );
    });

    return {
      github_read: unconfigured,
      github_search: unconfigured,
      web_fetch: unconfigured,
      web_search: unconfigured,
    };
  }

  return {
    github_read: guarded(handlers.github_read),
    github_search: guarded(handlers.github_search),
    // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
    web_fetch: guarded(async ({ url }, signal) => ({
      body: { ...(await webFetch(sourceFetch, url, signal, clean)) },
    })),
    web_search: guarded(
      // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
      async ({ count = DEFAULT_WEB_SEARCH_COUNT, query }, signal) => {
        if (direct && brave === "") {
          throw new ResearchFaultError(
            "web_search has no Brave key. Ask the host operator to bind MISCHIEF_BRAVE_KEY, or use another granted tool."
          );
        }

        const url = new URL(BRAVE);
        url.searchParams.set("q", query);
        url.searchParams.set("count", String(Math.min(count, 10)));

        const headers = new Headers({ Accept: "application/json" });

        if (direct) {
          headers.set("X-Subscription-Token", brave);
        }

        const response = await get(searchFetch, url, signal, headers);

        if (!response.ok) {
          discard(response);

          return {
            body: BraveError.make({
              message:
                "Brave did not return search results. Check the key or quota, or try another public source.",
              status: response.status,
            }),
            isError: true,
          };
        }

        const { web } = await decodeJson(BraveResult, response);

        return {
          body: {
            results: (web?.results ?? [])
              .slice(0, count)
              .map(({ description, title, url: resultUrl }) => ({
                snippet: display(description),
                title: display(title),
                url: display(resultUrl),
              })),
          },
        };
      }
    ),
  };
};
