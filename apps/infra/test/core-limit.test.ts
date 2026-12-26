import { fileURLToPath } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import type { UnitProps } from "@rat-king/alchemy-nest";
import { Effect, FileSystem, Path } from "effect";

import { deskHostUnit } from "../desk-wake-config.ts";
import { peonBoxUnits } from "../peon-box-unit.ts";
import { mischiefUnits, opusBridgeUnit } from "../units.ts";
import {
  peonProxyUnit,
  workspaceBridgeUnit,
} from "../workspace-bridge-unit.ts";

const repository = fileURLToPath(new URL("../../..", import.meta.url));

const unscanned: ReadonlySet<string> = new Set([
  "dist",
  "node_modules",
  "test",
]);

const host = { home: "/home/fixture" };

const entry = "/opt/mischief/main.js";

const renderedUnits: readonly UnitProps[] = [
  deskHostUnit(host, entry),
  opusBridgeUnit(host, entry),
  ...peonBoxUnits(host, {
    archive: {},
    boxEntry: entry,
    mount: "/srv/peon-volume",
    proxyEntry: entry,
  }),
  peonProxyUnit(host, entry),
  workspaceBridgeUnit(host, entry),
];

const coreLimitsIn = (text: string) =>
  [...text.matchAll(/^LimitCORE=(?<limit>.*)$/gmu)].map(
    ({ groups }) => groups?.limit
  );

const serviceLimits = (unit: UnitProps) =>
  unit.sections.flatMap(({ lines, name }) =>
    name === "Service"
      ? lines.flatMap(([key, value]) => (key === "LimitCORE" ? [value] : []))
      : []
  );

const filesUnder = (
  directory: string
): Effect.Effect<readonly string[], never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* filesUnderDirectory() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = yield* fs.readDirectory(directory);

    const nested = yield* Effect.forEach(
      names.filter((name) => !unscanned.has(name)),
      (name) => {
        const file = path.join(directory, name);

        return fs
          .stat(file)
          .pipe(
            Effect.flatMap(({ type }) =>
              type === "Directory" ? filesUnder(file) : Effect.succeed([file])
            )
          );
      }
    );

    return nested.flat();
  }).pipe(Effect.orDie);

const readAll = Effect.fnUntraced(function* readAll(extension: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const files = yield* Effect.forEach(
    ["apps", "packages", "scripts"],
    (directory) => filesUnder(path.join(repository, directory))
  );

  return yield* Effect.forEach(
    files.flat().filter((file) => file.endsWith(extension)),
    (file) =>
      fs
        .readFileString(file)
        .pipe(Effect.map((text) => [path.basename(file), text] as const))
  );
});

it.effect(
  "every service unit this repo renders stops the crash handler, and a unit named anywhere in the source is one of them",
  () =>
    Effect.gen(function* everyRenderedUnit() {
      expect(
        Object.fromEntries(
          renderedUnits.map((unit) => [unit.name, serviceLimits(unit)])
        )
      ).toEqual(
        Object.fromEntries(renderedUnits.map(({ name }) => [name, ["1"]]))
      );

      const sources = yield* readAll(".ts");

      const named = sources.flatMap(([, text]) =>
        [...text.matchAll(/["'`](?<unit>[^\s"'`]+\.service)["'`]/gu)].map(
          ({ groups }) => groups?.unit
        )
      );

      expect(
        new Set(named),
        "Add the new unit to renderedUnits in this test so its LimitCORE is checked."
      ).toEqual(new Set(renderedUnits.map(({ name }) => name)));
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "every checked-in service file and every transient unit a script starts stops the crash handler",
  () =>
    Effect.gen(function* everyInstalledUnit() {
      const services = yield* readAll(".service");

      expect(services.map(([name]) => name)).toContain(
        "mischief-research-egress.service"
      );
      expect(
        Object.fromEntries(
          services.map(([name, text]) => [name, coreLimitsIn(text)])
        )
      ).toEqual(Object.fromEntries(services.map(([name]) => [name, ["1"]])));

      const scripts = yield* readAll(".sh");

      const transient = scripts.flatMap(([name, text]) =>
        text
          .replaceAll("\\\n", " ")
          .split("\n")
          .filter((line) => line.includes("systemd-run "))
          .map((line) => [name, line] as const)
      );

      expect(transient.map(([name]) => name)).toContain("check-credential.sh");
      expect(
        transient.filter(([, line]) => !/ -p LimitCORE=1 /u.test(line))
      ).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "only the units the storage dependency renders still lack the limit",
  () =>
    Effect.sync(() => {
      const missing = mischiefUnits({
        dataRoot: "/data/planner",
        home: host.home,
        ssh: "planner@node",
        tailnetIPv4: "192.0.2.7",
      }).flatMap(({ path, text }) =>
        path.endsWith(".service") && coreLimitsIn(text).at(-1) !== "1"
          ? [path.split("/").at(-1)]
          : []
      );

      expect(
        missing,
        "The dependency owns these units. Remove a name here once it sets LimitCORE=1."
      ).toEqual([
        "mischief-celld.service",
        "mischief-seaweedfs.service",
        "mischief-storage-retention.service",
        "mischief-storage-grow.service",
      ]);
    })
);
