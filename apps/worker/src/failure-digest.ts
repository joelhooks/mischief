import { fleetNameOf } from "@mischief/core";
import type { SqlStorage, SqlValue } from "@mischief/plan-run";
import { Clock, Effect, Option, Schema } from "effect";

import { mailConfirmed, SEALED } from "./escalation.js";
import type { CallerMailPorts } from "./escalation.js";
import { recipientReachReason } from "./fleet-mail-policy.js";
import { hashPeonText } from "./peon-crypto.js";

const WINDOW = 300_000;

export interface FailureItem {
  readonly name: string;
  readonly text: string;
  readonly reason: string;
  readonly hold: boolean;
  readonly selfOnly: boolean;
  readonly explicit: string;
}

const Row = Schema.Struct({
  name: Schema.String,
  reason: Schema.String,
  body: Schema.String,
  hold: Schema.Number,
  own: Schema.Number,
  explicit: Schema.String,
  batch: Schema.Number,
  deadline: Schema.Number,
  attempt: Schema.Number,
  fallback: Schema.String,
});

type Item = typeof Row.Type;

const clip = (s: string, n: number) =>
  s.length <= n ? s : `${s.slice(0, n).replace(/[\uD800-\uDBFF]$/u, "")} [cut]`;

const ids = (rows: readonly Item[]) =>
  rows.slice(0, 10).map((row) => row.name.slice(row.name.lastIndexOf("/") + 1));

const summary = (rows: readonly Item[]) => {
  const reasons = new Map<string, number>();

  for (const row of rows) {
    reasons.set(row.reason, (reasons.get(row.reason) ?? 0) + 1);
  }

  return [
    `${rows.length} further failed or stuck Mischief runs in five minutes.`,
    ...Array.from(reasons, ([reason, n]) => `${n} × ${reason}`),
    `Run IDs: ${ids(rows).join(", ")}. Use inspectRun for details.`,
  ].join("\n");
};

export const digestName = (did: string) => `digest:${did}`;

export const digestExists = (storage: SqlStorage) =>
  storage.sql
    .exec("SELECT 1 FROM sqlite_master WHERE name='failure_digest'")
    .toArray().length > 0;

