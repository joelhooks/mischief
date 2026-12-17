// @effect-diagnostics asyncFunction:off -- Durable Object stubs expose Promise APIs to the HTTP composition root.
import { toHttpApi } from "@mischief/capability/http-api";
import {
  mergePeonTemplate,
  peonCapabilities,
  peonTemplateReference,
  Peons,
  PeonRefused,
  PeonTailForbidden,
  PeonTailNotFound,
  PeonTombstone,
} from "@mischief/core";
import type { PeonIndexEntry, tailPeonContract } from "@mischief/core";
import { Clock, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { boxLinkReady } from "./box-link.js";
import { freshPeonId as freshId, hashPeonText } from "./peon-crypto.js";
import { peonGranted } from "./peon-grants.js";
import { assertPeonSpawnable } from "./peon-host.js";
import { peonRpc } from "./peon-object.js";
import type { Peon } from "./peon-object.js";
import { PEON_REGISTRY } from "./peon-state.js";
import { fetchPeonTail } from "./peon-tail.js";
import type { Env } from "./plan-run-object.js";
import { SignedTail, signedTailPeon } from "./signed-tail.js";

const peonCommandRpc = (operation: () => ReturnType<Peon["command"]>) =>
  peonRpc(operation).pipe(
    Effect.flatMap((reply) =>
      "refusal" in reply
        ? Effect.fail(new PeonRefused(reply.refusal))
        : Effect.succeed(reply)
    )
  );

const readTail = (env: Env, owner: string) =>
  Effect.fn("Peon.tail")(function* tail(
    input: typeof tailPeonContract.input.Type
  ) {
    const { peonId } = input;

    const entry = yield* peonRpc(
      async () =>
        await env.PEON_TEMPLATES.getByName(PEON_REGISTRY).lookup(peonId)
    );

    if (entry === null) {
      return yield* new PeonTailNotFound({
        reason:
          "No peon record exists for this id. Call listPeons and retry tailPeon with an existing id.",
      });
    }

    if (entry.owner !== owner) {
      return yield* new PeonTailForbidden({
        reason:
          "Only the owner can view a peon's session activity. Call listPeons to find a peon you own.",
      });
    }

    if (entry.state === "destroyed") {
      return {
        peonId,
        state: entry.state,
        lastTurn: null,
        reason: "destroyed",
        status: "not-live",
      } as const;
    }

    const { lastTurn, state } = yield* peonRpc(
      async () => await env.PEON.getByName(peonId).tailContext()
    );

    if (state === "hibernated" || state === "destroyed") {
      return {
        peonId,
        state,
        lastTurn,
        reason: state,
        status: "not-live",
      } as const;
    }

    const page = yield* fetchPeonTail(env, input);

    return { ...page, peonId, state, lastTurn };
  });

export const peonServices = (env: Env, owner: string): Peons["Service"] => {
  const registry = () => env.PEON_TEMPLATES.getByName(PEON_REGISTRY);

  const entryFor = Effect.fn("Peon.entryFor")(function* entryFor(id: string) {
    const entry = yield* peonRpc(async () => await registry().lookup(id));

    if (entry === null || entry.owner !== owner) {
      return yield* new PeonRefused({
        reason: `Unknown peon ${id} for this caller; returning a foreign workspace would expose private work. Call listPeons, or spawnPeon with a fresh id.`,
      });
    }

    return entry;
  });

  const owned = Effect.fn("Peon.owned")(function* owned(id: string) {
    const entry = yield* entryFor(id);

    if (entry.state === "destroyed") {
      return yield* new PeonRefused({
        reason: `Peon ${id} was destroyed at ${entry.destroyedAt}; its tombstone names template ${entry.template.name}@${entry.template.version}. Call spawnPeon with a new id; destroyed ids cannot be reused.`,
      });
    }

    return env.PEON.getByName(id);
  });

  const command = Effect.fn("Peon.command")(function* command(
    kind: "prompt" | "suspend" | "resume" | "hibernate" | "destroy",
    input: {
      readonly peonId: string;
      readonly requestId?: string;
      readonly text?: string;
      readonly landedHead?: string;
      readonly discardWorkspace?: true;
    }
  ) {
    const object = yield* owned(input.peonId);
    const requestId = input.requestId ?? (yield* freshId);

    return yield* peonCommandRpc(
      async () =>
        await object.command(
          kind,
          requestId,
          input.text,
          undefined,
          owner,
          input
        )
    );
  });

  return Peons.of({
    clonePeon: (input) =>
      Effect.gen(function* clone() {
        const object = yield* owned(input.peonId);
        const requestId = input.requestId ?? (yield* freshId);

        const hash = yield* hashPeonText(
          JSON.stringify([owner, input.peonId, requestId])
        );

        const newPeonId = input.newPeonId ?? `clone-${hash.slice(0, 32)}`;

        if (newPeonId === input.peonId) {
          return yield* new PeonRefused({
            reason: `Peon ${input.peonId} cannot clone into its own id; copying over it would corrupt its workspace. Retry clonePeon with a different newPeonId.`,
          });
        }

        return yield* peonCommandRpc(
          async () =>
            await object.command("clone", requestId, undefined, newPeonId)
        );
      }),
    destroyPeon: (input) =>
      Effect.gen(function* destroy() {
        const entry = yield* entryFor(input.peonId);

        if (entry.state === "destroyed") {
          return yield* Schema.decodeUnknownEffect(PeonTombstone)(entry).pipe(
            Effect.orDie
          );
        }

        return yield* command("destroy", input);
      }),
    hibernatePeon: (input) => command("hibernate", input),
    inspectPeon: ({ peonId }) =>
      Effect.gen(function* inspect() {
        const entry = yield* entryFor(peonId);

        if (entry.state === "destroyed") {
          return yield* Schema.decodeUnknownEffect(PeonTombstone)(entry).pipe(
            Effect.orDie
          );
        }

        return yield* peonRpc(
          async () => await env.PEON.getByName(peonId).inspect()
        );
      }),
    listPeonTemplates: (input) =>
      peonRpc(async () => await registry().templates(input)),
    listPeons: (input) =>
      peonRpc(async () => await registry().list(input, owner)),
    promptPeon: (input) => command("prompt", input),
    resumePeon: (input) => command("resume", input),
    savePeonTemplate: (input) =>
      peonRpc(async () => await registry().save(input)),
    spawnPeon: (input) =>
      Effect.gen(function* spawn() {
        const version = yield* peonRpc(
          async () =>
            await registry().resolve(peonTemplateReference(input.template))
        );

        const template = yield* mergePeonTemplate(
          version.template,
          input.overrides ?? {}
        );

        yield* assertPeonSpawnable(template);

        const peonId = input.peonId ?? (yield* freshId);

        const now = yield* Clock.currentTimeMillis;

        const entry: typeof PeonIndexEntry.Type = {
          creationKey: `spawn/${peonId}`,
          owner,
          peonId,
          state: "spawned",
          template: { name: version.name, version: version.version },
          updatedAt: now,
        };

        yield* peonRpc(async () => await registry().claim(entry));

        return yield* peonRpc(
          async () =>
            await env.PEON.getByName(peonId).initialize(entry, template)
        );
      }),
    suspendPeon: (input) => command("suspend", input),
    tailPeon: (input) =>
      readTail(
        env,
        owner
      )(input).pipe(
        Effect.catchTag("BoxTailCursorStale", ({ reason, httpStatus }) =>
          Effect.fail(new PeonRefused({ reason, httpStatus }))
        )
      ),
  });
};

const loopbackHttp = toHttpApi("Mischief peons", peonCapabilities);

const signedHttp = toHttpApi("Mischief peons", [
  signedTailPeon,
  ...peonCapabilities.filter(({ contract }) => contract.name !== "tailPeon"),
]);

const loopbackRoutes = HttpApiBuilder.layer(loopbackHttp.api).pipe(
  Layer.provide(loopbackHttp.layer)
);

const signedRoutes = HttpApiBuilder.layer(signedHttp.api).pipe(
  Layer.provide(signedHttp.layer)
);

export const peonHttp = (env: Env, owner: string) => {
  const routes =
    env.MISCHIEF_BOX_LINK === "signed" ? signedRoutes : loopbackRoutes;

  return HttpRouter.toWebHandler(
    routes.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Peons, peonServices(env, owner)),
          Layer.succeed(SignedTail, { read: readTail(env, owner) }),
          HttpServer.layerServices
        )
      )
    ),
    { disableLogger: true }
  );
};

export const servePeon = async (
  request: Request,
  env: Env,
  owner: string,
  capability: string
) => {
  if (!boxLinkReady(env, true)) {
    return Response.json(
      {
        error:
          env.MISCHIEF_BOX_LINK === "signed"
            ? "Signed peon boxes are unwired. Ask the desk to set MISCHIEF_PEON_BOXES=on, an HTTPS MISCHIEF_BOX_URL, and MISCHIEF_BOX_LINK_SIGNER, then retry with the same requestId."
            : "Peon boxes are off or unwired; starting a box would bypass host authorization. Ask the desk to set MISCHIEF_PEON_BOXES=on, MISCHIEF_BOX_URL and MISCHIEF_BOX_KEY, then retry spawnPeon.",
      },
      { status: 503 }
    );
  }

  if (!peonGranted(env.MISCHIEF_PEON_GRANTS, owner, capability)) {
    return Response.json(
      {
        error: `Caller ${owner} has no ${capability} grant; full-tool boxes can write workspaces. Ask the desk to add this capability to mischief.peonCapabilities in callers.json, then retry.`,
      },
      { status: 403 }
    );
  }

  const { handler, dispose } = peonHttp(env, owner);

  try {
    return await handler(request);
  } finally {
    await dispose();
  }
};
