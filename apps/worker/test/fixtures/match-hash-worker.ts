// @effect-diagnostics asyncFunction:off -- the fixture implements Durable Object and Worker Promise APIs.
import { Effect, Option, Schema } from "effect";

import type { MatchHashes } from "../../src/match-hash.js";
import type { Env } from "../../src/plan-run-object.js";
import {
  POSTBOX_NAME,
  Postbox as ProductionPostbox,
} from "../../src/postbox-object.js";
import { readerMarks } from "../../src/postbox-reader-marks.js";
import worker from "../../src/worker.js";

export {
  CallerThinks,
  DeskWaker,
  PlanRun,
  Schedule,
  ServiceTokenLedger,
} from "../../src/worker.js";

const STORAGE = [
  "delete",
  "deleteAlarm",
  "deleteAll",
  "get",
  "getAlarm",
  "list",
  "put",
  "setAlarm",
  "sql",
  "sync",
  "transaction",
  "transactionSync",
] as const satisfies readonly (keyof DurableObjectStorage)[];

const Digests = Schema.Array(Schema.String);

export class Postbox extends ProductionPostbox {
  private mode = "/test/works";

  override async matchHashes(digests: readonly string[]): Promise<MatchHashes> {
    if (this.mode === "/test/throws") {
      throw new Error("the Postbox broke");
    }

    if (this.mode === "/test/hangs") {
      return await Effect.runPromise(Effect.never);
    }

    return await super.matchHashes(digests);
  }

  private async watched<A>(call: () => Promise<A>) {
    const touched: string[] = [];
    const { fetch } = globalThis;

    const original = Object.getOwnPropertyDescriptors(this.ctx.storage);

    for (const name of STORAGE) {
      const real = this.ctx.storage[name];

      Object.defineProperty(this.ctx.storage, name, {
        configurable: true,
        get: () => {
          touched.push(name);

          return real;
        },
      });
    }

    globalThis.fetch = async (...request) => {
      touched.push("fetch");

      return await fetch(...request);
    };

    try {
      return { answer: await call(), touched };
    } finally {
      globalThis.fetch = fetch;

      for (const name of STORAGE) {
        Reflect.deleteProperty(this.ctx.storage, name);
      }

      Object.defineProperties(this.ctx.storage, original);
    }
  }

  private async brokenCrypto(digests: readonly string[]) {
    Object.defineProperty(crypto.subtle, "sign", {
      configurable: true,
      value: () => {
        throw new Error("no crypto today");
      },
    });

    try {
      return await super.matchHashes(digests);
    } finally {
      Reflect.deleteProperty(crypto.subtle, "sign");
    }
  }

  override async fetch(request: Request) {
    const { pathname } = new URL(request.url);

    const digests = Schema.decodeUnknownSync(Digests)(await request.json());

    if (pathname === "/test/hash") {
      return Response.json(
        await this.watched(async () => await super.matchHashes(digests))
      );
    }

    if (pathname === "/test/tally") {
      return Response.json(
        await this.watched(async () => await this.thinkDay("2026-12-24"))
      );
    }

    if (pathname === "/test/broken") {
      return Response.json(await this.brokenCrypto(digests));
    }

    if (pathname === "/test/reader") {
      return Response.json({
        alarm: await this.ctx.storage.getAlarm(),
        marks: Option.getOrNull(
          await Effect.runPromise(readerMarks(this.ctx.storage).get)
        ),
      });
    }

    this.mode = pathname;

    return Response.json({});
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return new URL(request.url).pathname.startsWith("/test/")
      ? await env.POSTBOX.getByName(POSTBOX_NAME).fetch(request)
      : await worker.fetch(request, env, ctx);
  },
};