export const failureDigest = (
  ports: Omit<CallerMailPorts, "objectName"> & {
    readonly targets: readonly string[];
    readonly arm: (at: number) => Effect.Effect<void>;
  }
) => {
  const sql = (q: string, ...params: SqlValue[]) =>
    ports.storage.sql.exec(q, ...params).toArray();

  sql(
    "CREATE TABLE IF NOT EXISTS failure_digest (name TEXT PRIMARY KEY, reason TEXT, body TEXT, hold INTEGER, own INTEGER, explicit TEXT, batch INTEGER, deadline INTEGER, wake INTEGER, attempt INTEGER DEFAULT 0, fallback TEXT DEFAULT '')"
  );

  const schedule = Effect.gen(function* schedule() {
    const next = sql("SELECT min(wake) AS at FROM failure_digest")[0]?.at;

    if (Schema.is(Schema.Finite)(next)) {
      yield* ports.arm(next);
    }
  });

  const collect = Effect.fn("FailureDigest.collect")(function* collect(
    item: FailureItem
  ) {
    const { reason } = item;

    const hash =
      reason.length > 160 ? (yield* hashPeonText(reason)).slice(0, 16) : "";

    const key = hash ? `${clip(reason, 160)} #${hash}` : reason;
    const now = yield* Clock.currentTimeMillis;
    sql("DELETE FROM failure_digest WHERE wake IS NULL AND deadline <= ?", now);

    const end = sql("SELECT max(deadline) d FROM failure_digest")[0]?.d;

    const first = !Schema.is(Schema.Finite)(end) || end <= now;
    const deadline = first ? now + WINDOW : end;
    sql(
      "INSERT OR IGNORE INTO failure_digest (name,reason,body,hold,own,explicit,batch,deadline,wake) VALUES (?,?,?,?,?,?,?,?,?)",
      item.name,
      key,
      first ? clip(item.text, 8192) : "",
      Number(item.hold),
      Number(item.selfOnly),
      item.explicit,
      first ? -deadline : deadline,
      deadline,
      first ? now : deadline
    );
    yield* schedule;
  });

  const alarm = Effect.gen(function* alarm() {
    const now = yield* Clock.currentTimeMillis;

    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Row))(
      sql(
        "SELECT * FROM failure_digest WHERE batch=(SELECT batch FROM failure_digest WHERE wake<=? ORDER BY wake LIMIT 1) ORDER BY rowid",
        now
      )
    );

    const [first] = rows;

    if (!first) {
      return yield* schedule;
    }

    const { batch, name, attempt } = first;
    const did = name.slice(0, name.lastIndexOf("/"));
    const to = Option.getOrUndefined(fleetNameOf(did));
    const prefix = `digest:${batch}:`;
    const expires = first.deadline + (batch < 0 ? -WINDOW : 0) + 3_600_000;

    const update = (wake: number | null, fallback: string) =>
      sql(
        "UPDATE failure_digest SET wake=?,attempt=attempt+1,fallback=? WHERE batch=?",
        wake,
        fallback,
        batch
      );

    update(
      Math.min(expires, now + Math.min(600_000, 30_000 * 2 ** attempt)),
      first.fallback
    );
    yield* schedule;
    sql(SEALED);
    sql("CREATE TABLE IF NOT EXISTS digest_done (notice TEXT PRIMARY KEY)");

    const outbox = { ...ports, objectName: () => Option.some(name) };

    const send = (toName: string, body: string) =>
      mailConfirmed(outbox, name, toName, prefix + toName, body).pipe(
        Effect.match({
          onSuccess: () => "done",
          onFailure: (error) =>
            error.startsWith("the mailbox refused the message:")
              ? "refused"
              : "retry",
        })
      );

    let { fallback } = first;

    if (!fallback) {
      if (to === undefined) {
        fallback = "no mailbox";
      } else if (
        recipientReachReason(
          did,
          prefix,
          to,
          ports.mailReach?.(),
          rows.some((row) => row.own === 1)
        ) === undefined
      ) {
        const sent = yield* send(to, first.body || summary(rows));

        if (sent !== "done") {
          if (sent === "refused") {
            fallback = "mailbox refused delivery";
          } else if (now < expires) {
            return yield* Effect.void;
          } else {
            fallback = "unconfirmed; submitter may already have the message";
          }
        }
      } else {
        fallback = "outside mail reach";
      }
    }

    if (fallback) {
      if (!first.fallback) {
        yield* Effect.logError(
          JSON.stringify({
            event: "failure_digest_undelivered",
            count: rows.length,
            runs: ids(rows),
            reason: fallback,
          })
        );
        update(Math.min(expires, now + 30_000), fallback);
      }

      let pending = false;

      const skip = (host: string, stuck: readonly Item[]) =>
        !stuck.length ||
        host === to ||
        sql("SELECT 1 FROM digest_done WHERE notice=?", prefix + host).length >
          0;

      for (const host of new Set(ports.targets)) {
        const stuck = rows.filter(
          (row) => row.hold === 1 && row.explicit !== host
        );

        if (skip(host, stuck)) {
          continue;
        }

        const label = `Fallback for ${to ?? did}: ${fallback}.`;
        const body = first.body || summary(stuck);

        const result = yield* send(host, `${label}\n\n${body}`);

        if (result === "retry") {
          pending = true;
        } else {
          sql("INSERT OR IGNORE INTO digest_done VALUES (?)", prefix + host);
        }
      }

      if (pending && now < expires) {
        return yield* Effect.void;
      }
    }

    ports.storage.transactionSync(() => {
      update(null, fallback);
      sql("DELETE FROM failure_digest WHERE wake IS NULL AND deadline<=?", now);
      sql("DELETE FROM digest_done WHERE notice LIKE ?", `${prefix}%`);
      sql("DELETE FROM mischief_escalations WHERE notice LIKE ?", `${prefix}%`);
    });

    return yield* schedule;
  });

  return { collect, alarm };
};
