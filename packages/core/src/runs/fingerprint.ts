import { Array as Arr, Effect, Option, Predicate, Schema } from "effect";
import * as Digest from "effect/crypto/Digest";
import { Hex } from "effect/encoding";
import type { AnyActor } from "xstate";

export const canonical = (value: Schema.Json): string => {
  if (Arr.isArray<Schema.Json>(value)) {
    return `[${value.map((item) => canonical(item)).join(",")}]`;
  }

  if (
    Predicate.isNull(value) ||
    Predicate.isString(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBoolean(value)
  ) {
    return JSON.stringify(value);
  }

  const fields = Object.entries(value)
    .toSorted(([left], [right]) => (left < right ? -1 : 1))
    .map(([name, field]) => `${JSON.stringify(name)}:${canonical(field)}`);

  return `{${fields.join(",")}}`;
};

export const fingerprintOf = (
  crypto: Digest.Digest["Service"],
  value: Schema.Json
) =>
  Effect.gen(function* fingerprint() {
    const digest = yield* crypto.digest(
      Digest.sha256,
      new TextEncoder().encode(canonical(value))
    );

    return Hex.encode(digest);
  }).pipe(Effect.orDie);

const ActorStepSchema = Schema.Struct({
  options: Schema.Struct({ input: Schema.Unknown, src: Schema.String }),
});

const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json)
);

export const stepOf = (actor: AnyActor): Schema.Json =>
  Schema.decodeUnknownOption(ActorStepSchema)(actor).pipe(
    Option.flatMap(({ options }) =>
      decodeJson(JSON.stringify({ input: options.input, src: options.src }))
    ),
    Option.getOrElse((): Schema.Json => null)
  );
