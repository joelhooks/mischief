import { Schema } from "effect";

import {
  cappedText,
  checkResearchUrlSize,
  decodeJson,
  discard,
  get,
  readText,
  ResearchFaultError,
} from "./peon-research-http.js";

const DNS = "https://cloudflare-dns.com/dns-query";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const MAX_REDIRECTS = 5;

const PRIVATE_SUFFIXES = [
  "localhost",
  "ts.net",
  "internal",
  "local",
  "lan",
  "home.arpa",
  "onion",
];

const DNS_LABELS =
  /^(?:[\da-z](?:[\da-z-]{0,61}[\da-z])?\.)+[a-z](?:[\da-z-]{0,61}[\da-z])?$/iu;

const publicHost = (host: string) => {
  const canonical = host.toLowerCase().replace(/\.$/u, "");

  return (
    canonical.length <= 253 &&
    DNS_LABELS.test(canonical) &&
    !PRIVATE_SUFFIXES.some(
      (suffix) => canonical === suffix || canonical.endsWith(`.${suffix}`)
    )
  );
};

const publicUrl = (input: string, base?: URL) => {
  checkResearchUrlSize(input);

  if (URL.canParse(input, base?.href)) {
    const url = new URL(input, base?.href);

    if (
      url.protocol === "https:" &&
      url.port === "" &&
      !url.username &&
      !url.password &&
      publicHost(url.hostname)
    ) {
      url.hash = "";
      checkResearchUrlSize(url.href);

      return url;
    }
  }

  throw new ResearchFaultError(
    "web_fetch accepts only public HTTPS hostnames on port 443, without URL credentials. Private hosts and IP literals are refused at every redirect."
  );
};

const blockedIpv4Prefixes = new Set([0, 10, 127]);

const publicIpv4 = (data: string) => {
  const parts = data.split(".").map(Number);
  const [first = 0, second = 0] = parts;

  return (
    /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(data) &&
    parts.every((part) => part <= 255) &&
    !blockedIpv4Prefixes.has(first) &&
    first < 224 &&
    !(first === 100 && second >= 64 && second <= 127) &&
    !(first === 169 && second === 254) &&
    !(first === 172 && second >= 16 && second <= 31) &&
    !(first === 192 && second === 168) &&
    !(first === 198 && (second === 18 || second === 19))
  );
};

