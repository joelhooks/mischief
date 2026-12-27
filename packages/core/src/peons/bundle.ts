import { defineContract } from "@mischief/capability/contract";
import { Schema } from "effect";

import { PeonBundleRefusalCode, PeonId, PeonRefused } from "./schema.js";

export { PeonBundleRefusalCode } from "./schema.js";

export class PeonBundleRefused extends Schema.TaggedError<PeonBundleRefused>()(
  "PeonBundleRefused",
  {
    code: PeonBundleRefusalCode,
    message: Schema.String,
    size: Schema.optionalKey(Schema.Finite),
    status: Schema.Literals([404, 409, 413, 503]),
  }
) {}

export const PeonBundle = Schema.Struct({
  bytes: Schema.String,
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  size: Schema.Int.check(
    Schema.isBetween({ maximum: 5 * 1024 * 1024, minimum: 0 })
  ),
});

export type PeonBundleValue = typeof PeonBundle.Type;

export const readPeonBundleContract = defineContract("readPeonBundle", {
  annotations: { idempotent: true, readOnly: true },
  description:
    "Read the finished /home/peon/packet.bundle from an idle or suspended box without waking it.",
  failure: PeonRefused,
  input: Schema.Struct({ peonId: PeonId }),
  output: PeonBundle,
});
