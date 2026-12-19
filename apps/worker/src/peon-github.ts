import type { ResearchHandlers, ResearchResponse } from "@mischief/thinking";
import { DateTime, Option, Schema } from "effect";

import {
  cappedText,
  decodeJson,
  discard,
  get,
  readText,
  ResearchFaultError,
} from "./peon-research-http.js";

const API = "https://api.github.com";

const RAW = "https://raw.githubusercontent.com";

const PAGE_SIZE = 10;

const GitHubEntry = Schema.Struct({
  html_url: Schema.NullOr(Schema.String),
  name: Schema.String,
  path: Schema.String,
  type: Schema.String,
});

const GitHubFile = Schema.Struct({
  ...GitHubEntry.fields,
  content: Schema.optionalKey(Schema.String),
  encoding: Schema.optionalKey(Schema.String),
});

const GitHubContent = Schema.Union([GitHubFile, Schema.Array(GitHubEntry)]);

const GitHubRepo = Schema.Struct({
  private: Schema.Literal(false),
  visibility: Schema.Literal("public"),
});

const GitHubCommit = Schema.Struct({
  sha: Schema.String.check(Schema.isPattern(/^[\da-f]{40}$/iu)),
});

const SearchResults = Schema.Struct({ items: Schema.Array(Schema.Unknown) });

const SearchItem = Schema.Struct({
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  full_name: Schema.optionalKey(Schema.String),
  html_url: Schema.String,
  path: Schema.optionalKey(Schema.String),
  private: Schema.optionalKey(Schema.Boolean),
  repository: Schema.optionalKey(
    Schema.Struct({ private: Schema.Boolean, full_name: Schema.String })
  ),
  repository_url: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
});

const pathOf = (value: string) => {
  const parts = value.split("/");

  if (
    parts.some(
      (part) =>
        part === "" || part === "." || part === ".." || part.includes("\\")
    )
  ) {
    throw new ResearchFaultError(
      "Use a repository-relative GitHub path or ref without dot segments, empty components, or backslashes."
    );
  }

  return parts.map(encodeURIComponent).join("/");
};

const RateLimited = Schema.TaggedStruct("RateLimited", {
  authenticated: Schema.Boolean,
  message: Schema.String,
  resetAt: Schema.optionalKey(Schema.String),
  retryAfterSeconds: Schema.optionalKey(Schema.Int),
});

const GitHubErrorMessage = Schema.fromJsonString(
  Schema.Struct({ message: Schema.String })
);

const decodeGitHubErrorMessage = Schema.decodeOption(GitHubErrorMessage);

const ERROR_BODY_LIMIT = 8 * 1024;

const GitHubError = Schema.TaggedStruct("GitHubError", {
  authenticated: Schema.Boolean,
  message: Schema.String,
  status: Schema.Int,
});

const needsToken = (): ResearchResponse => ({
  body: GitHubError.make({
    authenticated: false,
    message:
      "GitHub code search needs a GitHub token. Search public repositories or issues, or ask the operator to bind MISCHIEF_GITHUB_READ_TOKEN.",
    status: 401,
  }),
  isError: true,
});

const resetTimeOf = (reset: string | null, retry: string | null) => {
  if (reset !== null && /^\d{1,12}$/u.test(reset)) {
    return DateTime.make(Number(reset) * 1000);
  }

  return retry !== null && !/^\d+$/u.test(retry)
    ? DateTime.make(retry)
    : Option.none();
};

const rateLimit = (
  headers: Headers,
  authenticated: boolean,
  primaryQuotaUsed: boolean
): ResearchResponse => {
  const reset = primaryQuotaUsed ? headers.get("x-ratelimit-reset") : null;
  const retry = headers.get("retry-after");

  const resetAt = Option.map(resetTimeOf(reset, retry), (time) =>
    DateTime.formatIso(time)
  );

  const base = {
    authenticated,
    message:
      "GitHub limited this request. Wait before retrying, or use another public source.",
  };

  const timed = Option.isSome(resetAt)
    ? { ...base, resetAt: resetAt.value }
    : base;

  const fields =
    retry !== null && /^\d{1,8}$/u.test(retry)
      ? { ...timed, retryAfterSeconds: Number(retry) }
      : timed;

  return { body: RateLimited.make(fields), isError: true };
};

