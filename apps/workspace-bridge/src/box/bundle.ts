// @effect-diagnostics-next-line nodeBuiltinImport:off -- The returned digest is part of the bundle receipt and must use SHA-256.
import { createHash } from "node:crypto";
// @effect-diagnostics asyncFunction:off -- Node file descriptors are the safe primitive for untrusted box files.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Descriptor-relative reads need Node's O_NOFOLLOW and O_NONBLOCK flags for untrusted box files.
import { constants } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The bundle must be opened relative to a pinned home directory descriptor.
import { open } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The pinned descriptors are typed from Node's file handle API.
import type { FileHandle } from "node:fs/promises";

import { Effect, Option, Schema } from "effect";

import { refusal } from "../protocol.js";

export const packetBundleLimit = 5 * 1024 * 1024;

const IoError = Schema.Struct({ code: Schema.String });

const ioFailure = (error: Option.Option<typeof IoError.Type>) =>
  Option.exists(error, ({ code }) => code === "ENOENT")
    ? refusal(
        "No packet.bundle exists for this box. Finish the job and leave /home/peon/packet.bundle, then retry readPeonBundle.",
        404
      )
    : refusal(
        "Packet bundle could not be read safely. Inspect the box and retry readPeonBundle.",
        503
      );

const io = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    // oxlint-disable-next-line typescript/promise-function-async -- Keep the abort signal out of bound Node file operations.
    try: () => operation(),
    catch: (error) => ioFailure(Schema.decodeUnknownOption(IoError)(error)),
  });

const opened = (path: string, flags: number) =>
  Effect.acquireRelease(
    io(async () => await open(path, flags)),
    (handle) => io(handle.close.bind(handle)).pipe(Effect.ignore)
  );

const directoryFlags =
  // oxlint-disable-next-line eslint/no-bitwise -- Node open accepts an OR mask of independent POSIX flags.
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

const fileFlags =
  // oxlint-disable-next-line eslint/no-bitwise -- Do not follow links or let a FIFO block the manager.
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const anchoredAt = (directory: FileHandle, name: string) =>
  `/proc/self/fd/${directory.fd}/${name}`;

const readAt = (
  packet: FileHandle,
  buffer: Buffer,
  offset: number,
  length: number
) =>
  io(
    async () => await packet.read({ buffer, offset, length, position: offset })
  );

const sameFile = (
  before: NonNullable<Awaited<ReturnType<FileHandle["stat"]>>>,
  after: NonNullable<Awaited<ReturnType<FileHandle["stat"]>>>
) =>
  before.dev === after.dev &&
  before.ino === after.ino &&
  before.size === after.size &&
  String(before.mtimeMs) === String(after.mtimeMs) &&
  String(before.ctimeMs) === String(after.ctimeMs);

export const readPacketBundleFromHome = (homePath: string) =>
  Effect.gen(function* readBundle() {
    const home = yield* opened(homePath, directoryFlags);
    const packet = yield* opened(anchoredAt(home, "packet.bundle"), fileFlags);
    const before = yield* io(async () => await packet.stat({ bigint: true }));

    if (before === undefined) {
      return yield* refusal(
        "packet.bundle could not be inspected safely. Retry readPeonBundle.",
        503
      );
    }

    if (!before.isFile()) {
      return yield* refusal(
        "packet.bundle is not a regular file. Replace it with a regular file, then retry readPeonBundle.",
        409
      );
    }

    if (before.size > BigInt(packetBundleLimit)) {
      return yield* refusal(
        `packet.bundle is ${before.size.toString()} bytes, over the 5242880-byte limit. Reduce it and retry readPeonBundle.`,
        413
      );
    }

    const size = Number(before.size);
    const bytes = Buffer.alloc(size);
    let offset = 0;

    while (offset < size) {
      const result = yield* readAt(packet, bytes, offset, size - offset);

      if (result.bytesRead === 0) {
        return yield* refusal(
          "packet.bundle changed during the read. Retry readPeonBundle.",
          409
        );
      }

      offset += result.bytesRead;
    }

    const after = yield* io(async () => await packet.stat({ bigint: true }));

    if (after === undefined || !sameFile(before, after)) {
      return yield* refusal(
        "packet.bundle changed during the read. Retry readPeonBundle.",
        409
      );
    }

    return {
      bytes: bytes.toString("base64"),
      size,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    } as const;
  }).pipe(Effect.scoped);

export const readPacketBundle = (boxDirectory: string) =>
  Effect.gen(function* readBundle() {
    const box = yield* opened(boxDirectory, directoryFlags);

    return yield* readPacketBundleFromHome(anchoredAt(box, "home"));
  }).pipe(Effect.scoped);
