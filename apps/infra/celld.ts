import {
  Celld,
  HostDirectoryProvider,
  ObjectStore,
  RatsNest,
  RemoteFileProvider,
  sourceLayer,
  stageDeploymentFiles,
  SystemdUnit,
  SystemdUnitProvider,
} from "@rat-king/alchemy-nest";
import type { DeploymentProps, HostShell } from "@rat-king/alchemy-nest";
import { localState, Stack } from "alchemy";
import * as Output from "alchemy/Output";
import { Config, Effect, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";

import { callersFromConfig } from "./callers.ts";
import { buildWorker, INSTANCE } from "./celld-build.ts";
import type { Thinker } from "./celld-build.ts";
import { deskHostUnit, deskWakeFromConfig } from "./desk-wake-config.ts";
import { opusBridgeUnit } from "./opus-bridge-unit.ts";
import { peonBoxesFromConfig } from "./peon-box-config.ts";
import { peonBoxUnits } from "./peon-box-unit.ts";
import { boxLinkMode } from "./peon-config.ts";
import { peonProxyUnit, workspaceBridgeUnit } from "./workspace-bridge-unit.ts";
import { workspaceFromConfig } from "./workspace-config.ts";

export const PORT_BASE = 28_000;

export const DATA_ROOT = "/data/joel/mischief";

export const UNIT_LIMITS = {
  celld: { cpuQuota: "100%", memoryMax: "3G", oomPolicy: "continue" },
  seaweed: {
    cpuQuota: "100%",
    memoryMax: "2G",
    oomPolicy: "continue",
    volumeMax: 1024,
  },
  slice: { cpuQuota: "100%", memoryHigh: "4.5G", memoryMax: "5G" },
} as const;

export const celldStack = (hostServices: Layer.Layer<HostShell>) =>
  Stack(
    "mischief-celld",
    {
      providers: Layer.mergeAll(
        ObjectStore.providers(),
        Celld.providers(),
        Celld.deploymentProvider(),
        HostDirectoryProvider(),
        RemoteFileProvider(),
        SystemdUnitProvider()
      ).pipe(
        Layer.provide(hostServices),
        Layer.provide(sourceLayer.pipe(Layer.orDie)),
        Layer.provide(FetchHttpClient.layer)
      ),
      state: localState(),
    },
    Effect.gen(function* mischiefCelld() {
      const hosts = yield* RatsNest.Host;

      const host = yield* hosts
        .node(yield* Config.String("MISCHIEF_CELLD_NODE"))
        .pipe(Effect.orDie);

      const commit = yield* Config.String("MISCHIEF_COMMIT");
      const version = yield* Config.String("MISCHIEF_VERSION");

      const { callers, did, mailReach, peonGrants } = yield* callersFromConfig;

      const mailbox = {
        did: yield* Config.String("MISCHIEF_MAILBOX_DID"),
        url: yield* Config.String("MISCHIEF_MAILBOX_URL"),
      };

      const peonBoxes = yield* Config.Literals(
        ["off", "on"],
        "MISCHIEF_PEON_BOXES"
      ).pipe(Config.withDefault("off"));

      const boxLink = yield* boxLinkMode;

      const bindingsFile = yield* Config.option(
        Config.String("MISCHIEF_BINDINGS_FILE")
      );

      const goUrl = yield* Config.String("MISCHIEF_OPENCODE_GO_URL").pipe(
        Config.withDefault("")
      );

      const deepseekGoUrl =
        Option.isSome(bindingsFile) && goUrl.trim() !== "" ? goUrl : undefined;

      const deskWake = yield* deskWakeFromConfig;

      if (deskWake !== null) {
        if (Option.isNone(bindingsFile)) {
          return yield* Effect.die(
            "Desk wake needs a private MISCHIEF_BINDINGS_FILE containing MISCHIEF_DESK_WAKE_KEY. Configure it before enabling the host."
          );
        }

        yield* SystemdUnit("desk-host", deskHostUnit(host, deskWake.entry));
      }

      const judge = yield* Config.Literals(
        ["jev", "shadow"],
        "MISCHIEF_JUDGE"
      ).pipe(Config.withDefault("shadow" as const));

      const thinkerModel = yield* Config.Literals(
        ["faux", "cliproxy"],
        "MISCHIEF_THINKER"
      ).pipe(Config.withDefault("faux" as const));

      const thinker: Thinker =
        thinkerModel === "cliproxy"
          ? {
              model: "cliproxy",
              url: yield* Config.String("MISCHIEF_CLIPROXY_URL"),
            }
          : { model: "faux" };

      const opusBridgeUrl = yield* Config.String(
        "MISCHIEF_OPUS_BRIDGE_URL"
      ).pipe(Config.withDefault(""));

      if (opusBridgeUrl !== "") {
        yield* SystemdUnit(
          "opus-bridge",
          opusBridgeUnit(
            host,
            yield* Config.String("MISCHIEF_OPUS_BRIDGE_ENTRY")
          )
        );
      }

      const boxes = yield* peonBoxesFromConfig;

      if (Option.isSome(boxes)) {
        for (const unit of peonBoxUnits(host, boxes.value)) {
          yield* SystemdUnit(unit.name, unit);
        }
      }

      const workspace = yield* workspaceFromConfig;

      if (Option.isSome(workspace)) {
        yield* SystemdUnit(
          "workspace-bridge",
          workspaceBridgeUnit(host, workspace.value.bridgeEntry)
        );
        yield* SystemdUnit(
          "peon-proxy",
          peonProxyUnit(host, workspace.value.proxyEntry)
        );
      }

      const watchHttpHosts = yield* Config.String(
        "MISCHIEF_WATCH_HTTP_HOSTS"
      ).pipe(Config.withDefault(""));

      const prepared = yield* buildWorker({
        callers,
        commit,
        deepseekGoUrl,
        deskWakeSender: deskWake?.sender,
        did,
        judge,
        mailReach,
        mailbox,
        opusBridgeUrl: opusBridgeUrl === "" ? undefined : opusBridgeUrl,
        peonGrants,
        thinker,
        version,
        watchHttpHosts: watchHttpHosts === "" ? undefined : watchHttpHosts,
        workspace: Option.getOrUndefined(workspace),
      });

      const slice = yield* ObjectStore.Slice({
        ...UNIT_LIMITS.slice,
        home: host.home,
        instance: INSTANCE,
      });

      const bucket = yield* ObjectStore.Bucket("store", {
        ...UNIT_LIMITS.seaweed,
        dataRoot: DATA_ROOT,
        host,
        instance: INSTANCE,
        legacyRandomCredentials: true,
        name: "mischief-cells",
        portBase: PORT_BASE,
        purgeOnDelete: false,
        slice: slice.sha256,
      });

      const cells = yield* Celld.Node("celld", {
        ...UNIT_LIMITS.celld,
        bucket,
        host,
        instance: INSTANCE,
        portBase: PORT_BASE,
        purgeOnDelete: false,
        tuning: {
          CELLD_FETCH_TIMEOUT_S: "1500",
          CELLD_HANDLER_BUDGET_S: "1800",
          CELLD_IDLE_EVICT_S: "900",
          CELLD_V8_HEAP_LIMIT_MB: "512",
        },
        workerIPv4: host.tailnetIPv4,
      });

      const [worker, configuration] = yield* stageDeploymentFiles(
        host.home,
        prepared,
        Option.isNone(bindingsFile),
        cells.layout,
        bucket.configuration
      );

      const deployment = yield* Celld.Deployment(
        "planrun",
        Output.all(
          cells.publicUrl,
          cells.internalUrl,
          bucket.configuration,
          worker,
          configuration,
          cells.unit.sha256
        ).pipe(
          Output.map(
            ([workerUrl, internalUrl, configurationRoot]) =>
              ({
                ...prepared,
                binary: `${cells.layout.bin}/celld`,
                directory: `${configurationRoot}/deployment`,
                environmentFile: `${cells.layout.configuration}/celld.env`,
                ...Option.match(bindingsFile, {
                  onNone: () => ({}),
                  onSome: (file) => ({
                    bindingsFile: file,
                    secretNames: [
                      "MISCHIEF_IDENTITY",
                      "MISCHIEF_JEV_KEY",
                      ...(peonBoxes === "on"
                        ? [
                            boxLink === "signed"
                              ? "MISCHIEF_BOX_LINK_SIGNER"
                              : "MISCHIEF_BOX_KEY",
                          ]
                        : []),
                      ...(deskWake === null ? [] : ["MISCHIEF_DESK_WAKE_KEY"]),
                      ...(deepseekGoUrl === undefined
                        ? []
                        : ["MISCHIEF_OPENCODE_GO_KEY"]),
                      ...(opusBridgeUrl === ""
                        ? []
                        : ["MISCHIEF_OPUS_BRIDGE_KEY"]),
                      ...(Option.isNone(workspace)
                        ? []
                        : ["MISCHIEF_WORKSPACE_BRIDGE_KEY"]),
                      ...(thinker.model === "cliproxy"
                        ? ["MISCHIEF_CLIPROXY_KEY"]
                        : []),
                    ],
                  }),
                }),
                internalUrl,
                workerUrl,
              }) satisfies DeploymentProps
          )
        )
      );

      return {
        commit: deployment.commit,
        version: deployment.version,
        workerUrl: deployment.workerUrl,
      };
    }).pipe(Effect.provide(RatsNest.layer), Effect.orDie)
  );
