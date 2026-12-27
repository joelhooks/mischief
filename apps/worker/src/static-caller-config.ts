import { Document } from "@rat-king/mailbox-client/auth";
import { Schema, SchemaGetter } from "effect";

import { NSID_PREFIX } from "./service-auth.js";
import { staticRoutes } from "./static-routes.js";

const staticLxms = new Set(
  Array.from(staticRoutes.keys(), (name) => `${NSID_PREFIX}${name}`)
);

const callerDocuments = (lxms: Schema.Codec<readonly string[]>) =>
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        ...Document.fields,
        mischief: Schema.optionalKey(
          Schema.Struct({
            lxms: Schema.optionalKey(lxms),
          })
        ),
      })
    )
  );

export const StaticCallerDocuments = callerDocuments(
  Schema.Array(
    Schema.String.check(
      Schema.makeFilter((lxm) =>
        staticLxms.has(lxm)
          ? undefined
          : `Unknown static caller lxm ${JSON.stringify(lxm)}. Use the exact lxm of a routed Mischief capability, then retry the plan.`
      )
    )
  ).check(
    Schema.isMinLength(1, {
      message:
        "An empty static caller lxm grant would refuse every route. List at least one routed Mischief lxm, then retry the plan.",
    })
  )
);

export const RuntimeCallerDocuments = callerDocuments(
  Schema.Array(Schema.String).pipe(
    Schema.decode({
      decode: SchemaGetter.transform((names) =>
        names.filter((name) => staticLxms.has(name))
      ),
      encode: SchemaGetter.passthrough(),
    })
  )
);
