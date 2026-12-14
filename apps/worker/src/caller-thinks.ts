import type { SqlStorage } from "@mischief/plan-run";
import { Result, Schema } from "effect";

export const DEFAULT_CALLER_THINKS = 40;

export const DEFAULT_FLEET_CALLER_THINKS = 8;

export const FLEET_CALLER_THINKS_VAR = "MISCHIEF_FLEET_CALLER_THINKS";

const CALLER_THINKS_VAR = "MISCHIEF_CALLER_THINKS";

export const CALLER_RETRY_MS = 30_000;

const PROJECT_NOTICE_AT = 120;

const GO_NOTICE_AT = 240;

const GO_WINDOW_MS = 60_000;

export class CallerThinksRefused extends Schema.TaggedError<CallerThinksRefused>()(
  "CallerThinksRefused",
  { given: Schema.String, setting: Schema.String, fallback: Schema.Int }
) {
  override get message() {
    return `${this.setting}="${this.given}" is refused: it protects other callers' model capacity, so it must be a positive whole number. Set ${this.setting}=${this.fallback}, or leave it unset for that default, then start the host again`;
  }
}

export const callerThinksFrom = (
  text?: string,
  setting:
    | typeof CALLER_THINKS_VAR
    | typeof FLEET_CALLER_THINKS_VAR = CALLER_THINKS_VAR
) => {
  const fallback =
    setting === FLEET_CALLER_THINKS_VAR
      ? DEFAULT_FLEET_CALLER_THINKS
      : DEFAULT_CALLER_THINKS;

  const given = (text ?? "").trim();

  if (given === "") {
    return Result.succeed(fallback);
  }

  return /^[1-9]\d*$/u.test(given) && Number.isSafeInteger(Number(given))
    ? Result.succeed(Number(given))
    : Result.fail(new CallerThinksRefused({ fallback, given, setting }));
};

const Lease = Schema.Struct({ expires: Schema.Finite });

const Count = Schema.Struct({ count: Schema.Int });

const Crossing = Schema.Struct({
  quiet_until: Schema.Finite,
  serial: Schema.Int,
});

export const ShareNotice = Schema.Struct({
  object_name: Schema.String,
  serial: Schema.Int,
  text: Schema.String,
  to: Schema.String,
});

