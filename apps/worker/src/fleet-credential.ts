import { Array as Arr, Option, Predicate, Schema } from "effect";

const SecretKind = Schema.Literals([
  "openssh-private-key",
  "pem-private-key",
  "jwk-private-key",
  "openai-style-key",
  "github-token",
  "slack-token",
  "slack-webhook",
  "aws-access-key",
  "stripe-live-key",
  "labelled-secret",
]);

type SecretKindValue = typeof SecretKind.Type;

interface Detector {
  readonly kind: SecretKindValue;
  readonly matches: (text: string) => boolean;
}

const LEFT = String.raw`(?<![A-Za-z0-9_-])`;

const RIGHT = String.raw`(?![A-Za-z0-9_-])`;

const KEY_BODY = String.raw`(?=\s)(?:\s*[A-Za-z-]+:[^\n]*\n)*(?:\s*[A-Za-z0-9+/=]){64,}\s*`;

const pattern = (kind: SecretKindValue, source: RegExp): Detector => ({
  kind,
  matches: (text) => source.test(text),
});

const LABEL_VALUE =
  /(?:^|[^A-Za-z0-9])(?:[A-Za-z0-9]*[_-])?(?:token|password|passwd|passphrase|secret|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?(?<value>[A-Za-z0-9+/=_.~-]+)/giu;

const IDENTIFIER_FORMS: readonly RegExp[] = [
  /^[0-9a-f]+$/iu,
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu,
  /^eyJ[A-Za-z0-9_-]+={0,2}$/u,
];

const identifierLike = (value: string) =>
  IDENTIFIER_FORMS.some((form) => form.test(value));

const shannon = (value: string) => {
  const counts = new Map<string, number>();

  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }

  let bits = 0;

  for (const count of counts.values()) {
    const share = count / value.length;
    bits -= share * Math.log2(share);
  }

  return bits;
};

const ENTROPY_FLOOR = 3.5;

const highEntropy = (value: string) =>
  value.length >= 20 &&
  /[0-9]/u.test(value) &&
  /[A-Za-z]/u.test(value) &&
  shannon(value) >= ENTROPY_FLOOR;

const labelled = (text: string) =>
  Arr.some([...text.matchAll(LABEL_VALUE)], (found) => {
    const value = found.groups?.value ?? "";

    return highEntropy(value) && !identifierLike(value);
  });

const SK_KEY = new RegExp(
  String.raw`${LEFT}sk-(?<tail>[A-Za-z0-9_-]{20,})${RIGHT}`,
  "gu"
);

const SK_PREFIX = /^or-v\d+-(?<rest>[A-Za-z0-9_-]+)$/u;

const mixedCase = (tail: string) =>
  /[a-z]/u.test(tail) && /[A-Z]/u.test(tail) && /[0-9]/u.test(tail);

const skKey = (text: string) =>
  Arr.some([...text.matchAll(SK_KEY)], (found) => {
    const tail = found.groups?.tail ?? "";
    const rest = SK_PREFIX.exec(tail)?.groups?.rest;

    return rest === undefined ? mixedCase(tail) : highEntropy(rest);
  });

const JWK_OBJECT = /\{[^{}]*\}/gu;

const JWK_KTY = /\\?"kty\\?"\s*:/u;

const JWK_D = /\\?"d\\?"\s*:\s*\\?"[A-Za-z0-9_-]{16,}\\?"/u;

const jwkPrivate = (text: string) =>
  Arr.some(
    [...text.matchAll(JWK_OBJECT)],
    ([object]) => JWK_KTY.test(object) && JWK_D.test(object)
  );

const ARMOR = "-".repeat(5);

const PRIVATE_KEY = ["PRIVATE", "KEY"].join(" ");

const DETECTORS: readonly Detector[] = [
  pattern(
    "openssh-private-key",
    new RegExp(
      String.raw`${ARMOR}BEGIN OPENSSH ${PRIVATE_KEY}${ARMOR}${KEY_BODY}${ARMOR}END OPENSSH ${PRIVATE_KEY}${ARMOR}`,
      "u"
    )
  ),
  pattern(
    "pem-private-key",
    new RegExp(
      String.raw`${ARMOR}BEGIN (?!OPENSSH )(?<label>(?:[A-Z0-9]+ )*${PRIVATE_KEY}(?: BLOCK)?)${ARMOR}${KEY_BODY}${ARMOR}END \k<label>${ARMOR}`,
      "u"
    )
  ),
  { kind: "jwk-private-key", matches: jwkPrivate },
  { kind: "openai-style-key", matches: skKey },
  pattern(
    "github-token",
    new RegExp(
      String.raw`${LEFT}(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})${RIGHT}`,
      "u"
    )
  ),
  pattern(
    "slack-token",
    new RegExp(String.raw`${LEFT}xox[abp]-[0-9]{6,}-[A-Za-z0-9-]{10,}`, "u")
  ),
  pattern(
    "slack-webhook",
    /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/T[A-Z0-9]{6,}\/[A-Za-z0-9/_-]{16,}/u
  ),
  pattern(
    "aws-access-key",
    /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/u
  ),
  pattern(
    "stripe-live-key",
    new RegExp(String.raw`${LEFT}(?:sk|rk)_live_[A-Za-z0-9]{16,}`, "u")
  ),
  { kind: "labelled-secret", matches: labelled },
];

