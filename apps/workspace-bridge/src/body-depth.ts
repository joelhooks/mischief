import { Predicate } from "effect";

import type { ModelBodySchema } from "./model-spend.js";
import { refusal } from "./protocol.js";

const MAX_BODY_DEPTH = 256;

const nestedDeeply = (body: typeof ModelBodySchema.Type) => {
  let level: unknown[] = [body];

  for (let depth = 0; depth < MAX_BODY_DEPTH; depth += 1) {
    level = level.flatMap((value) =>
      Predicate.isObjectOrArray(value) ? Object.values(value) : []
    );

    if (level.length === 0) {
      return false;
    }
  }

  return true;
};

export const depthRefusal = (body: typeof ModelBodySchema.Type) =>
  nestedDeeply(body)
    ? refusal(
        `Refused the request body as a whole: it nests JSON deeper than ${MAX_BODY_DEPTH} levels. Flatten the tool arguments or content and retry.`,
        403
      )
    : null;
