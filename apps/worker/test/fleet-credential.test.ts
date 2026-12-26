import { expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { MAX_FLEET_BODY_BYTES } from "../src/fleet-body.js";
import {
  credentialMatches,
  FLEET_KEY_MARKERS,
  FLEET_SCAN_LIMIT,
  fleetCredentialRefusal,
  LOGGED_TEXT_LIMIT,
} from "../src/fleet-credential.js";
import {
  afterFiller,
  behindNestedJson,
  madeUp,
  nestedKey,
} from "./credential-samples.js";

it("refuses private JWKs with nested metadata in JSON and pretty-printed briefs", () => {
  const jwk = {
    d: "a".repeat(32),
    kty: "RSA",
    oth: [{ r: "example" }],
    x5c: ["example"],
    e: "AQAB",
    n: "example",
    extension: { purpose: 'a literal } and an escaped " quote' },
  };

  const refusal =
    "this brief carries a credential; pass its secret-store name instead";

  expect(
    fleetCredentialRefusal(JSON.stringify({ event: { data: [jwk] } }))
  ).toBe(refusal);
  expect(
    fleetCredentialRefusal(
      JSON.stringify({ docs: { brief: JSON.stringify(jwk, null, 2) } })
    )
  ).toBe(refusal);
  const pretty = JSON.stringify(jwk, null, 2);

  for (const brief of [
    `The metadata follows: ${pretty}\nPlease review it.`,
    `Review this block:\n\`\`\`json\n${pretty}\n\`\`\``,
    `Malformed prefix {"unfinished before the actual key: ${pretty}`,
  ]) {
    expect(fleetCredentialRefusal(JSON.stringify({ docs: { brief } }))).toBe(
      refusal
    );
  }

  expect(
    fleetCredentialRefusal(
      JSON.stringify({
        docs: { brief: { kty: "RSA", metadata: { d: "a".repeat(32) } } },
      })
    )
  ).toBeNull();
});

it("refuses what the logged scan's limits leave unread", () => {
  for (const [brief, outcome] of [
    [afterFiller(LOGGED_TEXT_LIMIT, `ghp_${madeUp(41, 36)}`), "text-limit"],
    [behindNestedJson(nestedKey(42)), "nested-json-limit"],
  ] as const) {
    const body = JSON.stringify({ docs: { brief } });

    expect(credentialMatches(body, 20)).toEqual({
      matches: [],
      outcome,
      total: 0,
    });
    expect(fleetCredentialRefusal(body)).toBe(
      "this brief carries a credential; pass its secret-store name instead"
    );
  }
});

it("shares the brace-walk budget across the submission", () => {
  const inner = { text: "x".repeat(24_000) };
  let nested: Schema.Json = inner;

  for (let depth = 0; depth < 8; depth += 1) {
    nested = { child: nested };
  }

  const brief = `Inspect this: ${JSON.stringify(nested)}`;

  const request = (count: number) =>
    JSON.stringify({
      docs: {
        brief: Array.from(
          { length: count },
          (_, index) => `${brief} (${index})`
        ),
      },
    });

  expect(fleetCredentialRefusal(request(1))).toBeNull();
  expect(fleetCredentialRefusal(request(6))).toBe(FLEET_SCAN_LIMIT);
  expect(
    fleetCredentialRefusal(
      JSON.stringify({
        docs: { brief: Array.from({ length: 6 }, () => brief) },
      })
    )
  ).toBeNull();
});

it("scans malformed key armor with 100 KB of whitespace promptly", () => {
  const boundary = "-".repeat(5);

  const armor = [
    `${boundary}BEGIN PRIVATE KEY${boundary}`,
    " ".repeat(100_000),
    "!",
  ].join("\n");

  const start = performance.now();

  expect(
    fleetCredentialRefusal(JSON.stringify({ docs: { brief: armor } }))
  ).toBeNull();
  expect(performance.now() - start).toBeLessThan(1000);
});

it("detects ordinary key armor and refuses paired armor beyond its parser bounds", () => {
  const boundary = "-".repeat(5);
  const label = "RSA PRIVATE KEY";

  const body = (headers: readonly string[], encoded: string) =>
    JSON.stringify({
      docs: {
        brief: [
          `${boundary}BEGIN ${label}${boundary}`,
          ...headers,
          encoded,
          `${boundary}END ${label}${boundary}`,
        ].join("\n"),
      },
    });

  expect(fleetCredentialRefusal(body(["Meta: note"], "A".repeat(64)))).toBe(
    "this brief carries a credential; pass its secret-store name instead"
  );
  expect(
    fleetCredentialRefusal(body([`Meta: ${"x".repeat(513)}`], "A".repeat(64)))
  ).toBe(FLEET_KEY_MARKERS);
  expect(
    fleetCredentialRefusal(
      body(
        Array.from({ length: 17 }, () => "Meta: note"),
        "A".repeat(64)
      )
    )
  ).toBe(FLEET_KEY_MARKERS);
  expect(
    fleetCredentialRefusal(body([], `${" ".repeat(32)}${"A".repeat(64)}`))
  ).toBe(FLEET_KEY_MARKERS);
  expect(fleetCredentialRefusal(body([], "A".repeat(16_385)))).toBe(
    FLEET_KEY_MARKERS
  );
});

const encode = (text: string) => JSON.stringify({ docs: { brief: text } });

it("bounds over-width armor below the candidate cap in an exact 1 MiB submission", () => {
  const boundary = "-".repeat(5);
  const label = `${"RSA ".repeat(32)}PRIVATE KEY`;

  const candidate = [
    `${boundary}BEGIN ${label}${boundary}`,
    " ".repeat(3072),
    `${boundary}END ${label}${boundary}`,
    "",
  ].join("\n");

  const brief = candidate.repeat(255);

  const body = encode(
    brief.padEnd(
      brief.length + MAX_FLEET_BODY_BYTES - encode(brief).length,
      " "
    )
  );

  expect(new TextEncoder().encode(body).byteLength).toBe(MAX_FLEET_BODY_BYTES);

  const start = performance.now();

  expect(fleetCredentialRefusal(body)).toBe(FLEET_KEY_MARKERS);
  expect(performance.now() - start).toBeLessThan(500);
});

it("refuses a submission with almost 1 MiB of BEGIN markers promptly", () => {
  const boundary = "-".repeat(5);
  const marker = `${boundary}BEGIN RSA PRIVATE KEY${boundary}\n`;
  const brief = marker.repeat(Math.floor(1_000_000 / marker.length));
  const body = JSON.stringify({ docs: { brief } });
  const start = performance.now();

  expect(fleetCredentialRefusal(body)).toBe(FLEET_KEY_MARKERS);
  expect(performance.now() - start).toBeLessThan(500);
});

const CREDENTIAL =
  "this brief carries a credential; pass its secret-store name instead";

const dashes = "-".repeat(5);

const PRIVATE = ["PRIVATE", "KEY"].join(" ");

const begin = (label: string) => `${dashes}BEGIN ${label}${dashes}`;

const end = (label: string) => `${dashes}END ${label}${dashes}`;

const LABELS = [
  PRIVATE,
  `RSA ${PRIVATE}`,
  `EC ${PRIVATE}`,
  `DSA ${PRIVATE}`,
  `OPENSSH ${PRIVATE}`,
  `ENCRYPTED ${PRIVATE}`,
  `PGP ${PRIVATE} BLOCK`,
] as const;

const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const PRIME = 2_147_483_647;

const scrambled = (alphabet: string, seed: number, length: number) => {
  let state = seed + 1;

  return Array.from({ length }, () => {
    state = (state * 48_271) % PRIME;

    return alphabet[Math.floor((state / PRIME) * alphabet.length)] ?? "";
  }).join("");
};

const fakeKey = (seed: number, length: number) =>
  scrambled(BASE64, seed, length);

const digest = scrambled("0123456789abcdef", 11, 64);

const wrapped = (text: string, width: number) =>
  Array.from({ length: Math.ceil(text.length / width) }, (_, index) =>
    text.slice(index * width, (index + 1) * width)
  );

interface FakeKey {
  readonly body: string;
  readonly label: string;
}

const pem = ({ body, label }: FakeKey) => [
  begin(label),
  ...wrapped(body, 64),
  end(label),
];

const around = ({ label }: Pick<FakeKey, "label">, lines: readonly string[]) =>
  [begin(label), ...lines, end(label)].join("\n");

const LEAKS = {
  "BEGIN with no END": (key) => pem(key).slice(0, -1).join("\n"),
  "BEGIN with no END, escaped": (key) => pem(key).slice(0, -1).join("\\n"),
  "CRLF lines": (key) => pem(key).join("\r\n"),
  "END with no BEGIN": (key) => pem(key).slice(1).join("\n"),
  "JSON inside JSON": (key) =>
    JSON.stringify(JSON.stringify({ pem: pem(key).join("\n") })),
  "JSON text": (key) => JSON.stringify({ pem: pem(key).join("\n") }),
  "a header block": (key) =>
    around(key, [
      "Proc-Type: 4,ENCRYPTED",
      `DEK-Info: AES-128-CBC,${"0F".repeat(16)}`,
      "",
      ...wrapped(key.body, 64),
    ]),
  "a prose block before the key block": (key) =>
    [
      begin(key.label),
      "marks the beginning of the private key data and the final line of the same file reads",
      end(key.label),
      ...pem(key),
    ].join("\n"),
  "a header past the parser bound": (key) =>
    around(key, [`Comment: ${"word ".repeat(120)}`, ...wrapped(key.body, 64)]),
  "a long indent": (key) =>
    pem(key)
      .map((line) => `${" ".repeat(24)}${line}`)
      .join("\n"),
  "a mismatched END": (key) =>
    [...pem(key).slice(0, -1), end("CERTIFICATE")].join("\n"),
  "a mail quote": (key) =>
    pem(key)
      .map((line) => `> ${line}`)
      .join("\n"),
  "a source literal": (key) =>
    pem(key)
      .map((line) => `  "${line}\\n" +`)
      .join("\n"),
  "an indent": (key) =>
    pem(key)
      .map((line) => `    ${line}`)
      .join("\n"),
  "eight-character pieces": (key) =>
    around(
      key,
      wrapped(key.body, 8).map((piece) => `"${piece}",`)
    ),
  "four-character lines": (key) => around(key, wrapped(key.body, 4)),
  "escaped newlines": (key) => pem(key).join("\\n"),
  "numbered lines": (key) =>
    around(
      key,
      wrapped(key.body, 64).map((line, index) => `${index + 1}: ${line}`)
    ),
  "one array item per line": (key) => pem(key),
  "plain lines": (key) => pem(key).join("\n"),
  "prose between its halves": (key) =>
    around(key, [
      key.body.slice(0, key.body.length / 2),
      "and then the second half of the same key",
      key.body.slice(key.body.length / 2),
    ]),
  "spaces between its characters": (key) =>
    around(key, [wrapped(key.body, 1).join(" ")]),
  "the body in an earlier field than its markers": ({ body, label }) => ({
    body,
    footer: end(label),
    header: begin(label),
  }),
  "the body long after its markers": ({ body, label }) =>
    `${begin(label)} and ${end(label)} ${"plain words here. ".repeat(200)} ${body}`,
  "the first 40 characters": (key) => around(key, [key.body.slice(0, 40)]),
  "the first 40 characters with no END": ({ body, label }) =>
    `${begin(label)}\n${body.slice(0, 40)}`,
  "the last 40 characters": (key) => around(key, [key.body.slice(-40)]),
} satisfies Readonly<Record<string, (key: FakeKey) => Schema.Json>>;

const refusalOf = (brief: Schema.Json) =>
  fleetCredentialRefusal(JSON.stringify({ docs: { brief } }));

it.prop(
  "refuses a fake key however it is written, whatever its label and length",
  {
    label: Schema.Literals(LABELS),
    length: Schema.Int.check(Schema.isBetween({ maximum: 1600, minimum: 64 })),
    seed: Schema.Int.check(
      Schema.isBetween({ maximum: 1_000_000, minimum: 0 })
    ),
  },
  ({ label, length, seed }) => {
    const key = { body: fakeKey(seed, length), label };

    for (const [leak, write] of Object.entries(LEAKS)) {
      expect([CREDENTIAL, FLEET_KEY_MARKERS], leak).toContain(
        refusalOf(write(key))
      );
    }

    for (const leak of [
      "CRLF lines",
      "a header block",
      "a prose block before the key block",
      "an indent",
      "four-character lines",
      "plain lines",
      "spaces between its characters",
    ] as const) {
      expect(refusalOf(LEAKS[leak](key)), leak).toBe(CREDENTIAL);
    }
  }
);

it(
  "accepts at most 5 of 200,000 fixed 64-character keys in quoted 8-character pieces",
  { timeout: 60_000 },
  () => {
    const write = LEAKS["eight-character pieces"];
    let accepted = 0;

    for (let seed = 0; seed < 200_000; seed += 1) {
      const key = { body: fakeKey(seed, 64), label: PRIVATE };
      accepted += refusalOf(write(key)) === null ? 1 : 0;
    }

    expect(accepted).toBeLessThanOrEqual(5);
  }
);

it("refuses a repeated character spaced out between matching markers", () => {
  expect(refusalOf(around({ label: PRIVATE }, ["A ".repeat(64)]))).toBe(
    CREDENTIAL
  );
});

it("refuses short and hex-encoded bodies between a BEGIN and its END", () => {
  for (const body of [
    fakeKey(1, 16),
    fakeKey(2, 24),
    "A".repeat(20),
    digest.slice(0, 40),
  ]) {
    expect(refusalOf(around({ label: PRIVATE }, [body]))).toBe(
      FLEET_KEY_MARKERS
    );
  }
});

it.each([
  [
    "a sentence naming both markers",
    `Refuse text with ${begin(PRIVATE)} and ${end(PRIVATE)} lines in it.`,
  ],
  [
    "unpunctuated prose that parses as a key body",
    `In a PEM file, ${begin(PRIVATE)} marks the beginning of the private key data and the final line of the same file reads ${end(PRIVATE)}.`,
  ],
  [
    "a 20-letter word between the markers",
    `The guide mentions ${begin(PRIVATE)} in its internationalization notes alongside ${end(PRIVATE)}.`,
  ],
  [
    "a grep pattern",
    `grep -rnE '${dashes}BEGIN (RSA |EC |OPENSSH )?${PRIVATE}${dashes}|${dashes}END' apps packages | head -20`,
  ],
  [
    "a sed range over a source path",
    `sed -n '/${begin(PRIVATE)}/,/${end(PRIVATE)}/p' /srv/apps/worker/src/fleet-credential.ts`,
  ],
  [
    "a pattern for the body",
    `/${begin(`RSA ${PRIVATE}`)}[A-Za-z0-9+/=\\s]{64,}${end(`RSA ${PRIVATE}`)}/`,
  ],
  [
    "a table of marker types",
    LABELS.map(
      (label) => `| ${label} | ${begin(label)} | ${end(label)} |`
    ).join("\n"),
  ],
  ["an elided example", `${begin(PRIVATE)}\nMIIE...\n${end(PRIVATE)}`],
  [
    "markers beside a commit, a digest and a run id",
    `Between ${begin(PRIVATE)} and ${end(PRIVATE)}, at commit ${digest.slice(0, 40)} (sha256 ${digest}) in run peon-${digest.slice(0, 40)}.`,
  ],
  [
    "a BEGIN marker alone beside a commit",
    `Look for ${begin(PRIVATE)} at:\n${digest.slice(0, 40)}`,
  ],
])("accepts %s", (_name, brief) => {
  expect(refusalOf(brief)).toBeNull();
  expect(refusalOf(JSON.stringify({ brief }))).toBeNull();
  expect(refusalOf(brief.split("\n"))).toBeNull();
});

it("blames key markers, not size, when markers stop the scan", () => {
  expect(FLEET_KEY_MARKERS).toContain("markers");
  expect(FLEET_KEY_MARKERS).not.toMatch(/smaller|too (?:big|large)/iu);
  expect(FLEET_SCAN_LIMIT).toContain("smaller");
  expect(refusalOf(`${begin(PRIVATE)} `.repeat(300))).toBe(FLEET_KEY_MARKERS);
});

const hostile = (unit: string, count = 1) => {
  const markers = `${begin(PRIVATE)} ${end(PRIVATE)} `.repeat(count);
  const room = MAX_FLEET_BODY_BYTES - encode(markers).length;

  return encode(
    markers + unit.repeat(Math.floor(room / (JSON.stringify(unit).length - 2)))
  );
};

it.each([
  ["words that almost look encoded", hostile("someWordsJoinHere ", 80)],
  [
    "prose blocks that parse as keys",
    encode(
      `${begin(PRIVATE)} ${"plain words go here ".repeat(610)} ${end(PRIVATE)} `.repeat(
        80
      )
    ),
  ],
  ["END markers", encode(`${end(PRIVATE)} `.repeat(39_000))],
  ["digests", hostile(`${digest} `, 80)],
  ["escapes", hostile("\\", 80)],
  ["slashes", hostile("/", 80)],
  ["dashes", hostile("-", 80)],
  ["capitals", hostile("A ", 80)],
])("scans almost 1 MiB of %s around key markers promptly", (_name, body) => {
  expect(body.length).toBeGreaterThan(900_000);
  expect(body.length).toBeLessThanOrEqual(MAX_FLEET_BODY_BYTES);

  const start = performance.now();
  fleetCredentialRefusal(body);
  expect(performance.now() - start).toBeLessThan(1000);
});