export const callerThinkLedger = (storage: SqlStorage) => {
  storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS caller_think_leases (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)"
  );
  storage.sql.exec(
    "CREATE INDEX IF NOT EXISTS caller_think_expiry ON caller_think_leases (expires)"
  );
  storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS caller_think_crossing (id INTEGER PRIMARY KEY CHECK (id = 1), quiet_until INTEGER NOT NULL, serial INTEGER NOT NULL)"
  );
  storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS caller_think_notices (serial INTEGER NOT NULL, object_name TEXT NOT NULL, recipient TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (serial, recipient))"
  );

  const clearExpired = (now: number) =>
    storage.sql.exec("DELETE FROM caller_think_leases WHERE expires <= ?", now);

  const crossingOf = () =>
    storage.sql
      .exec(
        "SELECT quiet_until, serial FROM caller_think_crossing WHERE id = 1"
      )
      .toArray()
      .map((row) => Schema.decodeUnknownSync(Crossing)(row))[0];

  const rememberCrossing = (serial: number, quietUntil: number) => {
    storage.sql.exec(
      "INSERT INTO caller_think_crossing (id, quiet_until, serial) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET quiet_until = excluded.quiet_until, serial = excluded.serial",
      quietUntil,
      serial
    );
  };

  const enqueue = (notice: typeof ShareNotice.Type) => {
    storage.sql.exec(
      "INSERT INTO caller_think_notices (serial, object_name, recipient, text) VALUES (?, ?, ?, ?)",
      notice.serial,
      notice.object_name,
      notice.to,
      notice.text
    );
  };

  return {
    acquire: (input: {
      readonly caller: string;
      readonly id: string;
      readonly now: number;
      readonly objectName: string;
      readonly share: number;
      readonly to: readonly string[];
      readonly ttlMs: number;
      readonly key: string;
    }) =>
      storage.transactionSync(() => {
        clearExpired(input.now);

        const [existing] = storage.sql
          .exec(
            "SELECT expires FROM caller_think_leases WHERE id = ?",
            input.id
          )
          .toArray()
          .map((row) => Schema.decodeUnknownSync(Lease)(row));

        if (existing !== undefined) {
          return { acquired: true, expires: existing.expires };
        }

        const [count] = storage.sql
          .exec("SELECT COUNT(*) AS count FROM caller_think_leases")
          .toArray()
          .map((row) => Schema.decodeUnknownSync(Count)(row));

        if ((count?.count ?? 0) < input.share) {
          const expires = input.now + input.ttlMs;
          storage.sql.exec(
            "INSERT INTO caller_think_leases (id, expires) VALUES (?, ?)",
            input.id,
            expires
          );

          return { acquired: true, expires };
        }

        const crossing = crossingOf();

        const fresh =
          crossing === undefined || crossing.quiet_until <= input.now;

        const serial = (crossing?.serial ?? 0) + (fresh ? 1 : 0);
        rememberCrossing(serial, input.now + input.ttlMs);

        if (fresh) {
          const text = `${input.caller} has reached its share of ${input.share} concurrent thinks across runs. ${input.objectName} step ${input.key} is waiting so other callers keep their model capacity. Nothing failed or was refused. The run's alarm retries automatically; inspectRun shows the caller-share hold. This is one notice for this crossing; another is sent only after a full lease period without a share wait.`;

          for (const to of new Set(input.to)) {
            enqueue({ object_name: input.objectName, serial, text, to });
          }
        }

        return { acquired: false, expires: input.now + CALLER_RETRY_MS };
      }),
    observeProject: (input: {
      readonly project: string;
      readonly id: string;
      readonly expires: number;
      readonly now: number;
      readonly ttlMs: number;
    }) => {
      storage.transactionSync(() => {
        clearExpired(input.now);

        if (input.expires <= input.now) {
          return;
        }

        storage.sql.exec(
          "INSERT OR IGNORE INTO caller_think_leases (id, expires) VALUES (?, ?)",
          input.id,
          input.expires
        );

        const over =
          storage.sql
            .exec(
              "SELECT 1 FROM caller_think_leases LIMIT 1 OFFSET ?",
              PROJECT_NOTICE_AT
            )
            .toArray().length > 0;

        if (!over) {
          return;
        }

        const crossing = crossingOf();

        const fresh =
          crossing === undefined || crossing.quiet_until <= input.now;

        const serial = (crossing?.serial ?? 0) + (fresh ? 1 : 0);

        rememberCrossing(serial, input.now + input.ttlMs);

        if (fresh) {
          const text = `Mischief observed more than ${PROJECT_NOTICE_AT} live thinks for project ${input.project}. No work was held or refused by this alarm. Use inspectRun for any run you need to check. Another project notice waits for a full lease period without an over-threshold observation.`;

          for (const to of new Set([`${input.project}/desk`, "peons/desk"])) {
            enqueue({
              object_name: `capacity/project/${input.project}`,
              serial,
              text,
              to,
            });
          }
        }
      });
    },
    observeGo: (kind: "request" | "limited", now: number) => {
      storage.transactionSync(() => {
        storage.sql.exec(
          "CREATE TABLE IF NOT EXISTS opencode_go_requests (at INTEGER PRIMARY KEY, hits INTEGER NOT NULL)"
        );
        storage.sql.exec(
          "DELETE FROM opencode_go_requests WHERE at <= ?",
          now - GO_WINDOW_MS
        );

        const [prior] = storage.sql
          .exec(
            "SELECT COALESCE(SUM(hits), 0) AS count FROM opencode_go_requests"
          )
          .toArray()
          .map((row) => Schema.decodeUnknownSync(Count)(row));

        if (kind === "request") {
          storage.sql.exec(
            "INSERT INTO opencode_go_requests (at, hits) VALUES (?, 1) ON CONFLICT (at) DO UPDATE SET hits = hits + 1",
            now
          );
        }

        const count = prior?.count ?? 0;
        const crossing = crossingOf();
        const quietUntil = crossing?.quiet_until ?? 0;
        const limited = kind === "limited";

        const fresh =
          count < GO_NOTICE_AT &&
          quietUntil <= now &&
          (limited || count + 1 >= GO_NOTICE_AT);

        const serial = (crossing?.serial ?? 0) + (fresh ? 1 : 0);

        if (fresh || limited) {
          rememberCrossing(
            serial,
            limited ? Math.max(now + GO_WINDOW_MS, quietUntil) : quietUntil
          );
        }

        if (fresh) {
          const source = limited
            ? "OpenCode Go returned HTTP 429"
            : `Mischief sent ${count + 1} OpenCode Go requests in a rolling minute`;

          enqueue({
            object_name: "capacity/opencode-go",
            serial,
            text: `${source}. This is a capacity notice, not a cap. Check the provider and use inspectRun to see whether individual runs are waiting.`,
            to: "peons/desk",
          });
        }
      });
    },
    pending: () =>
      storage.sql
        .exec(
          "SELECT serial, object_name, recipient AS `to`, text FROM caller_think_notices ORDER BY serial, recipient LIMIT 1"
        )
        .toArray()
        .map((row) => Schema.decodeUnknownSync(ShareNotice)(row))[0],
    release: (id: string) => {
      storage.sql.exec("DELETE FROM caller_think_leases WHERE id = ?", id);
    },
    sent: (serial: number, to: string) => {
      storage.sql.exec(
        "DELETE FROM caller_think_notices WHERE serial = ? AND recipient = ?",
        serial,
        to
      );
    },
  };
};
