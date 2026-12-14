import { Effect } from "effect";

import type { CallerThinks } from "./caller-think-object.js";
import type { Env } from "./plan-run-object.js";

const PROJECT_DID = /^did:web:(?<project>[a-z0-9][a-z0-9_-]*)\./u;

// @effect-diagnostics-next-line asyncFunction:off -- Durable Object waitUntil consumes a Promise.
const observe = async (task: () => Promise<void>) => {
  await Effect.runPromise(
    Effect.tryPromise(task).pipe(
      Effect.catchCause(() =>
        Effect.logWarning(
          "Mischief capacity observation did not reach its ledger"
        )
      )
    )
  );
};

// @effect-diagnostics-next-line asyncFunction:off -- serialize Promise-based Durable Object observations.
const after = async (previous: Promise<void>, task: () => Promise<void>) => {
  await previous;
  await observe(task);
};

export const capacityObserver = (ctx: DurableObjectState, env: Env) => {
  const enabled = env.MISCHIEF_FLEET_ADMISSION === "on";

  let project:
    | { readonly name: string; readonly stub: DurableObjectStub<CallerThinks> }
    | undefined;

  let provider: DurableObjectStub<CallerThinks> | undefined;
  let projectUpdates = Promise.resolve();

  const projectUpdate = (task: () => Promise<void>) => {
    projectUpdates = after(projectUpdates, task);
    ctx.waitUntil(projectUpdates);
  };

  const projectOf = (caller: string) => {
    const name = PROJECT_DID.exec(caller)?.groups?.project;

    if (name === undefined) {
      return null;
    }

    return (project ??= {
      name,
      stub: env.CALLER_THINKS.getByName(`project:${name}`),
    });
  };

  const observeGo = (kind: "request" | "limited") => {
    if (enabled) {
      ctx.waitUntil(
        // @effect-diagnostics-next-line asyncFunction:off -- Durable Object RPC uses Promise APIs.
        observe(async () => {
          provider ??= env.CALLER_THINKS.getByName("capacity:opencode-go");
          await provider.observeGo(kind);
        })
      );
    }
  };

  // @effect-diagnostics-next-line asyncFunction:off -- the provider expects a native fetch implementation.
  const goFetch: typeof globalThis.fetch = async (input, init) => {
    observeGo("request");

    // @effect-diagnostics-next-line globalFetch:off -- observe the provider's native HTTP dispatch without changing its response or cancellation.
    const response = await globalThis.fetch(input, init);

    if (response.status === 429) {
      observeGo("limited");
    }

    return response;
  };

  return {
    goFetch: enabled ? goFetch : undefined,
    started: (caller: string, id: string, expires: number) => {
      if (enabled) {
        // @effect-diagnostics-next-line asyncFunction:off -- Durable Object RPC uses Promise APIs.
        projectUpdate(async () => {
          const target = projectOf(caller);

          if (target !== null) {
            await target.stub.observeProject(
              target.name,
              JSON.stringify([caller, id]),
              expires
            );
          }
        });
      }
    },
    stopped: (caller: string, id: string) => {
      if (enabled) {
        // @effect-diagnostics-next-line asyncFunction:off -- Durable Object RPC uses Promise APIs.
        projectUpdate(async () => {
          const target = projectOf(caller);

          if (target !== null) {
            await target.stub.release(JSON.stringify([caller, id]));
          }
        });
      }
    },
  };
};
