import { Schema } from "effect";

export class InvalidRestoreReceipt extends Schema.TaggedError<
  InvalidRestoreReceipt,
  { readonly brand: unique symbol }
>()("InvalidRestoreReceipt", { message: Schema.String }) {}
