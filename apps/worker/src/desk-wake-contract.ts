import { defineContract } from "@mischief/capability/contract";
import { DeskInspection, DeskName } from "@mischief/core/desk-wake";
import { Schema } from "effect";

export class InspectFailed extends Schema.TaggedError<
  InspectFailed,
  { readonly brand: unique symbol }
>()("InspectDeskWakeFailed", {
  reason: Schema.String,
}) {}

export const inspectDeskWake = defineContract("inspectDeskWake", {
  annotations: { idempotent: true, readOnly: true },
  description:
    "Read the desk wake state, last message, attempts and next alarm",
  failure: InspectFailed,
  input: Schema.Struct({ name: DeskName }),
  output: DeskInspection,
});