const jsonStrings = (value: Schema.Json): readonly string[] => {
  if (Predicate.isString(value)) {
    return [value];
  }

  if (Array.isArray(value)) {
    return value.flatMap(jsonStrings);
  }

  if (
    Predicate.isNull(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBoolean(value)
  ) {
    return [];
  }

  return Object.entries(value).flatMap(([key, entry]) => [
    key,
    ...jsonStrings(entry),
  ]);
};

const isPrivateJwk = Schema.is(
  Schema.Union([
    Schema.Struct({
      d: Schema.String,
      e: Schema.String,
      kty: Schema.Literal("RSA"),
      n: Schema.String,
    }),
    Schema.Struct({
      crv: Schema.String,
      d: Schema.String,
      kty: Schema.Literals(["EC", "OKP"]),
      x: Schema.String,
    }),
    Schema.Struct({ k: Schema.String, kty: Schema.Literal("oct") }),
  ])
);

const containsPrivateJwk = (value: Schema.Json): boolean => {
  if (Array.isArray(value)) {
    return value.some(containsPrivateJwk);
  }

  if (
    Predicate.isNull(value) ||
    Predicate.isString(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBoolean(value)
  ) {
    return false;
  }

  return isPrivateJwk(value) || Object.values(value).some(containsPrivateJwk);
};

const decodeJsonText = Schema.decodeOption(Schema.fromJsonString(Schema.Json));

const MAX_SPAN = 262_144;

const MAX_DEPTH = 128;

const MAX_SUBMISSION_SCAN = 1_048_576;

const SCAN_LIMIT = "limit";

const quotedEnd = (text: string, start: number, stop: number) => {
  let cursor = start;

  while (cursor < stop) {
    const char = text[cursor];

    if (char === '"') {
      return cursor;
    }

    cursor += char === "\\" ? 2 : 1;
  }

  return stop;
};

const objectEnd = (text: string, start: number, stop: number) => {
  let depth = 1;

  for (let cursor = start + 1; cursor < stop; cursor += 1) {
    const char = text[cursor];

    if (char === '"') {
      cursor = quotedEnd(text, cursor + 1, stop);
    } else if (char === "{" || char === "[") {
      depth += 1;

      if (depth > MAX_DEPTH) {
        return SCAN_LIMIT;
      }
    } else if (char === "}" || char === "]") {
      depth -= 1;

      if (depth === 0) {
        return cursor + 1;
      }
    }
  }

  return stop < text.length ? SCAN_LIMIT : null;
};

const scanPrivateJwkText = (text: string, budget: { remaining: number }) => {
  for (const { index } of text.matchAll(/\{\s*"/gu)) {
    const stop = Math.min(
      text.length,
      index + MAX_SPAN,
      index + budget.remaining
    );

    const end = objectEnd(text, index, stop);

    if (end === SCAN_LIMIT) {
      return SCAN_LIMIT;
    }

    budget.remaining -= (end ?? stop) - index;

    if (
      end !== null &&
      Option.exists(decodeJsonText(text.slice(index, end)), containsPrivateJwk)
    ) {
      return "found";
    }
  }

  return "clean";
};

const recordText = (record: Schema.Json) => [
  JSON.stringify(record),
  ...jsonStrings(record),
];

const SubmissionJson = Schema.fromJsonString(Schema.JsonObject);

const CREDENTIAL_REFUSAL =
  "this brief carries a credential; pass its secret-store name instead";

export const FLEET_SCAN_LIMIT =
  "This submission could not be checked for credentials. Send a smaller JSON object and retry.";

export const fleetCredentialRefusal = (body: string) => {
  try {
    const parsed = Schema.decodeOption(SubmissionJson)(body);

    if (Option.isNone(parsed)) {
      return "This submission could not be checked for credentials. Send a valid JSON object and retry.";
    }

    if (
      containsPrivateJwk(parsed.value) ||
      [body, ...recordText(parsed.value)].some((text) =>
        DETECTORS.some(({ matches }) => matches(text))
      )
    ) {
      return CREDENTIAL_REFUSAL;
    }

    const budget = { remaining: MAX_SUBMISSION_SCAN };

    for (const text of jsonStrings(parsed.value)) {
      const finding = scanPrivateJwkText(text, budget);

      if (finding === "found") {
        return CREDENTIAL_REFUSAL;
      }

      if (finding === SCAN_LIMIT) {
        return FLEET_SCAN_LIMIT;
      }
    }

    return null;
  } catch {
    return FLEET_SCAN_LIMIT;
  }
};
