import { Console, Effect, Schema } from "effect";

import { CallerGenerationRefused } from "./caller-directory.ts";
import { generateCallersFile } from "./generate-callers.ts";

const FileArg = Schema.String.check(Schema.isMinLength(1));

const Args = Schema.Union([
  Schema.Tuple([FileArg, FileArg, FileArg]),
  Schema.Tuple([FileArg, FileArg, FileArg, FileArg, FileArg]),
]);

export const generateCallersCommand = Effect.fn("generateCallersCommand")(
  function* generateCallersCommand(args: readonly string[]) {
    const [directory, seed, out, reserved, extras] =
      yield* Schema.decodeUnknownEffect(Args)(args).pipe(
        Effect.mapError(
          () =>
            new CallerGenerationRefused({
              message:
                "Use pnpm --filter @mischief/infra generate-callers <snapshot-dir-or-directory-export.json> <legacy-seed.json> <new-output.json> [<reserved-documents.json> <extra-documents.json>]",
            })
        )
      );

    const counts = yield* generateCallersFile(
      directory,
      seed,
      out,
      reserved === undefined || extras === undefined
        ? undefined
        : { reserved, extras }
    );

    yield* Console.log(JSON.stringify(counts));
  }
);