// @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
const isSecondaryLimit = async (response: Response) => {
  const { text, truncated } = await readText(response, ERROR_BODY_LIMIT);

  if (truncated) {
    return false;
  }

  const decoded = decodeGitHubErrorMessage(text);

  return Option.exists(decoded, ({ message }) =>
    /\b(?:secondary rate limit|abuse)\b/iu.test(message)
  );
};

// @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
const githubError = async (
  response: Response,
  authenticated: boolean
): Promise<ResearchResponse> => {
  const { headers, status } = response;
  const primaryQuotaUsed = headers.get("x-ratelimit-remaining") === "0";

  if (
    status === 429 ||
    (status === 403 && (primaryQuotaUsed || headers.has("retry-after")))
  ) {
    discard(response);

    return rateLimit(headers, authenticated, primaryQuotaUsed);
  }

  if (status === 403) {
    if (await isSecondaryLimit(response)) {
      return rateLimit(headers, authenticated, false);
    }
  } else {
    discard(response);
  }

  return {
    body: GitHubError.make({
      authenticated,
      message:
        "GitHub did not return public data. Check the owner/repo, path, ref or search syntax and retry without private repositories.",
      status: response.status,
    }),
    isError: true,
  };
};

export const githubResearch = (
  fetcher: typeof fetch,
  token: string,
  clean: (text: string) => string
): Pick<ResearchHandlers, "github_read" | "github_search"> => {
  const authenticated = token !== "";

  // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
  const apiGet = async (
    url: URL,
    signal: AbortSignal,
    withToken = authenticated
  ) => {
    const headers = new Headers({
      Accept: "application/vnd.github+json",
      "User-Agent": "Mischief-Research",
    });

    if (withToken) {
      headers.set("Authorization", `Bearer ${token}`);
    }

    return await get(fetcher, url, signal, headers);
  };

  // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
  const publicRepo = async (repo: string, signal: AbortSignal) => {
    const response = await apiGet(
      new URL(`/repos/${pathOf(repo)}`, API),
      signal,
      false
    );

    if (!response.ok) {
      return await githubError(response, false);
    }

    await decodeJson(GitHubRepo, response);

    return null;
  };

  const display = (value: string) => cappedText(clean(value), false, 512).text;

  // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
  const readRaw = async (
    repo: string,
    path: string,
    ref: string | undefined,
    signal: AbortSignal
  ): Promise<ResearchResponse | undefined> => {
    const url = new URL(
      `/${pathOf(repo)}/${pathOf(ref ?? "HEAD")}/${pathOf(path)}`,
      RAW
    );

    const response = await get(fetcher, url, signal);

    if (response.status === 404) {
      discard(response);

      return undefined;
    }

    if (!response.ok) {
      return await githubError(response, false);
    }

    const { text, truncated } = await readText(response);

    return {
      body: {
        authenticated: false,
        kind: "file",
        path: clean(path),
        url: clean(url.href),
        ...cappedText(clean(text), truncated),
      },
    };
  };

  // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
  const pinRawRef = async (
    repo: string,
    ref: string | undefined,
    signal: AbortSignal
  ): Promise<
    { resolved: string | undefined } | { error: ResearchResponse }
  > => {
    if (authenticated || ref?.includes("/") !== true) {
      return { resolved: ref };
    }

    pathOf(ref);

    const commit = await apiGet(
      new URL(`/repos/${pathOf(repo)}/commits/${encodeURIComponent(ref)}`, API),
      signal,
      false
    );

    if (!commit.ok) {
      return { error: await githubError(commit, false) };
    }

    const { sha } = await decodeJson(GitHubCommit, commit);

    return { resolved: sha };
  };

  return {
    // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
    github_read: async ({ path, ref, repo }, signal) => {
      const isReadme = path === undefined || path === "";
      const endpoint = isReadme ? "readme" : `contents/${pathOf(path)}`;
      const pinned = await pinRawRef(repo, ref, signal);

      if ("error" in pinned) {
        return pinned.error;
      }

      const { resolved } = pinned;

      if (authenticated) {
        const problem = await publicRepo(repo, signal);

        if (problem !== null) {
          return problem;
        }
      } else {
        const raw = await readRaw(
          repo,
          isReadme ? "README.md" : path,
          resolved,
          signal
        );

        if (raw !== undefined) {
          return raw;
        }
      }

      const url = new URL(`/repos/${pathOf(repo)}/${endpoint}`, API);

      if (resolved !== undefined) {
        pathOf(resolved);
        url.searchParams.set("ref", resolved);
      }

      const response = await apiGet(url, signal);

      if (!response.ok) {
        return await githubError(response, authenticated);
      }

      const content = await decodeJson(GitHubContent, response);

      if (!("type" in content)) {
        return {
          body: {
            authenticated,
            entries: content.slice(0, 20).map((item) => ({
              name: display(item.name),
              path: display(item.path),
              type: display(item.type),
              url: item.html_url === null ? null : display(item.html_url),
            })),
            kind: "directory",
            path: clean(path ?? ""),
            truncated: content.length > 20,
          },
        };
      }

      if (!authenticated) {
        return (
          (await readRaw(repo, content.path, resolved, signal)) ?? {
            body: GitHubError.make({
              authenticated,
              message:
                "The public file was not available on GitHub's raw content host. Check the path or try a pinned ref.",
              status: 404,
            }),
            isError: true,
          }
        );
      }

      if (
        content.type !== "file" ||
        content.content === undefined ||
        content.encoding !== "base64"
      ) {
        throw new ResearchFaultError(
          "GitHub did not return an inline file. Request a smaller regular text file or try without authentication."
        );
      }

      const decoded = Schema.decodeOption(Schema.Uint8ArrayFromBase64)(
        content.content.replaceAll(/\s+/gu, "")
      );

      if (Option.isNone(decoded)) {
        throw new ResearchFaultError(
          "GitHub returned an invalid file encoding. Try the public raw URL instead."
        );
      }

      return {
        body: {
          authenticated,
          kind: "file",
          path: display(content.path),
          url: content.html_url === null ? null : display(content.html_url),
          ...cappedText(clean(new TextDecoder().decode(decoded.value)), false),
        },
      };
    },
    // @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
    github_search: async ({ kind, query }, signal) => {
      if (kind === "code" && !authenticated) {
        return needsToken();
      }

      const url = new URL(
        `/search/${kind === "repos" ? "repositories" : kind}`,
        API
      );

      url.searchParams.set("q", `${query} is:public`);
      url.searchParams.set("per_page", String(PAGE_SIZE));
      const response = await apiGet(url, signal);

      if (!response.ok) {
        return await githubError(response, authenticated);
      }

      const { items } = await decodeJson(SearchResults, response);
      const decodeItem = Schema.decodeUnknownSync(SearchItem);
      const page = items.slice(0, PAGE_SIZE).map((item) => decodeItem(item));

      const verified = await Promise.all(
        // @effect-diagnostics-next-line asyncFunction:off -- Public repository checks are independent Fetch promises.
        page.map(async (item) => {
          if (kind === "repos") {
            return item.private === false ? item : null;
          }

          if (kind === "code") {
            return item.repository?.private === false ? item : null;
          }

          if (!authenticated) {
            return item;
          }

          const repo =
            /^https:\/\/api\.github\.com\/repos\/(?<repo>[\da-z-]+\/[\da-z_.-]+)$/iu.exec(
              item.repository_url ?? ""
            )?.groups?.repo;

          return repo !== undefined && (await publicRepo(repo, signal)) === null
            ? item
            : null;
        })
      );

      const results = verified.flatMap((item) =>
        item === null
          ? []
          : [
              {
                title: display(
                  item.title ?? item.path ?? item.full_name ?? "GitHub result"
                ),
                url: display(item.html_url),
                snippet: display(
                  item.description ?? item.repository?.full_name ?? ""
                ),
              },
            ]
      );

      return { body: { authenticated, kind, results } };
    },
  };
};
