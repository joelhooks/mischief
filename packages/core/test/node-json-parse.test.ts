import { expect, it } from "@effect/vitest";
import { Schema } from "effect";

const objectIn = Schema.decodeUnknownSync(Schema.JsonObject);

const UPGRADE = `Node ${process.version} has a JSON.parse bug: after a name that ends in a backslash, it can give that name to a later object. The fingerprint tests then fail at random. Upgrade to the version in .nvmrc, or at least 24.22.1 on Node 24 or 26.13.1 on Node 26, then run this again`;

it.each([
  [String.raw`{"q1":0,"\\":1}`, String.raw`{"q1":0,"\n":1}`, "\n"],
  [String.raw`{"q2":0,"\\":1}`, String.raw`{"q2":0,"\u00e9":1}`, "é"],
  [String.raw`{"q3":0,"a\\n":1}`, String.raw`{"q3":0,"a\nb":1}`, "a\nb"],
  [String.raw`{"q4":0,"C:\\":1}`, String.raw`{"q4":0,"C:\n":1}`, "C:\n"],
])(
  "this Node parses %s and then %s with the right names",
  (first, then, name) => {
    JSON.parse(first);

    expect(Object.keys(objectIn(JSON.parse(then))).at(-1), UPGRADE).toBe(name);
  }
);
