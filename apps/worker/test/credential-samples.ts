const dashes = "-".repeat(5);

const PRIVATE = ["PRIVATE", "KEY"].join(" ");

const letters =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export const madeUp = (seed: number, length: number, alphabet = letters) => {
  let state = seed;

  return Array.from({ length }, () => {
    state = (state * 48_271) % 2_147_483_647;

    return alphabet[state % alphabet.length] ?? "";
  }).join("");
};

const capitals = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const armored = (label: string, body: string) =>
  `${dashes}BEGIN ${label}${dashes}\n${body}\n${dashes}END ${label}${dashes}`;

const whole = (kind: string, secret: string) => ({
  at: secret,
  brief: `Please review ${secret} now`,
  kind,
  secret,
});

const inside = (kind: string, secret: string, text: string) => ({
  at: text,
  brief: `Please review ${text} now`,
  kind,
  secret,
});

const jwkSecret = madeUp(11, 43);

const opensshBody = madeUp(12, 128);

const pemBody = madeUp(13, 128);

const markedBody = madeUp(14, 64);

const label = madeUp(15, 32);

export const samples = [
  inside(
    "jwk-private-key",
    jwkSecret,
    JSON.stringify({ crv: "P-256", d: jwkSecret, kty: "EC", x: "public" })
  ),
  inside(
    "openssh-private-key",
    opensshBody,
    armored(`OPENSSH ${PRIVATE}`, opensshBody)
  ),
  inside("pem-private-key", pemBody, armored(`RSA ${PRIVATE}`, pemBody)),
  inside(
    "key-markers",
    markedBody,
    `${dashes}BEGIN ${PRIVATE}${dashes}\n> ${markedBody}`
  ),
  whole("openai-style-key", `sk-${madeUp(1, 40)}`),
  whole("github-token", `ghp_${madeUp(2, 36)}`),
  whole(
    "slack-token",
    ["xoxb", madeUp(3, 10, "123456789"), madeUp(4, 24)].join("-")
  ),
  whole(
    "slack-webhook",
    `https://hooks.slack.com/services/T${madeUp(5, 8, capitals)}/B${madeUp(6, 8, capitals)}/${madeUp(7, 24)}`
  ),
  whole("aws-access-key", `AKIA${madeUp(8, 16, capitals)}`),
  whole("stripe-live-key", ["sk", "live", madeUp(9, 24)].join("_")),
  {
    at: label,
    brief: `Set token = "${label}" first`,
    kind: "labelled-secret",
    secret: label,
  },
] as const;

const nestedUnparsable = (depth: number) =>
  `${'{"a":'.repeat(depth)}{"a":1,}${"}".repeat(depth)}`;

export const nestedKey = (seed: number) =>
  JSON.stringify({
    kty: "RSA",
    d: madeUp(seed, 32),
    e: "AQAB",
    n: "example",
    note: { use: "example" },
  });

export const behindNestedJson = (hidden: string) =>
  `${`${nestedUnparsable(100)} `.repeat(12)}${hidden}`;

export const afterFiller = (length: number, hidden: string) =>
  `${"plain words ".repeat(Math.ceil(length / 12))}${hidden}`;
