import { DatabaseSync } from "node:sqlite";

import { Claims, unbase64url } from "@rat-king/mailbox-client/auth";
import { Effect, Schema } from "effect";
import type { HttpClientRequest } from "effect/http";

export const seedLegacyBoxLinkLedger = Effect.fnUntraced(
  function* seedLegacyBoxLinkLedger(
    file: string,
    request: HttpClientRequest.HttpClientRequest,
    peonId: string,
    requestId: string
  ) {
    const token = request.headers.authorization?.split(".")[1] ?? "";

    const claims = yield* Schema.decodeEffect(Schema.fromJsonString(Claims))(
      new TextDecoder().decode(unbase64url(token))
    );

    const digest = claims.lxm.replace(/^sh\.mschf\.mischief\.boxLink\./u, "");
    yield* Effect.acquireUseRelease(
      Effect.sync(() => new DatabaseSync(file)),
      (db) =>
        Effect.sync(() => {
          db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE clock (
          id INTEGER PRIMARY KEY CHECK (id = 1), seconds INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE nonce (
          issuer TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL,
          PRIMARY KEY (issuer, nonce)
        ) STRICT;
        CREATE INDEX nonce_expiration ON nonce(expires);
        CREATE TABLE operation_binding (
          scope TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL,
          PRIMARY KEY (scope, id)
        ) STRICT;
      `);
          db.prepare("INSERT INTO clock VALUES (1, ?)").run(claims.iat);
          const nonce = db.prepare("INSERT INTO nonce VALUES (?, ?, ?)");
          nonce.run(claims.iss, claims.jti, claims.exp);
          nonce.run(
            "did:web:spend.test.invalid",
            "legacy-spend-nonce",
            claims.exp
          );

          const binding = db.prepare(
            "INSERT INTO operation_binding VALUES (?, ?, ?)"
          );

          binding.run(`box:${peonId}`, requestId, digest);
          binding.run(
            "spend:record",
            "legacy-spend-record",
            "legacy-spend-digest"
          );
        }),
      (db) =>
        Effect.sync(() => {
          db.close();
        })
    );
  }
);

export const boxLinkLedgerRows = (file: string) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new DatabaseSync(file, { readOnly: true })),
    (db) =>
      Effect.sync(() => ({
        clock: db.prepare("SELECT * FROM clock ORDER BY id").all(),
        nonces: db.prepare("SELECT * FROM nonce ORDER BY issuer, nonce").all(),
        bindings: db
          .prepare("SELECT * FROM operation_binding ORDER BY scope, id")
          .all(),
      })),
    (db) =>
      Effect.sync(() => {
        db.close();
      })
  );
