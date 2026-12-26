import { fleetNameOf } from "@mischief/core";
import type { SqlStorage, SqlValue } from "@mischief/plan-run";
import { Clock, Effect, Option, Schema } from "effect";

import { mailConfirmed, SEALED } from "./escalation.js";
import type { CallerMailPorts } from "./escalation.js";
import { recipientReachReason } from "./fleet-mail-policy.js";
import { hashPeonText } from "./peon-crypto.js";

const WINDOW = 300_000;

const FAILED_AFTER_HOLD = 2;

export interface FailureItem {
  readonly name: string;
  readonly text: string;
  readonly reason: string;
  readonly hold: boolean;
  readonly selfOnly: boolean;
  readonly previouslyHeld?: boolean;
}

const Row = Schema.Struct({
  name: Schema.String,
  reason: Schema.String,
  body: Schema.String,
  hold: Schema.Number,
  own: Schema.Number,
  batch: Schema.Number,
  deadline: Schema.Number,
  attempt: Schema.Number,
  fallback: Schema.String,
});

type Item = typeof Row.Type;

const clip = (s: string, n: number) =>
  s.length <= n ? s : `${s.slice(0, n).replace(/[\uD800-\uDBFF]$/u, "")} [cut]`;

const digestRunId = ({ name }: Item) => name.slice(name.lastIndexOf("/") + 1);

const ids = (rows: readonly Item[]) => rows.slice(0, 10).map(digestRunId);

const summary = (rows: readonly Item[]) => {
  const reasons = new Map<string, number>();
  const changed: string[] = [];

  for (const row of rows) {
    reasons.set(row.reason, (reasons.get(row.reason) ?? 0) + 1);

    if (row.hold === FAILED_AFTER_HOLD) {
      changed.push(digestRunId(row));
    }
  }

  const ranked = [...reasons].toSorted((a, b) => b[1] - a[1]);
  const other = ranked.slice(10);
  const omitted = other.reduce((sum, [, n]) => sum + n, 0);
  const sample = rows.length > 10 ? ` (first 10 of ${rows.length})` : "";

  return [
    `${rows.length} further failed or stuck Mischief runs in five minutes.`,
    ...ranked.slice(0, 10).map(([reason, n]) => `${n} × ${reason}`),
    ...(other.length
      ? [`${other.length} other reasons in ${omitted} runs`]
      : []),
    ...(changed.length ? [`Failed after hold: ${changed.join(", ")}`] : []),
    `Run IDs${sample}: ${ids(rows).join(", ")}. Use inspectRun for details.`,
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
    "CREATE TABLE IF NOT EXISTS failure_digest (name TEXT PRIMARY KEY, reason TEXT, body TEXT, hold INTEGER, own INTEGER, batch INTEGER, deadline INTEGER, wake INTEGER, attempt INTEGER DEFAULT 0, fallback TEXT DEFAULT '')"
  );

  const schedule = Effect.gen(function* schedule() {
    const next = sql("SELECT min(wake) AS at FROM failure_digest")[0]?.at;

    if (Schema.is(Schema.Finite)(next)) {
      yield* ports.arm(next);
    }
  });

  const clearMail = (prefix: string) => {
    sql("DELETE FROM digest_done WHERE notice GLOB ?", `${prefix}*`);
    sql("DELETE FROM mischief_escalations WHERE notice GLOB ?", `${prefix}*`);
  };

  const clearOrphans = () => {
    sql(SEALED);
    sql("CREATE TABLE IF NOT EXISTS digest_done (notice TEXT PRIMARY KEY)");

    const orphan = `notice GLOB ('digest:' || CAST(substr(notice, 8) AS INTEGER) || ':?*')
      AND CAST(substr(notice, 8) AS INTEGER) NOT IN (SELECT batch FROM failure_digest)`;

    sql(`DELETE FROM mischief_escalations WHERE ${orphan}`);
    sql(`DELETE FROM digest_done WHERE ${orphan}`);
  };

  const clearIfEmpty = (batch: number) => {
    if (
      !sql("SELECT 1 FROM failure_digest WHERE batch=? LIMIT 1", batch).length
    ) {
      clearMail(`digest:${batch}:`);
    }
  };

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
    const body = clip(item.text, 8192);
    ports.storage.transactionSync(() => {
      const [previous] = item.hold
        ? []
        : sql(
            "SELECT batch,attempt FROM failure_digest WHERE name=? AND hold=1",
            item.name
          );

      const promote = previous !== undefined || item.previouslyHeld === true;

      if (previous?.attempt === 0) {
        sql(
          "UPDATE failure_digest SET reason=?,body=CASE WHEN batch<0 THEN ? ELSE '' END,hold=?,own=? WHERE name=?",
          key,
          body,
          FAILED_AFTER_HOLD,
          Number(item.selfOnly),
          item.name
        );

        return;
      }

      const batch = previous?.batch;

      if (Schema.is(Schema.Number)(batch)) {
        sql("DELETE FROM failure_digest WHERE name=?", item.name);

        clearIfEmpty(batch);
      }

      sql(
        "INSERT OR IGNORE INTO failure_digest (name,reason,body,hold,own,batch,deadline,wake) VALUES (?,?,?,?,?,?,?,?)",
        item.name,
        key,
        first ? body : "",
        promote ? FAILED_AFTER_HOLD : Number(item.hold),
        Number(item.selfOnly),
        first ? -deadline : deadline,
        deadline,
        first ? now : deadline
      );
    });
    yield* schedule;
  });

  const alarm = Effect.gen(function* alarm() {
    clearOrphans();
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

    const outbox = { ...ports, objectName: () => Option.some(name) };

    const send = (toName: string, body: string, count = 0) =>
      mailConfirmed(outbox, name, toName, prefix + toName, body).pipe(
        Effect.tapError((reason) =>
          count > 0 && reason.startsWith("the mailbox refused the message:")
            ? Effect.logError(
                JSON.stringify({
                  event: "failure_digest_fallback_refused",
                  desk: toName,
                  count,
                  reason: clip(reason, 256),
                })
              )
            : Effect.void
        ),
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
            clearIfEmpty(batch);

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
        const stuck = yield* Schema.decodeUnknownEffect(Schema.Array(Row))(
          sql(
            "SELECT * FROM failure_digest WHERE batch=? AND hold=1 ORDER BY rowid",
            batch
          )
        );

        if (skip(host, stuck)) {
          continue;
        }

        const label = `Fallback for ${to ?? did}: ${fallback}.`;
        const body = first.body || summary(stuck);

        const result = yield* send(host, `${label}\n\n${body}`, stuck.length);

        if (result === "retry") {
          pending = true;
        } else {
          sql("INSERT OR IGNORE INTO digest_done VALUES (?)", prefix + host);
        }
      }

      if (pending && now < expires) {
        clearIfEmpty(batch);

        return yield* Effect.void;
      }
    }

    ports.storage.transactionSync(() => {
      update(null, fallback);
      sql("DELETE FROM failure_digest WHERE wake IS NULL AND deadline<=?", now);
      clearMail(prefix);
    });

    return yield* schedule;
  });

  return { collect, alarm };
};