const publicIpv6 = (data: string) => {
  const url = URL.parse(`https://[${data}]/`);

  return (
    url !== null &&
    /^\[[23][\da-f]{3}:/iu.test(url.hostname) &&
    !/^\[(?:2001:(?:[:]|db8:)|2002:)/iu.test(url.hostname)
  );
};

const DnsAnswer = Schema.Struct({
  Answer: Schema.optionalKey(
    Schema.Array(Schema.Struct({ data: Schema.String, type: Schema.Int }))
  ),
  Status: Schema.Int,
});

// @effect-diagnostics-next-line asyncFunction:off -- DNS resolution calls the Worker fetch and stream APIs.
const publicResolution = async (
  fetcher: typeof fetch,
  hostname: string,
  signal: AbortSignal
) => {
  const lookups = await Promise.all(
    // @effect-diagnostics-next-line asyncFunction:off -- Resolve A and AAAA over the Worker fetch Promise boundary.
    ["A", "AAAA"].map(async (kind) => {
      const url = new URL(DNS);
      url.searchParams.set("name", hostname);
      url.searchParams.set("type", kind);

      const response = await get(fetcher, url, signal, {
        Accept: "application/dns-json",
      });

      if (!response.ok) {
        discard(response);

        throw new ResearchFaultError(
          "Public DNS resolution is unavailable. Try another public source."
        );
      }

      return await decodeJson(DnsAnswer, response, 32 * 1024);
    })
  );

  const records = lookups.flatMap(({ Answer }) => Answer ?? []);
  const addresses = records.filter(({ type }) => type === 1 || type === 28);

  if (
    lookups.some(({ Status }) => Status !== 0) ||
    addresses.length === 0 ||
    records.some(({ type, data }) => type === 5 && !publicHost(data)) ||
    addresses.some(
      ({ type, data }) => !(type === 1 ? publicIpv4(data) : publicIpv6(data))
    )
  ) {
    throw new ResearchFaultError(
      "The hostname did not resolve exclusively to public addresses. Use a publicly resolvable HTTPS source."
    );
  }
};

const entities = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

const decodeEntity = (whole: string, entity: string) => {
  if (!entity.startsWith("#")) {
    return entities.get(entity.toLowerCase()) ?? whole;
  }

  const body = entity.slice(1).toLowerCase();

  const point = body.startsWith("x")
    ? Number.parseInt(body.slice(1), 16)
    : Number(body);

  return point > 0 && point <= 0x10_ff_ff ? String.fromCodePoint(point) : "�";
};

const rawTextElements = new Set(["script", "style", "noscript"]);

const hiddenContainers = new Set(["head", "svg", "template"]);

const MAX_HIDDEN_DEPTH = 256;

const tagEnd = (html: string, start: number) => {
  const remainder = /(?:[^>"']|"[^"]*"|'[^']*')*>/uy;
  remainder.lastIndex = start;

  return remainder.test(html) ? remainder.lastIndex : html.length;
};

const selfCloses = (html: string, start: number, end: number) => {
  if (!html.endsWith("/>", end)) {
    return false;
  }

  const attribute =
    /\s+|\/(?!>)|[^\s/>=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?|=/uy;

  attribute.lastIndex = start;

  const slash = end - 2;

  while (attribute.lastIndex < slash) {
    if (!attribute.test(html)) {
      return false;
    }
  }

  return attribute.lastIndex === slash;
};

const rawTextEnd = (html: string, name: string, start: number) => {
  const closing = new RegExp(`</${name}(?=[\\s/>])`, "giu");
  closing.lastIndex = start;

  return closing.test(html) ? tagEnd(html, closing.lastIndex) : html.length;
};

const skipRawText = (
  html: string,
  name: string,
  start: number,
  end: number,
  hidden: readonly string[]
) =>
  hidden.includes("svg") && selfCloses(html, start, end)
    ? end
    : rawTextEnd(html, name, end);

const closeHidden = (hidden: string[], name: string) => {
  if (!hiddenContainers.has(name)) {
    return;
  }

  const index = hidden.lastIndexOf(name);

  if (index !== -1) {
    hidden.length = index;
  }
};

const nonTagEnd = (html: string, start: number, text: string[] | undefined) => {
  if (html.startsWith("<!", start)) {
    return tagEnd(html, start + 2);
  }

  text?.push("<");

  return start + 1;
};

const htmlText = (html: string) => {
  const tag = /<(?<close>\/?)(?<name>[a-z][\w:-]*)(?=[\s/>])/iuy;
  const hidden: string[] = [];
  const output: string[] = [];
  let offset = 0;
  let truncated = false;

  while (offset < html.length) {
    const next = html.indexOf("<", offset);
    const end = next === -1 ? html.length : next;

    if (hidden.length === 0) {
      output.push(html.slice(offset, end));
    }

    if (next === -1) {
      break;
    }

    if (html.startsWith("<!--", next)) {
      const closing = html.indexOf("-->", next + 4);
      offset = closing === -1 ? html.length : closing + 3;
      output.push(" ");
      continue;
    }

    tag.lastIndex = next;
    const match = tag.exec(html);
    const name = match?.groups?.name?.toLowerCase();

    if (name === undefined) {
      offset = nonTagEnd(html, next, hidden.length === 0 ? output : undefined);
      continue;
    }

    offset = tagEnd(html, tag.lastIndex);
    output.push(" ");

    if (match?.groups?.close === "/") {
      closeHidden(hidden, name);
    } else if (rawTextElements.has(name)) {
      offset = skipRawText(html, name, tag.lastIndex, offset, hidden);
    } else if (
      hiddenContainers.has(name) &&
      !selfCloses(html, tag.lastIndex, offset)
    ) {
      if (hidden.length === MAX_HIDDEN_DEPTH) {
        truncated = true;
        break;
      }

      hidden.push(name);
    }
  }

  const text = output
    .join("")
    .replaceAll(
      /&(?<entity>amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/giu,
      decodeEntity
    )
    .replaceAll(/\s+/gu, " ")
    .trim();

  return { text, truncated };
};

interface FetchedPage {
  readonly status: number;
  readonly text: string;
  readonly truncated: boolean;
  readonly url: string;
}

// @effect-diagnostics-next-line asyncFunction:off -- Each redirect must await DNS and Fetch before advancing.
const fetchPublic = async (
  fetcher: typeof fetch,
  url: URL,
  signal: AbortSignal,
  clean: (text: string) => string,
  redirectsLeft: number
): Promise<FetchedPage> => {
  await publicResolution(fetcher, url.hostname, signal);

  const response = await get(fetcher, url, signal);

  if (REDIRECTS.has(response.status)) {
    discard(response);

    const next = response.headers.get("location");

    if (next === null || redirectsLeft === 0) {
      throw new ResearchFaultError(
        "web_fetch stopped at a missing Location header or after five redirects. Fetch a public final URL directly."
      );
    }

    return await fetchPublic(
      fetcher,
      publicUrl(next, url),
      signal,
      clean,
      redirectsLeft - 1
    );
  }

  const final = { status: response.status, url: clean(url.href) };

  const media =
    (response.headers.get("content-type") ?? "")
      .toLowerCase()
      .split(";", 1)[0] ?? "";

  if (
    !response.ok ||
    !(
      media.startsWith("text/") ||
      ["application/xhtml+xml", "application/json", "application/xml"].includes(
        media
      )
    )
  ) {
    discard(response);

    return { ...final, text: "", truncated: false };
  }

  const { text, truncated } = await readText(response);

  const extracted =
    media === "text/html" || media === "application/xhtml+xml"
      ? htmlText(text)
      : { text, truncated: false };

  return {
    ...final,
    ...cappedText(clean(extracted.text), truncated || extracted.truncated),
  };
};

// @effect-diagnostics-next-line asyncFunction:off -- The Worker fetch and stream APIs return Promises.
export const webFetch = async (
  fetcher: typeof fetch,
  input: string,
  signal: AbortSignal,
  clean: (text: string) => string
) => await fetchPublic(fetcher, publicUrl(input), signal, clean, MAX_REDIRECTS);
