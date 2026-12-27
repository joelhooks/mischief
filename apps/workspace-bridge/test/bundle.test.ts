import { Buffer } from "node:buffer";
// @effect-diagnostics nodeBuiltinImport:off -- This host filesystem fixture intentionally uses Node primitives to create hostile file shapes.
// @effect-diagnostics asyncFunction:off -- The fixture uses native Promise APIs to arrange filesystem races and special files.
import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  symlink,
  truncate,
  writeFile,
  open,
  rename,
  link,
  appendFile,
  rm,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";

import { readPacketBundle, readPacketDescriptor } from "../src/box/bundle.js";

// SAFETY: execFile's promisified callback returns stdout and stderr strings.
// oxlint-disable-next-line typescript/strict-void-return -- The promisified child-process callback is typed as a value-returning promise.
const execFileAsync = promisify(execFile) as (
  file: string,
  args: readonly string[]
) => Promise<{ readonly stderr: string; readonly stdout: string }>;

const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

const fixture = () =>
  Effect.acquireRelease(
    promise(async () => await mkdtemp(path.join(tmpdir(), "mischief-bundle-"))),
    (root) =>
      promise(async () => {
        await rm(root, { recursive: true, force: true });
      })
  );

const refused = (effect: ReturnType<typeof readPacketBundle>) =>
  Effect.flip(effect);

it.effect.each(["grow", "shrink", "rewrite", "replace"] as const)(
  "refuses a packet descriptor after %s",
  (change) =>
    Effect.gen(function* mutation() {
      const root = yield* fixture();
      const packet = path.join(root, "packet.bundle");
      yield* promise(async () => {
        await writeFile(packet, "before");
        await utimes(packet, 1, 1);
      });

      const handle = yield* Effect.acquireRelease(
        promise(async () => await open(packet, "r")),
        (file) =>
          promise(async () => {
            await file.close();
          })
      );

      const mutations = {
        grow: async () => {
          await appendFile(packet, "more");
        },
        shrink: async () => {
          await truncate(packet, 1);
        },
        rewrite: async () => {
          await writeFile(packet, "change");
        },
        replace: async () => {
          await writeFile(`${packet}.next`, "change");
          await rename(`${packet}.next`, packet);
        },
      };

      vi.spyOn(handle, "stat").mockImplementationOnce(async () => {
        const before = await handle.stat({ bigint: true });
        await mutations[change]();

        return before;
      });

      const failure = yield* Effect.flip(readPacketDescriptor(handle));

      expect(failure.code).toBe("BundleChanged");
    })
);

it.effect("refuses a real character device descriptor", () =>
  Effect.gen(function* device() {
    const handle = yield* Effect.acquireRelease(
      promise(async () => await open("/dev/null", "r")),
      (file) =>
        promise(async () => {
          await file.close();
        })
    );

    expect((yield* Effect.flip(readPacketDescriptor(handle))).code).toBe(
      "BundleNotRegular"
    );
  })
);

it.effect("refuses a multiply-linked bundle inode", () =>
  Effect.gen(function* hardLink() {
    const root = yield* fixture();
    yield* promise(async () => {
      await mkdir(path.join(root, "home"));
      await writeFile(path.join(root, "elsewhere"), "private");
      await link(
        path.join(root, "elsewhere"),
        path.join(root, "home", "packet.bundle")
      );
    });
    expect((yield* refused(readPacketBundle(root))).code).toBe("BundleUnsafe");
  })
);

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

    expect(failure._tag).toBe("PeonBundleRefused");
    expect(failure.code).toBe("BundleUnsafe");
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

    expect(failure._tag).toBe("PeonBundleRefused");
    expect(failure.code).toBe("BundleUnsafe");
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

    expect(failure._tag).toBe("PeonBundleRefused");
    expect(failure.code).toBe("BundleNotRegular");
  })
);

it.effect("reads an exact 5 MiB packet.bundle", () =>
  Effect.gen(function* test() {
    const root = yield* fixture();
    const packet = path.join(root, "home", "packet.bundle");
    const bytes = Buffer.alloc(5 * 1024 * 1024, 7);
    yield* promise(async () => {
      await mkdir(path.dirname(packet));
      await writeFile(packet, bytes);
    });
    const result = yield* readPacketBundle(root);

    expect(result.size).toBe(bytes.length);
    expect(Buffer.from(result.bytes, "base64").equals(bytes)).toBe(true);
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

    expect(failure._tag).toBe("PeonBundleRefused");
    expect(failure.code).toBe("BundleTooLarge");
    expect(failure.size).toBe(5 * 1024 * 1024 + 1);
  })
);

it.effect("opens a FIFO without blocking and refuses it before reading", () =>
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

    expect(failure._tag).toBe("PeonBundleRefused");
    expect(failure.code).toBe("BundleNotRegular");
  })
);
