import { defineContract } from "@mischief/capability/contract";
import { implement } from "@mischief/capability/implement";
import {
  BoxTailResult,
  PeonTailEntry,
  tailPeonContract as legacyTailPeonContract,
} from "@mischief/core";
import { Context, Schema } from "effect";
import type { Effect } from "effect";

import { BoxTailCursorStale } from "./box-tail-cursor-stale.js";

const FileCursor = Schema.String.check(
  Schema.isPattern(
    /^b[1-9][0-9]{0,15}\.[0-9a-z]{1,13}\.[0-9a-z]{1,13}\.-?[0-9a-z]{1,13}$/u
  )
);

const SignedTailPage = Schema.Struct({
  ...BoxTailResult.members[0].fields,
  entries: Schema.Array(
    Schema.Struct({ ...PeonTailEntry.fields, id: FileCursor })
  ).check(Schema.isMaxLength(200)),
});

export const SignedBoxTailResult = Schema.Union([
  SignedTailPage,
  BoxTailResult.members[1],
]);

const tailPeonContract = defineContract("tailPeon", {
  annotations: legacyTailPeonContract.annotations,
  description:
    "Read managed Pi activity over the signed link. Pass the file-bound entry id unchanged as sinceId to resume. Never wakes a box.",
  failure: Schema.Union([
    ...legacyTailPeonContract.failure.members,
    BoxTailCursorStale.annotate({ httpApiStatus: 409 }),
  ]),
  input: Schema.Struct({
    ...legacyTailPeonContract.input.fields,
    sinceId: Schema.optionalKey(
      Schema.Union([
        FileCursor,
        legacyTailPeonContract.input.fields.sinceId.schema,
      ])
    ),
  }),
  output: Schema.Union([
    Schema.Struct({
      ...legacyTailPeonContract.output.members[0].fields,
      ...SignedTailPage.fields,
    }),
    legacyTailPeonContract.output.members[1],
  ]),
});

export class SignedTail extends Context.Service<
  SignedTail,
  {
    readonly read: (
      input: typeof tailPeonContract.input.Type
    ) => Effect.Effect<
      typeof tailPeonContract.output.Type,
      typeof tailPeonContract.failure.Type
    >;
  }
>()("@mischief/worker/SignedTail") {}

export const signedTailPeon = implement(tailPeonContract, (input) =>
  SignedTail.use((tail) => tail.read(input))
);
