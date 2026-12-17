import { DatabaseSync } from "node:sqlite";

import type { BridgeFailure } from "@mischief/model-bridge/bridge-failure";
import { Clock, Context, Effect, Layer, Schema } from "effect";

import { refusal } from "../protocol.js";

const storageUnavailable = () =>
  refusal(
    "Box-link receipt storage is unavailable. Check the metadata disk before retrying the same operation ID.",
    503
  );

const sqlEffect = <A>(query: () => A) =>
  Effect.try({ try: query, catch: storageUnavailable });

interface Ticket {
  readonly expires: number;
  readonly issuer: string;
  readonly nonce: string;
  readonly binding:
    | { readonly id: string; readonly digest: string }
    | undefined;
}

const ClockRow = Schema.Struct({ seconds: Schema.Int });

const statements = (db: DatabaseSync) => {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS clock (
      id INTEGER PRIMARY KEY CHECK (id = 1), seconds INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO clock VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS nonce (
      issuer TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY (issuer, nonce)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS nonce_expiration ON nonce(expires);
    CREATE TABLE IF NOT EXISTS operation_binding (
      scope TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY (scope, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS operation_binding_id ON operation_binding(id);
  `);

  return {
    tick: db.prepare(
      "UPDATE clock SET seconds = max(seconds, ?) WHERE id = 1 RETURNING seconds"
    ),
    prune: db.prepare("DELETE FROM nonce WHERE expires <= ?"),
    consume: db.prepare(
      "INSERT INTO nonce VALUES (?, ?, ?) ON CONFLICT(issuer, nonce) DO NOTHING"
    ),
    bind: db.prepare(
      "INSERT INTO operation_binding SELECT 'mutation', ?, ? WHERE NOT EXISTS (SELECT 1 FROM operation_binding WHERE id = ?)"
    ),
    conflictingBinding: db.prepare(
      "SELECT 1 FROM operation_binding WHERE id = ? AND digest <> ? LIMIT 1"
    ),
  };
};

export class BoxLinkLedger extends Context.Service<
  BoxLinkLedger,
  {
    readonly accept: (
      ticket: Ticket
    ) => Effect.Effect<
      "accepted" | "replayed" | "conflict" | "expired",
      BridgeFailure
    >;
  }
>()("@mischief/workspace-bridge/BoxLinkLedger") {
  static readonly layer = (file: string) =>
    Layer.effect(
      BoxLinkLedger,
      Effect.gen(function* makeBoxLinkLedger() {
        const db = yield* Effect.acquireRelease(
          sqlEffect(() => new DatabaseSync(file)),
          (database) =>
            Effect.sync(() => {
              database.close();
            })
        );

        const sql = yield* sqlEffect(() => statements(db));

        return BoxLinkLedger.of({
          accept: ({ issuer, nonce, expires, binding }) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((ms) =>
                sqlEffect(() => {
                  db.exec("BEGIN IMMEDIATE");

                  try {
                    const { seconds } = Schema.decodeUnknownSync(ClockRow)(
                      sql.tick.get(Math.floor(ms / 1000))
                    );

                    const result = (() => {
                      if (expires <= seconds) {
                        return "expired";
                      }

                      sql.prune.run(seconds);

                      if (
                        sql.consume.run(issuer, nonce, expires).changes === 0
                      ) {
                        return "replayed";
                      }

                      if (binding !== undefined) {
                        if (
                          sql.conflictingBinding.get(
                            binding.id,
                            binding.digest
                          ) !== undefined
                        ) {
                          return "conflict";
                        }

                        sql.bind.run(binding.id, binding.digest, binding.id);
                      }

                      return "accepted";
                    })();

                    db.exec("COMMIT");

                    return result;
                  } catch (error) {
                    db.exec("ROLLBACK");
                    throw error;
                  }
                })
              )
            ),
        });
      })
    );
}
