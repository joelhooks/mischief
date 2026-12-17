// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect FileSystem does not offer O_NOFOLLOW or O_NONBLOCK for opening untrusted box files.
import { constants } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Descriptor-relative Linux reads must pin the box and home directories without following symlinks.
import { open } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The pinned descriptors come from Node's flag-aware open API.
import type { FileHandle } from "node:fs/promises";

import {
  peonTailDefaultEntries,
  peonTailPageEntryBudget,
  tailJsonBytes,
} from "@mischief/core";
import type { BoxTailResult, PeonTailQuery } from "@mischief/core";
import { Effect, Option, Schema } from "effect";

import { refusal } from "../protocol.js";
import { primaryPiSession } from "./archive-source.js";
import { BoxTailCursorStale } from "./tail-cursor-stale.js";
import { summarizeTailEntry } from "./tail-entry.js";

const scanBytes = 1024 * 1024;

const lineFeed = 10;

const IoError = Schema.Struct({ code: Schema.String });

const ioFailure = (error: Option.Option<typeof IoError.Type>) =>
  Option.exists(error, ({ code }) => code === "ENOENT")
    ? ("no-session" as const)
    : refusal(
        "Managed Pi session could not be read safely. Check the box home before retrying tailPeon.",
        503
      );

type TailPage = Extract<typeof BoxTailResult.Type, { status: "tail" }>;

type CursorFor = (offset: number) => string;

const staleCursor = () =>
  new BoxTailCursorStale({
    status: 409,
    message:
      "The acknowledged cursor no longer identifies a complete record in this session. Call tailPeon without sinceId to get a fresh page and cursor.",
  });

const summarize = (
  buffer: Buffer,
  start: number,
  query: typeof PeonTailQuery.Type,
  cursorFor: CursorFor
): TailPage => {
  const entries: TailPage["entries"][number][] = [];
  const first = start === 0 ? 0 : buffer.indexOf(lineFeed) + 1;

  const since =
    query.sinceId === undefined ? 0 : Number(query.sinceId.slice(1));

  const limit = query.entries ?? peonTailDefaultEntries;
  let end = buffer.lastIndexOf(lineFeed);
  let remaining = peonTailPageEntryBudget;

  if (start > 0 && first === 0) {
    return {
      entries,
      status: "tail",
      truncated: start + buffer.length > since,
    };
  }

  while (end >= first && start + end + 1 > since && entries.length < limit) {
    const begin = end === 0 ? 0 : buffer.lastIndexOf(lineFeed, end - 1) + 1;

    if (end > begin) {
      const entry = summarizeTailEntry(
        buffer.subarray(begin, end),
        cursorFor(start + end + 1)
      );

      const bytes = tailJsonBytes(JSON.stringify(entry)) + 1;

      if (bytes > remaining) {
        break;
      }

      entries.push(entry);
      remaining -= bytes;
    }

    end = begin - 1;
  }

  return {
    entries: entries.toReversed(),
    status: "tail",
    truncated: start + Math.max(first, end + 1) > since,
  };
};

const summarizeForward = (
  buffer: Buffer,
  offset: number,
  query: typeof PeonTailQuery.Type,
  more: boolean,
  cursorFor: CursorFor
): TailPage => {
  const entries: TailPage["entries"][number][] = [];
  const limit = query.entries ?? peonTailDefaultEntries;
  let remaining = peonTailPageEntryBudget;
  let begin = 1;

  while (begin < buffer.length) {
    const end = buffer.indexOf(lineFeed, begin);

    if (end === -1) {
      break;
    }

    if (end > begin) {
      const entry = summarizeTailEntry(
        buffer.subarray(begin, end),
        cursorFor(offset + end)
      );

      const bytes = tailJsonBytes(JSON.stringify(entry)) + 1;

      if (entries.length === limit || bytes > remaining) {
        return { entries, status: "tail", truncated: true };
      }

      entries.push(entry);
      remaining -= bytes;
    }

    begin = end + 1;
  }

  return { entries, status: "tail", truncated: more };
};

const sessionIo = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    // oxlint-disable-next-line typescript/promise-function-async -- Do not pass Effect's AbortSignal as an argument to bound Node I/O methods.
    try: () => operation(),
    catch: (error) => ioFailure(Schema.decodeUnknownOption(IoError)(error)),
  });

const readChunk = Effect.fn("Tail.readChunk")(function* readChunk(
  session: FileHandle,
  position: number,
  length: number
) {
  const buffer = Buffer.alloc(length);

  const { bytesRead } = yield* sessionIo(
    session.read.bind(session, { buffer, position })
  );

  if (bytesRead !== length) {
    return yield* refusal(
      "Managed Pi session changed during the read. Retry tailPeon.",
      503
    );
  }

  return buffer;
});

