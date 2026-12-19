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

  const brave = env.MISCHIEF_BRAVE_KEY?.trim() ?? "";
  const github = env.MISCHIEF_GITHUB_READ_TOKEN?.trim() ?? "";
  const clean = (text: string) => publicText(text, [brave, github]);
  const display = (text: string) => cappedText(clean(text), false, 1024).text;
  const handlers = githubResearch(fetcher, github, clean);

  return {
    github_read: guarded(handlers.github_read),
    github_search: guarded(handlers.github_search),
    // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
    web_fetch: guarded(async ({ url }, signal) => ({
      body: { ...(await webFetch(fetcher, url, signal, clean)) },
    })),
    web_search: guarded(
      // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
      async ({ count = DEFAULT_WEB_SEARCH_COUNT, query }, signal) => {
        if (brave === "") {
          throw new ResearchFaultError(
            "web_search has no Brave key. Ask the host operator to bind MISCHIEF_BRAVE_KEY, or use another granted tool."
          );
        }

        const url = new URL(BRAVE);
        url.searchParams.set("q", query);
        url.searchParams.set("count", String(Math.min(count, 10)));

        const response = await get(fetcher, url, signal, {
          Accept: "application/json",
          "X-Subscription-Token": brave,
        });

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
