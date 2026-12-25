import { IsoInstant } from "@mischief/core";
import { DateTime, Option, Schema } from "effect";

export const LONGEST_SCAN_DAYS = 21;

const LONGEST_SCAN_MS = LONGEST_SCAN_DAYS * 86_400_000;

const readInstant = Schema.decodeUnknownOption(IsoInstant);

export const scanEnd = (until: string | undefined, now: number) =>
  readInstant(until).pipe(
    Option.map((instant) => Date.parse(instant)),
    Option.filter((end) => end - now <= LONGEST_SCAN_MS)
  );

export class ListedScanEndRefused extends Schema.TaggedError<ListedScanEndRefused>()(
  "ListedScanEndRefused",
  { given: Schema.String, now: Schema.Finite }
) {
  override get message() {
    const latest = DateTime.formatIso(
      DateTime.makeUnsafe(this.now + LONGEST_SCAN_MS)
    );

    return `MISCHIEF_LISTED_SCAN_UNTIL="${this.given}" is refused: MISCHIEF_LISTED_SCAN=log slows every submission, so it needs an end time within ${LONGEST_SCAN_DAYS} days. Set MISCHIEF_LISTED_SCAN_UNTIL to a UTC time written like 2027-01-09T04:00:00Z and no later than ${latest}, or set MISCHIEF_LISTED_SCAN=off, then build again`;
  }
}
