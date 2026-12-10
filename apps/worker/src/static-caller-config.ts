import { Document } from "@rat-king/mailbox-client/auth";
import { Schema } from "effect";

export const StaticCallerDocuments = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      ...Document.fields,
      mischief: Schema.optionalKey(
        Schema.Struct({
          lxms: Schema.optionalKey(
            Schema.Array(
              Schema.String.check(
                Schema.isPattern(/^sh\.mschf\.mischief\.[a-z][a-zA-Z0-9]*$/u)
              )
            )
          ),
        })
      ),
    })
  )
);
