import { Effect, FileSystem, Path } from "effect";
import { build } from "esbuild";

export const fixtureBundle = Effect.fnUntraced(function* buildFixture(
  fixtureFile: string
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const outfile = path.join(dir, "mail-worker.js");
  yield* Effect.promise(
    // @effect-diagnostics-next-line asyncFunction:off -- esbuild exposes a Promise API.
    async () =>
      await build({
        bundle: true,
        conditions: ["workerd", "worker", "browser", "import"],
        define: { __BUNDLE_COMMIT__: '"test"', __BUNDLE_VERSION__: '"test"' },
        entryPoints: [
          path.resolve(import.meta.dirname, "fixtures", fixtureFile),
        ],
        external: ["cloudflare:*", "node:*"],
        format: "esm",
        logLevel: "warning",
        mainFields: ["module", "main"],
        outfile,
        platform: "neutral",
      })
  );

  return outfile;
});
