import { Console, Effect } from "effect";
import { vi } from "vitest";

export const replaceLog = Effect.fnUntraced(function* replaceLog(
  write: (line: string) => void
) {
  const output = yield* Console.Console;

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      vi
        .spyOn(output, "log")
        .mockImplementation((...values: readonly unknown[]) => {
          write(values.join(" "));
        })
    ),
    (mock) =>
      Effect.sync(() => {
        mock.mockRestore();
      })
  );
});
