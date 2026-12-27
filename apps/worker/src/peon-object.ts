// @effect-diagnostics asyncFunction:off -- Durable Object RPC, alarm and storage methods are Promise APIs.
import type { PeonIndexEntry, PeonReport, PeonTemplate } from "@mischief/core";
import { PeonRefused } from "@mischief/core";
import { DurableObject } from "cloudflare:workers";
import { Effect, Option, Schema } from "effect";

import { boxLink, boxLinkReady } from "./box-link.js";
import { peonBox } from "./peon-box.js";
import { peonHost } from "./peon-host.js";
import { peonLock } from "./peon-lock.js";
import { PEON_REGISTRY, PeonRequestReceipt, PeonStored } from "./peon-state.js";
import type { PeonPending } from "./peon-state.js";
import { safeLastTurn } from "./peon-tail.js";
import type { Env } from "./plan-run-object.js";

const decodeRefusal = Schema.decodeUnknownOption(PeonRefused);

export const peonRpc = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (error) =>
      Option.getOrElse(
        decodeRefusal(error),
        () =>
          new PeonRefused({
            reason: `Peon object call failed: ${String(error)}. Use inspectPeon before retrying; pending box operations keep their original requestId.`,
          })
      ),
    try: operation,
  });

const events = {
  clone: "CLONE",
  destroy: "DESTROY",
  hibernate: "HIBERNATE",
  prompt: "PROMPT",
  resume: "RESUME",
  spawn: "SPAWN",
  suspend: "SUSPEND",
} as const;

