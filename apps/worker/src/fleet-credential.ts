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

interface Located {
  readonly offset: number;
  readonly text: string;
}

interface Detector {
  readonly kind: SecretKindValue;
  readonly locate: (text: string) => Iterable<Located>;
}

const LEFT = String.raw`(?<![A-Za-z0-9_-])`;

const RIGHT = String.raw`(?![A-Za-z0-9_-])`;

const KEY_BODY = String.raw`(?=\s)(?:\s{0,8}[A-Za-z-]{1,64}:[^\n]{0,512}\n){0,16}(?<body>(?:\s{0,8}[A-Za-z0-9+/=]){64,16384})\s{0,8}`;

const everyMatch = function* everyMatch(
  text: string,
  source: RegExp
): Generator<Located> {
  for (const { 0: found, index } of text.matchAll(source)) {
    yield { offset: index, text: found };
  }
};

const pattern = (kind: SecretKindValue, source: RegExp): Detector => ({
  kind,
  locate: (text) =>
    text.search(source) === -1 ? [] : everyMatch(text, source),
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

const labelled = function* labelled(text: string): Generator<Located> {
  for (const found of text.matchAll(LABEL_VALUE)) {
    const value = found.groups?.value ?? "";

    if (highEntropy(value) && !identifierLike(value)) {
      yield {
        offset: found.index + found[0].length - value.length,
        text: value,
      };
    }
  }
};

const SK_KEY = new RegExp(
  String.raw`${LEFT}sk-(?<tail>[A-Za-z0-9_-]{20,})${RIGHT}`,
  "gu"
);

const SK_PREFIX = /^or-v\d+-(?<rest>[A-Za-z0-9_-]+)$/u;

const mixedCase = (tail: string) =>
  /[a-z]/u.test(tail) && /[A-Z]/u.test(tail) && /[0-9]/u.test(tail);

const skKey = function* skKey(text: string): Generator<Located> {
  for (const found of text.matchAll(SK_KEY)) {
    const tail = found.groups?.tail ?? "";
    const rest = SK_PREFIX.exec(tail)?.groups?.rest;

    if (rest === undefined ? mixedCase(tail) : highEntropy(rest)) {
      yield { offset: found.index, text: found[0] };
    }
  }
};

const JWK_OBJECT = /\{[^{}]*\}/gu;

const JWK_KTY = /\\?"kty\\?"\s*:/u;

const JWK_D = /\\?"d\\?"\s*:\s*\\?"(?<secret>[A-Za-z0-9_-]{16,})\\?"/u;

const jwkPrivate = function* jwkPrivate(text: string): Generator<Located> {
  for (const { 0: object, index } of text.matchAll(JWK_OBJECT)) {
    const secret = JWK_KTY.test(object)
      ? JWK_D.exec(object)?.groups?.secret
      : undefined;

    if (secret !== undefined) {
      yield { offset: index, text: secret };
    }
  }
};

const ARMOR = "-".repeat(5);

const PRIVATE_KEY = ["PRIVATE", "KEY"].join(" ");

const ARMOR_LABEL = String.raw`(?<label>(?=[A-Z0-9 ]{1,64}${ARMOR})[A-Z0-9 ]{0,53}${PRIVATE_KEY}(?: BLOCK){0,1})`;

const ARMOR_START = `${ARMOR}BEGIN `;

const ARMOR_HEADER = `${ARMOR_START}${ARMOR_LABEL}${ARMOR}`;

const PRIVATE_ARMOR = String.raw`[A-Z0-9 ]{0,53}${PRIVATE_KEY}(?: BLOCK){0,1}${ARMOR}`;

const ARMOR_END = `${ARMOR}END `;

const PRIVATE_BEGIN = new RegExp(`${ARMOR_START}${PRIVATE_ARMOR}`, "u");

const PRIVATE_END = new RegExp(`${ARMOR_END}${PRIVATE_ARMOR}`, "u");

const PRIVATE_MARKER = new RegExp(
  `${ARMOR}(?:BEGIN|END) ${PRIVATE_ARMOR}`,
  "u"
);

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
  { kind: "jwk-private-key", locate: jwkPrivate },
  { kind: "openai-style-key", locate: skKey },
  pattern(
    "github-token",
    new RegExp(
      String.raw`${LEFT}(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})${RIGHT}`,
      "gu"
    )
  ),
  pattern(
    "slack-token",
    new RegExp(String.raw`${LEFT}xox[abp]-[0-9]{6,}-[A-Za-z0-9-]{10,}`, "gu")
  ),
  pattern(
    "slack-webhook",
    /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/T[A-Z0-9]{6,}\/[A-Za-z0-9/_-]{16,}/gu
  ),
  pattern(
    "aws-access-key",
    /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/gu
  ),
  pattern(
    "stripe-live-key",
    new RegExp(String.raw`${LEFT}(?:sk|rk)_live_[A-Za-z0-9]{16,}`, "gu")
  ),
  { kind: "labelled-secret", locate: labelled },
];

const PrivateJwkSchema = Schema.Union([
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
]);

type PrivateJwk = typeof PrivateJwkSchema.Type;

const isPrivateJwk = Schema.is(PrivateJwkSchema);

const jwkSecret = (jwk: PrivateJwk) => (jwk.kty === "oct" ? jwk.k : jwk.d);

const jwkSecrets = function* jwkSecrets(value: Schema.Json): Generator<string> {
  if (Arr.isArray<Schema.Json>(value)) {
    for (const child of value) {
      yield* jwkSecrets(child);
    }

    return;
  }

  if (
    Predicate.isNull(value) ||
    Predicate.isString(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBoolean(value)
  ) {
    return;
  }

  if (isPrivateJwk(value)) {
    yield jwkSecret(value);
  }

  for (const child of Object.values(value)) {
    yield* jwkSecrets(child);
  }
};

const filledObjects = (value: Schema.Json): number => {
  if (
    Predicate.isNull(value) ||
    Predicate.isString(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBoolean(value)
  ) {
    return 0;
  }

  const children = Object.values(value);
  let count = Arr.isArray(value) || children.length === 0 ? 0 : 1;

  for (const child of children) {
    count += filledObjects(child);
  }

  return count;
};

const OBJECT_START = /\{\s*"/gu;

const holdsEveryObject = (value: Schema.Json, source: string) =>
  source.split(OBJECT_START).length - 1 === filledObjects(value);

const decodeJsonText = Schema.decodeOption(Schema.fromJsonString(Schema.Json));

const MAX_SPAN = 262_144;

const MAX_DEPTH = 128;

const MAX_SUBMISSION_SCAN = 1_048_576;

const SCAN_LIMIT = "limit";

const MARKER_LIMIT = "marker-limit";

const KEY_MARKERS = "key-markers";

interface Hit {
  readonly kind: SecretKindValue | typeof KEY_MARKERS;
  readonly offset?: number;
  readonly text?: string;
}

export type SubmissionField = "body" | "brief" | "doc" | "event" | "other";

export interface CredentialMatch extends Hit {
  readonly field: SubmissionField;
}

type Finding = CredentialMatch | typeof MARKER_LIMIT | typeof SCAN_LIMIT;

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

interface NestedJsonBudget {
  readonly parsesOnce?: boolean;
  remaining: number;
}

const privateJwkTexts = function* privateJwkTexts(
  text: string,
  budget: NestedJsonBudget
): Generator<Hit | typeof SCAN_LIMIT> {
  let parsedTo = 0;

  for (const { index } of text.matchAll(OBJECT_START)) {
    if (index < parsedTo) {
      continue;
    }

    const stop = Math.min(
      text.length,
      index + MAX_SPAN,
      index + budget.remaining
    );

    const end = objectEnd(text, index, stop);

    if (end === SCAN_LIMIT) {
      yield SCAN_LIMIT;

      return;
    }

    budget.remaining -= (end ?? stop) - index;

    if (end === null) {
      continue;
    }

    const source = text.slice(index, end);
    const parsed = decodeJsonText(source);

    if (Option.isSome(parsed)) {
      if (
        budget.parsesOnce === true &&
        holdsEveryObject(parsed.value, source)
      ) {
        parsedTo = end;
      }

      for (const secret of jwkSecrets(parsed.value)) {
        yield { kind: "jwk-private-key", offset: index, text: secret };
      }
    }
  }
};

const armorHits = function* armorHits(
  text: string,
  budget: { armor: number }
): Generator<Hit | typeof MARKER_LIMIT> {
  const candidates: number[] = [];

  for (const { index } of text.matchAll(new RegExp(ARMOR_START, "gu"))) {
    budget.armor -= 1;

    if (budget.armor < 0) {
      yield { kind: KEY_MARKERS, offset: index };
      yield MARKER_LIMIT;

      return;
    }

    candidates.push(index);
  }

  if (
    !text.includes(`${PRIVATE_KEY}${ARMOR}`) &&
    !text.includes(`${PRIVATE_KEY} BLOCK${ARMOR}`)
  ) {
    return;
  }

  const key = new RegExp(
    String.raw`${ARMOR_HEADER}${KEY_BODY}${ARMOR_END}\k<label>${ARMOR}`,
    "uy"
  );

  let parsed = false;

  for (const index of candidates) {
    key.lastIndex = index;

    const { body, label } = key.exec(text)?.groups ?? {};

    if (body !== undefined && parsedKeyBody(body)) {
      parsed = true;
      yield {
        kind:
          label?.startsWith("OPENSSH ") === true
            ? "openssh-private-key"
            : "pem-private-key",
        offset: index,
        text: body.replaceAll(/\s+/gu, ""),
      };
    }
  }

  if (!parsed && markedKeyMaterial(text)) {
    yield { kind: KEY_MARKERS, offset: text.search(PRIVATE_MARKER) };
  }
};

const SHORTEST_FINDING = ARMOR_START.length;

const textHits = function* textHits(
  text: string,
  budget: { armor: number }
): Generator<Hit | typeof MARKER_LIMIT> {
  if (text.length < SHORTEST_FINDING) {
    return;
  }

  yield* armorHits(text, budget);

  for (const { kind, locate } of DETECTORS) {
    for (const { offset, text: found } of locate(text)) {
      yield { kind, offset, text: found };
    }
  }
};

const ROOT_FIELDS: ReadonlyMap<string, SubmissionField> = new Map([
  ["docs", "doc"],
  ["event", "event"],
  ["plan", "brief"],
]);

const identityOf = ({ kind, text }: Hit) => `${kind} ${text ?? ""}`;

const isParsedKey = ({ kind }: Hit) =>
  kind === "pem-private-key" || kind === "openssh-private-key";

const credentialFindings = function* credentialFindings(
  submission: Schema.JsonObject,
  body: string,
  nestedJsonBudget?: NestedJsonBudget
): Generator<Finding> {
  const budget = {
    armor: MAX_ARMOR_CANDIDATES,
    remaining: MAX_SUBMISSION_SCAN,
  };

  const seen = new Set<string>();
  const reported = new Set<string>();

  const matchIn = (field: SubmissionField, hit: Hit): CredentialMatch => {
    reported.add(identityOf(hit));

    if (isParsedKey(hit)) {
      reported.add(identityOf({ kind: KEY_MARKERS }));
    }

    return { ...hit, field };
  };

  const isNew = (hit: Hit) => !reported.has(identityOf(hit));

  const decodedFindings = function* decodedFindings(
    text: string,
    field: SubmissionField
  ): Generator<Finding> {
    if (seen.has(text)) {
      return;
    }

    seen.add(text);
    budget.remaining -= text.length;

    if (budget.remaining < 0) {
      yield SCAN_LIMIT;

      return;
    }

    for (const hit of textHits(text, budget)) {
      yield hit === MARKER_LIMIT ? hit : matchIn(field, hit);
    }

    for (const hit of privateJwkTexts(text, nestedJsonBudget ?? budget)) {
      if (hit === SCAN_LIMIT) {
        yield hit;
      } else if (isNew(hit)) {
        yield matchIn(field, hit);
      }
    }
  };

  const jsonTextFindings = function* jsonTextFindings(
    text: string
  ): Generator<Finding> {
    if (seen.has(text)) {
      return;
    }

    seen.add(text);

    for (const hit of textHits(text, budget)) {
      if (hit === MARKER_LIMIT) {
        yield hit;
      } else if (isNew(hit)) {
        yield matchIn("body", hit);
      }
    }
  };

  const pending: { field: SubmissionField; value: Schema.Json }[] = [
    { field: "other", value: submission },
  ];

  while (pending.length > 0) {
    budget.remaining -= 1;

    if (budget.remaining < 0) {
      yield SCAN_LIMIT;

      return;
    }

    const next = pending.pop();

    if (next === undefined) {
      return;
    }

    const { field, value } = next;

    if (Predicate.isString(value)) {
      yield* decodedFindings(value, field);
    } else if (Arr.isArray<Schema.Json>(value)) {
      for (const child of value) {
        pending.push({ field, value: child });
      }
    } else if (
      !Predicate.isNull(value) &&
      !Predicate.isBoolean(value) &&
      !Predicate.isNumber(value)
    ) {
      if (isPrivateJwk(value)) {
        yield matchIn(field, {
          kind: "jwk-private-key",
          text: jwkSecret(value),
        });
      }

      for (const [key, child] of Object.entries(value)) {
        const childField =
          value === submission ? (ROOT_FIELDS.get(key) ?? "other") : field;

        pending.push(
          { field: childField, value: key },
          { field: childField, value: child }
        );
      }
    }
  }

  yield* jsonTextFindings(body);
  yield* jsonTextFindings(JSON.stringify(submission));
};

const decodeSubmission = Schema.decodeOption(
  Schema.fromJsonString(Schema.JsonObject)
);

export const LOGGED_FULL_SCAN_LIMIT = 131_072;

export const LOGGED_TEXT_LIMIT = 262_144;

export const LOGGED_NESTED_JSON_LIMIT = 262_144;

const rawFindings = function* rawFindings(text: string): Generator<Finding> {
  for (const hit of textHits(text, { armor: MAX_ARMOR_CANDIDATES })) {
    yield hit === MARKER_LIMIT ? hit : { ...hit, field: "body" };
  }
};

export const credentialMatches = (body: string, listed: number) => {
  const matches: CredentialMatch[] = [];
  let total = 0;

  let outcome: "complete" | "key-marker-limit" | "nested-json-limit" =
    "complete";

  const collect = (findings: Generator<Finding>) => {
    for (const finding of findings) {
      if (finding === SCAN_LIMIT) {
        outcome = "nested-json-limit";
      } else if (finding === MARKER_LIMIT) {
        outcome = "key-marker-limit";
      } else {
        total += 1;

        if (matches.length < listed) {
          matches.push(finding);
        }
      }
    }
  };

  if (body.length > LOGGED_FULL_SCAN_LIMIT) {
    collect(rawFindings(body.slice(0, LOGGED_TEXT_LIMIT)));

    return { matches, outcome: "text-limit" as const, total };
  }

  const submission = decodeSubmission(body);

  if (Option.isNone(submission)) {
    return { matches, outcome: "not-json" as const, total };
  }

  collect(
    credentialFindings(submission.value, body, {
      parsesOnce: true,
      remaining: LOGGED_NESTED_JSON_LIMIT,
    })
  );

  return { matches, outcome, total };
};

const CREDENTIAL_REFUSAL =
  "this brief carries a credential; pass its secret-store name instead";

export const FLEET_SCAN_LIMIT =
  "This submission could not be checked for credentials. Send a smaller JSON object and retry.";

export const FLEET_KEY_MARKERS =
  "This submission could not be checked for credentials because it has private-key BEGIN or END markers near text that could be a key, or has too many markers to check. If it holds a key, pass the key's secret-store name instead. If it only mentions markers, write them without their dashes and retry.";

const refusalFor = (finding: Finding) => {
  if (finding === SCAN_LIMIT) {
    return FLEET_SCAN_LIMIT;
  }

  return finding === MARKER_LIMIT || finding.kind === KEY_MARKERS
    ? FLEET_KEY_MARKERS
    : CREDENTIAL_REFUSAL;
};

export const fleetScanUnfinished = (refusal: string) =>
  refusal === FLEET_SCAN_LIMIT || refusal === FLEET_KEY_MARKERS;

export const fleetCredentialRefusal = (body: string) => {
  try {
    const submission = decodeSubmission(body);

    if (Option.isNone(submission)) {
      return "This submission could not be checked for credentials. Send a valid JSON object and retry.";
    }

    const first = credentialFindings(submission.value, body).next();

    return first.done === true ? null : refusalFor(first.value);
  } catch {
    return FLEET_SCAN_LIMIT;
  }
};
