// @effect-diagnostics nodeBuiltinImport:off -- This host filesystem fixture intentionally uses Node primitives to create hostile file shapes.
// @effect-diagnostics asyncFunction:off -- The fixture uses native Promise APIs to arrange filesystem races and special files.
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { readPacketBundle } from "../src/box/bundle.js";

// SAFETY: execFile's promisified callback returns stdout and stderr strings.
// oxlint-disable-next-line typescript/strict-void-return -- The promisified child-process callback is typed as a value-returning promise.
const execFileAsync = promisify(execFile) as (
  file: string,
  args: readonly string[]
) => Promise<{ readonly stderr: string; readonly stdout: string }>;

const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

const fixture = () =>
  promise(async () => await mkdtemp(path.join(tmpdir(), "mischief-bundle-")));

const refused = (effect: ReturnType<typeof readPacketBundle>) =>
  Effect.flip(effect);

it.effect("reads packet.bundle as one stable regular file", () =>
  Effect.gen(function* test() {
    const root = yield* fixture();
    yield* promise(async () => {
      await mkdir(path.join(root, "home"));
    });
    yield* promise(async () => {
      await writeFile(path.join(root, "home", "packet.bundle"), "bundle bytes");
    });
    const result = yield* readPacketBundle(root);

    expect(result.size).toBe(12);
    expect(result.bytes).toBe(Buffer.from("bundle bytes").toString("base64"));
    expect(result.sha256).toBe(
      "f40a912044d47ea7c32f37340db4fd5eb853ffb8fcd983f605d9eb4f8b02fbc2"
    );
  })
);

it.effect("refuses a packet.bundle symlink", () =>
  Effect.gen(function* test() {
    const root = yield* fixture();
    yield* promise(async () => {
      await mkdir(path.join(root, "home"));
    });
    yield* promise(async () => {
      await writeFile(path.join(root, "outside"), "secret");
    });
    yield* promise(async () => {
      await symlink(
        path.join(root, "outside"),
        path.join(root, "home", "packet.bundle")
      );
    });
    const failure = yield* refused(readPacketBundle(root));

    expect(failure._tag).toBe("BridgeFailure");
  })
);

it.effect("refuses a symlinked box home", () =>
  Effect.gen(function* test() {
    const root = yield* fixture();
    const outside = path.join(root, "outside");
    yield* promise(async () => {
      await mkdir(outside);
    });
    yield* promise(async () => {
      await writeFile(path.join(outside, "packet.bundle"), "secret");
    });
    yield* promise(async () => {
      await symlink(outside, path.join(root, "home"));
    });
    const failure = yield* refused(readPacketBundle(root));

    expect(failure._tag).toBe("BridgeFailure");
  })
);

it.effect("refuses a directory packet.bundle", () =>
  Effect.gen(function* test() {
    const root = yield* fixture();
    yield* promise(async () => {
      await mkdir(path.join(root, "home", "packet.bundle"), {
        recursive: true,
      });
    });
    const failure = yield* refused(readPacketBundle(root));

    expect(failure._tag).toBe("BridgeFailure");
  })
);

it.effect("refuses a sparse packet.bundle over the limit", () =>
  Effect.gen(function* test() {
    const root = yield* fixture();
    const packet = path.join(root, "home", "packet.bundle");
    yield* promise(async () => {
      await mkdir(path.dirname(packet));
    });
    yield* promise(async () => {
      await writeFile(packet, "");
    });
    yield* promise(async () => {
      await truncate(packet, 5 * 1024 * 1024 + 1);
    });
    const failure = yield* refused(readPacketBundle(root));

    expect(failure._tag).toBe("BridgeFailure");
  })
);

it.effect("refuses a FIFO packet.bundle without opening it", () =>
  Effect.gen(function* test() {
    const root = yield* fixture();
    const packet = path.join(root, "home", "packet.bundle");
    yield* promise(async () => {
      await mkdir(path.dirname(packet));
    });
    yield* promise(async () => {
      await execFileAsync("mkfifo", [packet]);
    });
    const failure = yield* refused(readPacketBundle(root));

    expect(failure._tag).toBe("BridgeFailure");
  })
);