export class Peon extends DurableObject<Env> {
  private readonly host;
  private readonly lock = peonLock((at) =>
    Effect.promise(async () => {
      await this.ctx.storage.setAlarm(at);
    })
  );

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const registry = () => env.PEON_TEMPLATES.getByName(PEON_REGISTRY);
    this.host = peonHost({
      box: peonBox(boxLink(env)),
      clone: (id, source, requestId) =>
        Effect.gen(function* initializeClone() {
          const entry: typeof PeonIndexEntry.Type = {
            creationKey: `clone/${source.peonId}/${requestId}`,
            owner: source.owner,
            peonId: id,
            state: "suspended",
            template: source.template,
            updatedAt: source.updatedAt,
          };

          return yield* peonRpc(
            async () =>
              await env.PEON.getByName(id).initialize(
                entry,
                source.resolvedTemplate,
                true
              )
          );
        }),
      guardMs: Number(env.MISCHIEF_GUARD_MS),
      publish: (entry) =>
        peonRpc(async () => {
          await registry().update(entry);
        }),
      reply: (to, messageId, peonId, text) =>
        peonRpc(async () => {
          await env.POSTBOX.getByName("mischief/worker").replyPeon(
            to,
            messageId,
            peonId,
            text
          );
        }),
      reserveClone: (id, source, requestId) =>
        peonRpc(async () => {
          await registry().claim({
            creationKey: `clone/${source.peonId}/${requestId}`,
            owner: source.owner,
            peonId: id,
            state: "spawned",
            template: source.template,
            updatedAt: source.updatedAt,
          });
        }),
      storage: {
        commit: (stored, alarm, completed) =>
          Effect.promise(async () => {
            if (
              stored.pending === null &&
              stored.report.state === "destroyed"
            ) {
              await ctx.storage.deleteAll();
              await ctx.storage.deleteAlarm();

              return;
            }

            await ctx.storage.transaction(async (transaction) => {
              await transaction.put(
                "peon",
                Schema.decodeUnknownSync(PeonStored)(stored)
              );

              if (completed !== undefined) {
                await transaction.put(
                  `request:${completed.requestId}`,
                  completed.value
                );

                if (completed.log !== undefined) {
                  await transaction.put(
                    `prompt:${completed.requestId}`,
                    completed.log
                  );
                }
              }

              await (alarm === null
                ? transaction.deleteAlarm()
                : transaction.setAlarm(alarm));
            });
          }),
        receipt: (requestId) =>
          Effect.promise(
            async () => await ctx.storage.get(`request:${requestId}`)
          ).pipe(
            Effect.map((value) =>
              value === undefined
                ? undefined
                : Schema.decodeUnknownSync(PeonRequestReceipt)(value)
            )
          ),
        load: Effect.promise(async () => await ctx.storage.get("peon")).pipe(
          Effect.map((value) =>
            value === undefined
              ? undefined
              : Schema.decodeUnknownSync(PeonStored)(value)
          )
        ),
      },
    });
  }

  private requireBoxLink() {
    if (!boxLinkReady(this.env, false)) {
      throw new PeonRefused({
        reason:
          this.env.MISCHIEF_BOX_LINK === "signed"
            ? "Signed peon boxes are unwired. Ask the desk to set MISCHIEF_PEON_BOXES=on, an HTTPS MISCHIEF_BOX_URL, and MISCHIEF_BOX_LINK_SIGNER, then retry with the same requestId."
            : "Peon boxes are off or unwired; starting one would bypass host authorization. Ask the desk to set MISCHIEF_PEON_BOXES=on, MISCHIEF_BOX_URL and MISCHIEF_BOX_KEY, then retry spawnPeon.",
      });
    }
  }

  private async run<A>(effect: Effect.Effect<A, PeonRefused>, prompt = false) {
    this.requireBoxLink();

    return await Effect.runPromise(
      this.lock
        .whenFree(effect)
        .pipe(
          Effect.flatMap((value) =>
            Option.isSome(value)
              ? Effect.succeed(value.value)
              : this.host.busy(prompt)
          )
        )
    );
  }

  async initialize(
    entry: typeof PeonIndexEntry.Type,
    template: typeof PeonTemplate.Type,
    cloned = false
  ) {
    return await this.run(this.host.initialize(entry, template, cloned));
  }

  async command(
    kind: (typeof PeonPending.Type)["kind"],
    requestId: string,
    text?: string,
    newPeonId?: string,
    sender?: string,
    disposition?: {
      readonly landedHead?: string;
      readonly discardWorkspace?: true;
    }
  ) {
    try {
      return await this.run(
        this.host.command(kind, requestId, events[kind], {
          ...disposition,
          newPeonId,
          sender,
          text,
        }),
        kind === "prompt"
      );
    } catch (error) {
      if (Schema.is(PeonRefused)(error)) {
        return { refusal: Schema.encodeSync(PeonRefused)(error) };
      }

      throw error;
    }
  }

  async acceptMail(requestId: string, text: string, sender: string) {
    const report = await this.run(
      this.host.command("prompt", requestId, "PROMPT", {
        defer: true,
        mail: true,
        sender,
        text,
      })
    );

    this.ctx.waitUntil(this.run(this.host.idle()));

    return report;
  }

  async inspect(): Promise<typeof PeonReport.Type> {
    return await Effect.runPromise(
      this.env.MISCHIEF_PEON_BOXES === "on"
        ? this.lock
            .measureWhenFree(this.host.inspect)
            .pipe(
              Effect.flatMap((result) =>
                Option.isSome(result)
                  ? Effect.succeed(result.value)
                  : this.host.inspectStored
              )
            )
        : this.host.inspectStored
    );
  }

  async watchContext(owner: string) {
    const raw = await this.ctx.storage.get("peon");

    if (raw === undefined) {
      return null;
    }

    const { lastTurnId, pending, report } =
      Schema.decodeUnknownSync(PeonStored)(raw);

    return report.owner === owner
      ? {
          lastTurnId: lastTurnId ?? null,
          pending: pending !== null,
          state: report.state,
        }
      : null;
  }

  async tailContext() {
    const { lastTurn, state } = await this.run(this.host.inspectStored);

    return { lastTurn: safeLastTurn(lastTurn), state };
  }

  override async alarm() {
    if ((await this.ctx.storage.get("peon")) === undefined) {
      await this.ctx.storage.deleteAlarm();

      return;
    }

    this.requireBoxLink();
    await Effect.runPromise(this.lock.alarm(this.host.idle("alarm")));
  }
}
