import {
  checkResearchUrlSize,
  ResearchFaultError,
} from "./peon-research-http.js";

export const RESEARCH_PROXY_URL = "http://127.0.0.1:31890/research";

export const researchProxyFetch =
  (fetcher: typeof fetch, runId: string, brave = false): typeof fetch =>
  // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch API returns a Promise.
  async (input, init) => {
    if (!(input instanceof URL) || init?.method !== "GET") {
      throw new ResearchFaultError(
        "The research proxy accepts only URL GET requests."
      );
    }

    const target = input.href;

    checkResearchUrlSize(target);

    const accept = new Headers(init.headers).get("accept");

    const headers = new Headers({
      "x-mischief-research-run": runId,
      "x-mischief-research-target": target,
    });

    if (accept !== null) {
      headers.set("accept", accept);
    }

    if (brave) {
      headers.set("x-mischief-research-provider", "brave");
    }

    const request = {
      credentials: "omit",
      headers,
      method: "GET",
      redirect: "manual",
      signal: init.signal ?? null,
    } as const;

    const response = await fetcher(RESEARCH_PROXY_URL, request);

    if (response.headers.has("x-mischief-research-error")) {
      throw new ResearchFaultError(
        "The research proxy refused the destination, timed out, or is not configured. Try a public HTTPS source or ask the host operator to check the proxy."
      );
    }

    return response;
  };
