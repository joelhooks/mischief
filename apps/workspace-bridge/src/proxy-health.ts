import { defineContract } from "@mischief/capability/contract";
import { implement } from "@mischief/capability/implement";
import { Effect, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { ProxyHealth } from "./protocol.js";

const proxyModelHealthContract = defineContract("proxyModelHealth", {
  annotations: { idempotent: true, readOnly: true },
  description:
    "Report the models served by this peon proxy and any gaps in its configured list",
  failure: Schema.Never,
  input: Schema.Struct({}),
  output: ProxyHealth,
});

export const proxyHealthRoute = <R>(
  read: Effect.Effect<typeof ProxyHealth.Type, never, R>
) => {
  const check = implement(proxyModelHealthContract, () => read);

  return HttpRouter.add(
    "GET",
    "/healthz",
    check
      .handler({})
      .pipe(Effect.map((result) => HttpServerResponse.jsonUnsafe(result)))
  );
};
