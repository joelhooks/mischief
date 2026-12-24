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

const KEY_BODY = String.raw`(?=\s)(?:\s{0,8}[A-Za-z-]{1,64}:[^\n]{0,512}\n){0,16}(?<body>(?:\s{0,8}[A-Za-z0-9+/=]){64,16384})\s{0,8}`;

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

const ARMOR_LABEL = String.raw`(?<label>(?=[A-Z0-9 ]{1,64}${ARMOR})[A-Z0-9 ]{0,53}${PRIVATE_KEY}(?: BLOCK){0,1})`;

const ARMOR_START = `${ARMOR}BEGIN `;

const ARMOR_HEADER = `${ARMOR_START}${ARMOR_LABEL}${ARMOR}`;

const PRIVATE_ARMOR = String.raw`[A-Z0-9 ]{0,53}${PRIVATE_KEY}(?: BLOCK){0,1}${ARMOR}`;

const ARMOR_END = `${ARMOR}END `;

const PRIVATE_BEGIN = new RegExp(`${ARMOR_START}${PRIVATE_ARMOR}`, "u");

const PRIVATE_END = new RegExp(`${ARMOR_END}${PRIVATE_ARMOR}`, "u");

const MAX_ARMOR_CANDIDATES = 256;

const NEAR_MARKER = 512;

interface KeyBounds {
  readonly digests: boolean;
  readonly pieceLength: number;
  readonly run: RegExp;
  readonly solid: number;
  readonly starts: number;
  readonly window: number;
}

const ANYWHERE: KeyBounds = {
  digests: false,
  pieceLength: 4,
  run: /[A-Za-z0-9+/]{20,}/gu,
  solid: 32,
  starts: 17,
  window: 48,
};

const INSIDE_ARMOR: KeyBounds = {
  digests: true,
  pieceLength: 5,
  run: /[A-Za-z0-9+/]{16,}/gu,
  solid: 20,
  starts: 11,
  window: 32,
};

const PIECE = /[A-Z]?[a-z]+|[A-Z]+|[0-9]+/gu;

const LONGEST_WORD = 32;

const ESCAPED_SPACE = /\\[nrt]/gu;

const DIGEST = /(?<![A-Za-z0-9])[0-9a-f]{7,128}(?![A-Za-z0-9])/gu;

const encodedRun = (run: string, { pieceLength, solid }: KeyBounds) => {
  let pieces = 0;

  for (const [piece] of run.matchAll(PIECE)) {
    pieces += 1;

    if (piece.length >= (/[a-z]/u.test(piece) ? LONGEST_WORD : solid)) {
      return true;
    }
  }

  return pieces * pieceLength >= run.length;
};

const encodedFragments = (text: string, { starts, window }: KeyBounds) => {
  const recent = Array.from({ length: starts }, () => -Infinity);
  let seen = 0;

  for (const { index } of text
    .replaceAll(/[^A-Za-z0-9]+/gu, "")
    .matchAll(PIECE)) {
    recent[seen % starts] = index;
    seen += 1;

    if (index - (recent[seen % starts] ?? 0) < window) {
      return true;
    }
  }

  return false;
};

const holdsKeyMaterial = (source: string, bounds: KeyBounds) => {
  const lines = source.replaceAll(ESCAPED_SPACE, " ");
  const text = bounds.digests ? lines : lines.replaceAll(DIGEST, " ");

  for (const [run] of text.matchAll(bounds.run)) {
    if (encodedRun(run, bounds)) {
      return true;
    }
  }

  return encodedFragments(text, bounds);
};

const PROSE_PIECE_LENGTH = 3.5;

const parsedKeyBody = (body: string) => {
  const pieces = [...body.matchAll(PIECE)].length;
  const encoded = body.replaceAll(/\s+/gu, "").length;

  return (
    pieces * PROSE_PIECE_LENGTH >= encoded ||
    holdsKeyMaterial(body, INSIDE_ARMOR)
  );
};

const armoredBlocks = (text: string) =>
  text
    .split(PRIVATE_BEGIN)
    .slice(1)
    .flatMap((after) => {
      const end = after.indexOf(ARMOR_END);

      return end === -1 || end > NEAR_MARKER ? [] : [after.slice(0, end)];
    });

const besideMarkers = (text: string) => [
  ...text
    .split(PRIVATE_BEGIN)
    .slice(1)
    .map((after) => after.slice(0, NEAR_MARKER)),
  ...text
    .split(PRIVATE_END)
    .slice(0, -1)
    .map((before) => before.slice(-NEAR_MARKER)),
];

