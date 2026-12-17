import { BoxTailResult, PeonTailEntry, PeonTailQuery } from "@mischief/core";
import { Schema } from "effect";

const FileCursor = Schema.String.check(Schema.isMaxLength(60));

export const SignedTailQuery = Schema.Struct({
  ...PeonTailQuery.fields,
  sinceId: Schema.optionalKey(FileCursor),
});

export const BoxTailWireResult = Schema.Union([
  BoxTailResult.members[0],
  BoxTailResult.members[1],
  Schema.Struct({
    ...BoxTailResult.members[0].fields,
    entries: Schema.Array(
      Schema.Struct({ ...PeonTailEntry.fields, id: FileCursor })
    ).check(Schema.isMaxLength(200)),
  }),
]);
