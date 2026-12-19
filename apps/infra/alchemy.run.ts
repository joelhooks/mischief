import * as Cloudflare from "@alchemy.run/cloudflare";
import { localState, Stack } from "alchemy";
import { Config, Effect, FileSystem, Option, Path, Redacted } from "effect";

import { callersFromConfig } from "./callers.ts";
import { peonVars } from "./peon-config.ts";

export const WORKER_NAME = "mischief";

export const cloudflare = Stack(
  "mischief-cf",
  { providers: Cloudflare.providers(), state: localState() },
  Effect.gen(function* mischief() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const { callers, did, mailReach, peonGrants } = yield* callersFromConfig;
    const peons = yield* peonVars;

    const research = yield* Config.Literals(
      ["on", "off"],
      "MISCHIEF_PEON_TOOLS"
    ).pipe(Config.withDefault("off"));

    const github =
      research === "on"
        ? yield* Config.option(Config.Redacted("MISCHIEF_GITHUB_READ_TOKEN"))
        : Option.none();

    const researchBindings =
      research === "on"
        ? {
            MISCHIEF_PEON_TOOLS: research,
            MISCHIEF_RESEARCH_TRANSPORT: "cloudflare",
            MISCHIEF_BRAVE_KEY: Config.Redacted("MISCHIEF_BRAVE_KEY"),
          }
        : {};

    const githubBinding =
      Option.isSome(github) && Redacted.value(github.value).trim() !== ""
        ? { MISCHIEF_GITHUB_READ_TOKEN: github.value }
        : {};

    const script = yield* fs.readFileString(
      path.resolve(import.meta.dirname, "../worker/dist/worker.js")
    );

    const boxCredential =
      "MISCHIEF_BOX_LINK" in peons
        ? {
            MISCHIEF_BOX_LINK_SIGNER: Config.Redacted(
              "MISCHIEF_BOX_LINK_SIGNER"
            ),
          }
        : { MISCHIEF_BOX_KEY: Config.Redacted("MISCHIEF_BOX_KEY") };

    const peonKey =
      peons.MISCHIEF_PEON_BOXES === "on" ? boxCredential : undefined;

    const worker = yield* Cloudflare.Worker("mischief", {
      bundle: false,
      compatibility: {
        date: "2026-09-01",
        flags: research === "on" ? ["global_fetch_strictly_public"] : [],
      },
      env: {
        ...peons,
        ...peonKey,
        ...researchBindings,
        ...githubBinding,
        CALLER_THINKS: Cloudflare.DurableObject("CALLER_THINKS", {
          className: "CallerThinks",
        }),
        MISCHIEF_CALLERS: callers,
        MISCHIEF_DID: did,
        MISCHIEF_GUARD_MS: "30000",
        MISCHIEF_MAIL_REACH: mailReach,
        MISCHIEF_MODEL: "faux",
        MISCHIEF_PEON_GRANTS: peonGrants,
        PEON: Cloudflare.DurableObject("PEON", { className: "Peon" }),
        PEON_TEMPLATES: Cloudflare.DurableObject("PEON_TEMPLATES", {
          className: "PeonTemplates",
        }),
        PLAN_RUN: Cloudflare.DurableObject("PLAN_RUN", {
          className: "PlanRun",
        }),
        SERVICE_TOKENS: Cloudflare.DurableObject("SERVICE_TOKENS", {
          className: "ServiceTokenLedger",
        }),
      },
      name: WORKER_NAME,
      script,
      workersDev: { enabled: true, previewsEnabled: false },
    });

    return { workerUrl: worker.url };
  }).pipe(Effect.orDie)
);

export default cloudflare;
