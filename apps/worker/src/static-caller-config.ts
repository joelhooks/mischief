import { Document } from "@rat-king/mailbox-client/auth";
import { Schema } from "effect";

import { NSID_PREFIX } from "./service-auth.js";
import { staticRoutes } from "./static-routes.js";

const staticLxms = new Set(
  Array.from(staticRoutes.keys(), (name) => `${NSID_PREFIX}${name}`)
);

export const StaticCallerDocuments = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      ...Document.fields,
      mischief: Schema.optionalKey(
        Schema.Struct({
          lxms: Schema.optionalKey(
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
          ),
        })
      ),
    })
  )
);