const markedKeyMaterial = (text: string) =>
  text.includes(ARMOR_START) && text.includes(ARMOR_END)
    ? holdsKeyMaterial(text, ANYWHERE) ||
      armoredBlocks(text).some((block) => holdsKeyMaterial(block, INSIDE_ARMOR))
    : besideMarkers(text).some((near) => holdsKeyMaterial(near, ANYWHERE));

const DETECTORS: readonly Detector[] = [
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

const KEY_MARKERS = "markers";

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

const scanArmor = (text: string, budget: { armor: number }) => {
  const candidates: number[] = [];

  for (const { index } of text.matchAll(new RegExp(ARMOR_START, "gu"))) {
    budget.armor -= 1;

    if (budget.armor < 0) {
      return KEY_MARKERS;
    }

    candidates.push(index);
  }

  if (
    !text.includes(`${PRIVATE_KEY}${ARMOR}`) &&
    !text.includes(`${PRIVATE_KEY} BLOCK${ARMOR}`)
  ) {
    return "clean";
  }

  const key = new RegExp(
    String.raw`${ARMOR_HEADER}${KEY_BODY}${ARMOR_END}\k<label>${ARMOR}`,
    "uy"
  );

  for (const index of candidates) {
    key.lastIndex = index;

    const body = key.exec(text)?.groups?.body;

    if (body !== undefined && parsedKeyBody(body)) {
      return "found";
    }
  }

  return markedKeyMaterial(text) ? KEY_MARKERS : "clean";
};

const credentialScan = () => {
  const budget = {
    armor: MAX_ARMOR_CANDIDATES,
    remaining: MAX_SUBMISSION_SCAN,
  };

  const seen = new Set<string>();

  const scanText = (text: string, decoded: boolean) => {
    if (seen.has(text)) {
      return "clean";
    }

    seen.add(text);
    budget.remaining -= decoded ? text.length : 0;

    if (budget.remaining < 0) {
      return SCAN_LIMIT;
    }

    const armor = scanArmor(text, budget);

    if (armor !== "clean") {
      return armor;
    }

    if (DETECTORS.some(({ matches }) => matches(text))) {
      return "found";
    }

    return decoded ? scanPrivateJwkText(text, budget) : "clean";
  };

  const scanRecord = (record: Schema.Json) => {
    const pending: Schema.Json[] = [record];

    while (pending.length > 0) {
      budget.remaining -= 1;

      if (budget.remaining < 0) {
        return SCAN_LIMIT;
      }

      const value = pending.pop();

      if (Predicate.isString(value)) {
        const finding = scanText(value, true);

        if (finding !== "clean") {
          return finding;
        }
      } else if (Arr.isArray<Schema.Json | undefined>(value)) {
        for (const child of value) {
          pending.push(child);
        }
      } else if (
        value !== undefined &&
        !Predicate.isNull(value) &&
        !Predicate.isBoolean(value) &&
        !Predicate.isNumber(value)
      ) {
        if (isPrivateJwk(value)) {
          return "found";
        }

        for (const [key, child] of Object.entries(value)) {
          pending.push(key, child);
        }
      }
    }

    return "clean";
  };

  return { scanRecord, scanText };
};

const SubmissionJson = Schema.fromJsonString(Schema.JsonObject);

const CREDENTIAL_REFUSAL =
  "this brief carries a credential; pass its secret-store name instead";

export const FLEET_SCAN_LIMIT =
  "This submission could not be checked for credentials. Send a smaller JSON object and retry.";

export const FLEET_KEY_MARKERS =
  "This submission could not be checked for credentials because it has private-key BEGIN or END markers near text that could be a key, or has too many markers to check. If it holds a key, pass the key's secret-store name instead. If it only mentions markers, write them without their dashes and retry.";

const REFUSALS = {
  clean: null,
  found: CREDENTIAL_REFUSAL,
  limit: FLEET_SCAN_LIMIT,
  markers: FLEET_KEY_MARKERS,
} as const;

export const fleetScanUnfinished = (refusal: string) =>
  refusal === FLEET_SCAN_LIMIT || refusal === FLEET_KEY_MARKERS;

export const fleetCredentialRefusal = (body: string) => {
  try {
    const parsed = Schema.decodeOption(SubmissionJson)(body);

    if (Option.isNone(parsed)) {
      return "This submission could not be checked for credentials. Send a valid JSON object and retry.";
    }

    const { scanRecord, scanText } = credentialScan();
    const finding = scanRecord(parsed.value);

    if (finding !== "clean") {
      return REFUSALS[finding];
    }

    return (
      REFUSALS[scanText(body, false)] ??
      REFUSALS[scanText(JSON.stringify(parsed.value), false)]
    );
  } catch {
    return FLEET_SCAN_LIMIT;
  }
};