const resumePage = Effect.fn("Tail.resumePage")(function* resumePage(
  session: FileHandle,
  offset: number,
  size: number,
  query: typeof PeonTailQuery.Type,
  cursorFor: CursorFor
) {
  let start = offset - 1;
  const boundary = yield* readChunk(session, start, 1);

  if (boundary[0] !== lineFeed) {
    return yield* staleCursor();
  }

  while (start < size) {
    const length = Math.min(scanBytes, size - start);
    const buffer = yield* readChunk(session, start, length);
    const next = start + length;

    const page = summarizeForward(
      buffer,
      start + 1,
      query,
      next < size,
      cursorFor
    );

    if (page.entries.length > 0 || !page.truncated) {
      return page;
    }

    const lastBoundary = buffer.lastIndexOf(lineFeed);

    if (lastBoundary > 0) {
      start += lastBoundary;
      continue;
    }

    return yield* oversizedRecord(session, start + 1, next, size, cursorFor);
  }

  return { entries: [], status: "tail", truncated: false } satisfies TailPage;
});

const oversizedRecord = Effect.fn("Tail.oversizedRecord")(
  function* oversizedRecord(
    session: FileHandle,
    start: number,
    scanned: number,
    size: number,
    cursorFor: CursorFor
  ) {
    for (let position = scanned; position < size; position += scanBytes) {
      const chunk = yield* readChunk(
        session,
        position,
        Math.min(scanBytes, size - position)
      );

      const newline = chunk.indexOf(lineFeed);

      if (newline !== -1) {
        const end = position + newline;

        return {
          entries: [
            { bytes: end - start, id: cursorFor(end + 1), type: "blob" },
          ],
          status: "tail",
          truncated: end + 1 < size,
        } satisfies TailPage;
      }
    }

    return { entries: [], status: "tail", truncated: false } satisfies TailPage;
  }
);

const opened = (path: string, flags: number) =>
  Effect.acquireRelease(
    sessionIo(open.bind(undefined, path, flags)),
    (handle) => sessionIo(handle.close.bind(handle)).pipe(Effect.ignore)
  );

const directoryFlags =
  // oxlint-disable-next-line eslint/no-bitwise -- Node open accepts an OR mask of independent POSIX flags.
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

const fileFlags =
  // oxlint-disable-next-line eslint/no-bitwise -- Do not follow links or let a FIFO block the manager.
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const anchoredAt = (directory: FileHandle, name: string) =>
  `/proc/self/fd/${directory.fd}/${name}`;

export const readSessionTail = (
  boxDirectory: string,
  query: typeof PeonTailQuery.Type,
  mode?: "resume"
) =>
  Effect.gen(function* readTail() {
    const box = yield* opened(boxDirectory, directoryFlags);
    const home = yield* opened(anchoredAt(box, "home"), directoryFlags);

    const session = yield* opened(
      anchoredAt(home, primaryPiSession),
      fileFlags
    );

    const stat = yield* sessionIo(
      // @effect-diagnostics-next-line asyncFunction:off -- The promise thunk preserves the exact bigint overload for file identity.
      async () => await session.stat({ bigint: true })
    );

    const size = Number(stat.size);

    if (!stat.isFile() || !Number.isSafeInteger(size) || size < 0) {
      return yield* refusal(
        "Managed Pi session is not a regular file. Check the box home before retrying tailPeon.",
        503
      );
    }

    const identity = [stat.dev, stat.ino, stat.birthtimeNs]
      .map((part) => part.toString(36))
      .join(".");

    const cursorFor: CursorFor = (offset) =>
      mode === "resume" ? `b${offset}.${identity}` : `b${offset}`;

    if (mode === "resume" && query.sinceId !== undefined) {
      const offset = Number(query.sinceId.split(".", 1)[0]?.slice(1));

      if (
        !Number.isSafeInteger(offset) ||
        offset <= 0 ||
        offset > size ||
        cursorFor(offset) !== query.sinceId
      ) {
        return yield* staleCursor();
      }

      return yield* resumePage(session, offset, size, query, cursorFor);
    }

    const start = Math.max(0, size - scanBytes);
    const buffer = yield* readChunk(session, start, size - start);

    return summarize(buffer, start, query, cursorFor);
  }).pipe(
    Effect.scoped,
    Effect.catchIf(
      (error) => error === "no-session",
      (reason) =>
        Effect.succeed<typeof BoxTailResult.Type>({
          reason,
          status: "not-live",
        })
    )
  );
