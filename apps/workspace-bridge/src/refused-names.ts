const KNOWN_NAMES = new Set([
  "__proto__",
  "anthropic-beta",
  "anthropic-version",
  "background",
  "cache_control",
  "container",
  "content",
  "fallbacks",
  "file_id",
  "file_url",
  "image_url",
  "input",
  "mcp_servers",
  "messages",
  "openai-beta",
  "output",
  "service_tier",
  "source",
  "speed",
  "stop_sequences",
  "system",
  "tool",
  "tool_choice",
  "tools",
  "top_k",
  "top_p",
  "type",
  "url",
  "x-api-key",
]);

const readable = (name: string) => (KNOWN_NAMES.has(name) ? name : "*");

export const contentField = (path: string) =>
  path
    .slice(0, 256)
    .replaceAll(/[^.[\]]+/gu, (part) =>
      /^\d{1,7}$/u.test(part) ? part : readable(part)
    );

export const unsupportedNames = (
  sent: readonly string[],
  supported: ReadonlySet<string>
) => {
  const names = new Set(
    sent.flatMap((name) => (supported.has(name) ? [] : [readable(name)]))
  );

  return names.size === 0 ? "none" : [...names].join(", ");
};
