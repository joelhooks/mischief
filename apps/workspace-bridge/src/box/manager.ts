import { hostname } from "node:os";

import { PeonState, PeonBundleRefused } from "@mischief/core";
import type {
  BoxTailResult,
  PeonTailQuery,
  PeonBundleValue,
} from "@mischief/core";
import { BridgeFailure } from "@mischief/model-bridge/bridge-failure";
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Random,
  Ref,
  Schema,
  Semaphore,
} from "effect";
import type { PlatformError } from "effect";
import * as Digest from "effect/crypto/Digest";

import { refusal } from "../protocol.js";
import { checked, Runner } from "../runner.js";
import type { Command, ProcessOutput } from "../runner.js";
import type { ArchiveFailure } from "./archive-failure.js";
import { agentDirs, collectArchive } from "./archive-source.js";
import {
  ArchivePort,
  ReadBackResult,
  archiveId,
  linkManifest,
} from "./archive.js";
import type { OpenArchive } from "./archive.js";
import { BoxBuildRefused } from "./box-build-refused.js";
import { BoxCapacity } from "./box-capacity.js";
import { checkBoxCreateDns } from "./box-dns-refused.js";
import type { BoxDnsRefused } from "./box-dns-refused.js";
import { BoxImageMissing } from "./box-image-missing.js";
import { BoxNetworkStale } from "./box-network-stale.js";
import { BoxNetworkUnavailable } from "./box-network-unavailable.js";
import { rewriteBrowserProviders } from "./browser-provider.js";
import { browserArgs } from "./browser.js";
import { readPacketBundle } from "./bundle.js";
import {
  BoxImages,
  DEFAULT_BROWSER_BUILD_ROOT,
  DEFAULT_BROWSER_MAX_LIVE,
  floatingImageRefusal,
} from "./config.js";
import type { CustodyMissing } from "./custody-missing.js";
import { CustodyIncomplete } from "./custody-refusal.js";
import { DestroyInProgress } from "./destroy-in-progress.js";
import { availableBytes, diskAdmission } from "./disk-space.js";
import {
  BOX_GATEWAY,
  BOX_NETWORK,
  BROWSER_BOX_GATEWAY,
  BROWSER_BOX_NETWORK,
  boxNetworkForPeer,
  changesBoxNetwork,
  containerOf,
  ipv4Peer,
  liveBoxInventory,
} from "./live-owner.js";
import type { BoxNetwork } from "./live-owner.js";
import { nextState } from "./machine.js";
import { promptPi, requireText } from "./pi.js";
import { PromptFailed } from "./prompt-failed.js";
import { Metadata, PeonId, Result, Tombstone } from "./protocol.js";
import type { BoxMetadata, Action, Create } from "./protocol.js";
import { ReceiptMismatch } from "./receipt-mismatch.js";
import { receiptKey } from "./receipt.js";
import { ReplicaMismatch } from "./replica-mismatch.js";
import { ReplicaPending } from "./replica-pending.js";
import { BoxRequestHeld } from "./request-held.js";
import { readSessionTail } from "./session-tail.js";
import type { BoxOwner } from "./spend-protocol.js";
import type { BoxTailCursorStale } from "./tail-cursor-stale.js";
import { topologyLock } from "./topology-lock.js";
import { unlanded, verifyWorkspace } from "./workspace-proof.js";
import type { WorkspaceUnlanded } from "./workspace-unlanded.js";

export interface BoxConfig {
  readonly root: string;
  readonly snapshots: string;
  readonly metadata: string;
  readonly mount: string;
  readonly image: string;
  readonly browserImage?: string | undefined;
  readonly browserBuildRoot?: string;
  readonly browserMaxLive?: number;
  readonly mirrors: Readonly<Record<string, string>>;
  readonly gid: number;
  readonly parkArchiveTimeout?: Duration.Input;
  readonly promptTimeout?: Duration.Input;
}

export const PROMPT_TIME_BUDGET = {
  turnIncludingWake: "1080 seconds",
  archiveAfterFailedTurn: "5 minutes",
  stopAndRecord: "60 seconds",
} as const;

const REPAIR_CONTAINER_TIMEOUT = "30 seconds";

const REPAIRS_AT_ONCE = 4;

const CONTAINER_CHANGES_AT_ONCE = 16;

const KEPT_AFTER_STOP =
  "Files and the session are kept, and tools may have run. Inspect the box, then send a new request ID for the next step.";

const stillRunning = () =>
  refusal(
    "A prompt turn in this box was cut off, but its container could not be stopped and parked, so the turn may still be running. This call started and recorded nothing. Repeat the same request ID to try again. If this keeps failing, check the box's container on its host.",
    409
  );

const cutOff = () =>
  refusal(`This prompt turn was cut off. ${KEPT_AFTER_STOP}`, 504);

type RetryableBoxRefusal =
  | BoxBuildRefused
  | BoxCapacity
  | BoxDnsRefused
  | BoxImageMissing
  | BoxNetworkStale
  | BoxNetworkUnavailable;

const Receipt = Schema.Struct({
  error: Schema.optionalKey(BridgeFailure),
  requestId: Schema.String,
  result: Schema.optionalKey(Result),
});

const DockerState = Schema.Struct({
  Pid: Schema.Finite,
  Running: Schema.Boolean,
});

const DNS_WITHOUT_LAN_ROUTER_FORWARDING = [
  "--dns",
  "1.1.1.1",
  "--dns",
  "9.9.9.9",
];

const BROWSER_LABEL = "sh.mischief.box.image-key=browser";

const networkFor = (template: BoxMetadata["template"]) =>
  template.imageKey === "browser" ? BROWSER_BOX_NETWORK : BOX_NETWORK;

const modelBaseUrl = (network: BoxNetwork) =>
  network === BROWSER_BOX_NETWORK
    ? `http://${BROWSER_BOX_GATEWAY}:28013`
    : `http://${BOX_GATEWAY}:28013`;

const unmanagedPeer = () =>
  refusal(
    "Model requests need a live managed box on a box network. Resume a managed peon and retry.",
    403
  );

const decodeDuBytes = Schema.decodeUnknownOption(
  Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0)
  )
);

const diagnosticOf = (stderr: string | undefined) =>
  (stderr ?? "No helper stderr")
    .replaceAll(/\bBearer\s+[^\s"',;]+/giu, "Bearer [redacted]")
    .replaceAll(/\bsk-[a-zA-Z0-9_-]+/gu, "[redacted]")
    .replaceAll(
      /(?<label>(?:api[-_ ]?key|authorization|token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',;}]+/giu,
      "$<label>[redacted]"
    )
    .replaceAll(/https?:\/\/[^\s"'<>]+/giu, "[redacted-url]")
    .replaceAll(/\p{Cc}/gu, " ")
    .slice(0, 512);

const hostFailure = (error: PlatformError.PlatformError) =>
  refusal(
    `Box storage operation ${error._tag} failed; continuing could lose the workspace. Inspect host storage and GET /v1/boxes/{id} before retrying.`,
    503
  );

const archiveRefusal = (failure: ArchiveFailure) =>
  refusal(failure.message, 409);

const mismatch = (id: string, reason: string) =>
  new ReceiptMismatch({
    reason,
    message: `${reason} Check custody, then POST /v1/boxes/${id}/export before retrying DELETE.`,
    status: 409,
  });

const needsExport = (id: string) =>
  mismatch(
    id,
    `Box ${id} has no matching verified receipt in both protected archives; destroy would lose its raw history.`
  );

type DestroyMarker = NonNullable<BoxMetadata["destroying"]>;

type ArchiveSource = Effect.Success<ReturnType<typeof collectArchive>>;

const latestImmutableArchive = (box: BoxMetadata) =>
  box.archive?.peon === box.peonId &&
  box.archive.box === containerOf(box.peonId)
    ? box.archive
    : undefined;

const currentArchive = (
  box: BoxMetadata,
  { files, manifest }: ArchiveSource
) => {
  const latest = latestImmutableArchive(box);

  return latest?.fingerprint === files.fingerprint &&
    JSON.stringify(latest.skippedEntries ?? []) ===
      JSON.stringify(manifest.skipped)
    ? latest
    : undefined;
};

const supersededWork = (snapshotBytes: number | undefined) =>
  snapshotBytes === undefined
    ? {}
    : { snapshotWorkSuperseded: true, snapshotBytes };

type SnapshotRoot = Effect.Effect<
  string,
  BridgeFailure | PlatformError.PlatformError
>;

const inProgress = (marker: DestroyMarker) =>
  new DestroyInProgress({
    requestId: marker.requestId,
    disposition: marker.disposition,
    retained: marker.retainSnapshot,
    message:
      "Box is destroying. Retry DELETE with the recorded disposition and retention setting.",
    status: 409,
  });

const dispositionOf = (input: typeof Action.Type) => {
  if (input.discardWorkspace !== true) {
    return input.landedHead;
  }

  return input.landedHead === undefined ? "discardWorkspace" : undefined;
};

const archiveError = (failure: ArchiveFailure | CustodyMissing) =>
  Predicate.isTagged(failure, "CustodyMissing")
    ? failure
    : archiveRefusal(failure);

export class Boxes extends Context.Service<
  Boxes,
  {
    readonly create: (
      input: typeof Create.Type
    ) => Effect.Effect<typeof Result.Type, BridgeFailure | RetryableBoxRefusal>;
    readonly act: (
      input: typeof Action.Type
    ) => Effect.Effect<
      typeof Result.Type,
      | BridgeFailure
      | RetryableBoxRefusal
      | WorkspaceUnlanded
      | CustodyMissing
      | CustodyIncomplete
      | DestroyInProgress
      | PromptFailed
      | ReceiptMismatch
      | ReplicaMismatch
      | ReplicaPending
    >;
    readonly inspect: (
      id: string
    ) => Effect.Effect<typeof Result.Type, BridgeFailure>;
    readonly ownerAt: (peer: string) => Effect.Effect<BoxOwner, BridgeFailure>;
    readonly tail: (
      id: string,
      query: typeof PeonTailQuery.Type,
      mode?: "resume"
    ) => Effect.Effect<
      typeof BoxTailResult.Type,
      BridgeFailure | BoxTailCursorStale
    >;
    readonly readBundle: (
      id: string
    ) => Effect.Effect<PeonBundleValue, PeonBundleRefused>;
  }
>()("@mischief/workspace-bridge/Boxes") {
  static readonly layer = (
    config: BoxConfig,
    available: Effect.Effect<number, string> = availableBytes(config.mount),
    readBundleFile: typeof readPacketBundle = readPacketBundle
  ) =>
    Layer.effect(
      Boxes,
      Effect.gen(function* makeBoxes() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const runner = yield* Runner;
        const crypto = yield* Digest.Digest;
        const archive = yield* ArchivePort;
        const { checkDisk } = yield* diskAdmission(available);

        const keyOf = (requestId: string) =>
          receiptKey(requestId).pipe(
            Effect.provideService(Digest.Digest, crypto)
          );

        const locks = yield* Ref.make(new Set<string>());

        const execute = (command: Command) =>
          checked(command).pipe(Effect.provideService(Runner, runner));

        const owners = new Map<
          string,
          BoxOwner & { readonly containerId: string }
        >();

        const topology = yield* topologyLock(CONTAINER_CHANGES_AT_ONCE);

        const runDocker = (args: readonly string[], input?: string) =>
          input === undefined
            ? execute({ args, executable: "docker" })
            : execute({ args, executable: "docker", input });

        const endpoints = new Map<
          BoxNetwork,
          Effect.Success<ReturnType<typeof liveBoxInventory>>
        >();

        const docker = (args: readonly string[], input?: string) =>
          changesBoxNetwork(args)
            ? topology.whileChanging(
                Effect.gen(function* changeTopology() {
                  owners.clear();
                  endpoints.clear();

                  return yield* runDocker(args, input).pipe(
                    Effect.uninterruptible
                  );
                })
              )
            : runDocker(args, input);

        const admission = yield* Semaphore.make(1);
        const maxLive = config.browserMaxLive ?? DEFAULT_BROWSER_MAX_LIVE;

        const withBrowserCapacity =
          (
            template: BoxMetadata["template"],
            id: string,
            state: typeof BoxCapacity.fields.state.Type
          ) =>
          <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            template.imageKey === "browser"
              ? admission.withPermit(
                  Effect.gen(function* admitBrowser() {
                    const output = yield* docker([
                      "ps",
                      "--filter",
                      `label=${BROWSER_LABEL}`,
                      "--format",
                      "{{.Names}}",
                    ]);

                    const live = output
                      .split("\n")
                      .map((name) => name.trim())
                      .filter(Boolean);

                    if (
                      !live.includes(containerOf(id)) &&
                      live.length >= maxLive
                    ) {
                      return yield* new BoxCapacity({
                        message: `This host already has ${maxLive} running browser boxes. Suspend or destroy one, then retry spawnPeon, resumePeon or promptPeon.`,
                        state,
                        status: 429,
                      });
                    }

                    return yield* effect;
                  })
                )
              : effect;

        const base = (id: string) => path.join(config.root, id);
        const meta = (id: string) => path.join(config.metadata, id);
        const metadataPath = (id: string) => path.join(meta(id), "box.json");
        const home = (id: string) => path.join(base(id), "home");
        const work = (id: string) => path.join(base(id), "work");
        const temp = (id: string) => path.join(base(id), "tmp");

        const configuredImages =
          config.browserImage === undefined
            ? { full: config.image }
            : { full: config.image, browser: config.browserImage };

        const images = yield* Schema.decodeEffect(BoxImages)(
          configuredImages
        ).pipe(Effect.mapError(floatingImageRefusal));

        const roots = [config.root, config.snapshots, config.metadata];

        if (
          !path.isAbsolute(config.mount) ||
          config.mount === "/" ||
          path.normalize(config.mount) !== config.mount ||
          roots.some((directory) => !directory.startsWith(`${config.mount}/`))
        ) {
          return yield* refusal(
            "Box storage roots must sit beneath MISCHIEF_BOX_MOUNT, an absolute canonical dedicated volume path. Writes outside the capped volume could fill the shared disk and stop other services. Set MISCHIEF_BOX_MOUNT and all three storage roots to that volume, then restart."
          );
        }

        if ((yield* fs.realPath(config.mount)) !== config.mount) {
          return yield* refusal(
            "MISCHIEF_BOX_MOUNT resolves through a symlink; box writes could escape the capped volume and fill the shared disk. Set it to the real mounted volume path, then restart."
          );
        }

        if (
          roots.some((directory, index) =>
            roots.some(
              (other, otherIndex) =>
                index !== otherIndex &&
                (directory === other ||
                  directory.startsWith(`${other.replace(/\/$/u, "")}/`))
            )
          )
        ) {
          return yield* refusal(
            "Box storage roots overlap; hibernating or deleting a peon could erase request metadata or another peon's snapshots. Set MISCHIEF_BOX_ROOT, MISCHIEF_BOX_SNAPSHOTS and MISCHIEF_BOX_METADATA to disjoint host directories, then restart."
          );
        }

        for (const directory of roots) {
          if (
            !path.isAbsolute(directory) ||
            path.normalize(directory) !== directory
          ) {
            return yield* refusal(
              "Box storage paths must be absolute and canonical to avoid deleting another workspace. Correct the box root, snapshot root and metadata root before starting."
            );
          }

          let ancestor = directory;

          while (!(yield* fs.exists(ancestor))) {
            ancestor = path.dirname(ancestor);
          }

          if ((yield* fs.realPath(ancestor)) !== ancestor) {
            return yield* refusal(
              "Box storage root or ancestor is a symlink; writes could escape the capped volume and fill the shared disk. Configure real directories beneath MISCHIEF_BOX_MOUNT, then restart."
            );
          }
        }

        for (const directory of roots) {
          yield* fs.makeDirectory(directory, { mode: 0o700, recursive: true });

          if ((yield* fs.realPath(directory)) !== directory) {
            return yield* refusal(
              "Box storage root is a symlink; deletes could escape its partition. Configure real directories and restart."
            );
          }
        }

        const sweepSnapshotReads = Effect.fn("Boxes.sweepSnapshotReads")(
          function* sweepSnapshotReads(id: string) {
            const directory = meta(id);

            if (
              !(yield* fs.exists(directory)) ||
              (yield* fs.realPath(directory)) !== directory
            ) {
              return;
            }

            for (const entry of yield* fs.readDirectory(directory)) {
              if (entry.startsWith("snapshot-read-")) {
                const staging = path.join(directory, entry);

                if ((yield* fs.lstat(staging)).type === "Directory") {
                  yield* fs.remove(staging, { recursive: true });
                }
              }
            }
          }
        );

        for (const entry of yield* fs.readDirectory(config.metadata)) {
          if (
            Schema.is(PeonId)(entry) &&
            (yield* fs.lstat(meta(entry))).type === "Directory"
          ) {
            yield* sweepSnapshotReads(entry);
          }
        }

        const writeJson = Effect.fn("Boxes.writeJson")(function* writeJson(
          file: string,
          value: BoxMetadata | typeof Receipt.Type
        ) {
          yield* fs.writeFileString(`${file}.tmp`, JSON.stringify(value), {
            mode: 0o600,
          });
          yield* fs.rename(`${file}.tmp`, file);
        });

        const load = Effect.fn("Boxes.load")(function* load(id: string) {
          if (!(yield* fs.exists(metadataPath(id)))) {
            return yield* refusal(
              `Box ${id} does not exist. POST /v1/boxes with a pinned workspace before using it.`,
              404
            );
          }

          return yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Metadata)
          )(yield* fs.readFileString(metadataPath(id))).pipe(
            Effect.mapError(() =>
              refusal(
                `Box ${id} metadata is invalid; guessing could destroy its workspace. Repair the host metadata from its receipt before retrying.`,
                503
              )
            )
          );
        });

        const refreshOwners = Effect.fnUntraced(function* refreshOwners(
          network: BoxNetwork
        ) {
          const current = yield* runDocker([
            "network",
            "inspect",
            "--format",
            "{{json .Containers}}",
            network,
          ]).pipe(
            Effect.flatMap(liveBoxInventory),
            Effect.timeout("3 seconds"),
            Effect.mapError(() =>
              refusal(
                `Docker box inventory for ${network} is unavailable. Inspect Docker on the manager and retry promptPeon.`,
                503
              )
            )
          );

          for (const [peer, owner] of owners) {
            if (
              boxNetworkForPeer(peer) === network &&
              current.get(peer)?.containerId !== owner.containerId
            ) {
              owners.delete(peer);
            }
          }

          endpoints.set(network, current);

          return current;
        });

        const boxNetworks: readonly BoxNetwork[] = [
          BOX_NETWORK,
          BROWSER_BOX_NETWORK,
        ];

        yield* Effect.forEach(
          boxNetworks,
          (network) => refreshOwners(network).pipe(Effect.ignore),
          { concurrency: 2, discard: true }
        );

        const ownerAt = Effect.fn("Boxes.ownerAt")(
          function* ownerAt(peer: string) {
            const network = boxNetworkForPeer(peer);

            if (network === undefined) {
              return yield* unmanagedPeer();
            }

            const address = ipv4Peer(peer);
            const cached = owners.get(address);

            if (cached !== undefined) {
              return { peonId: cached.peonId, imageKey: cached.imageKey };
            }

            const known = endpoints.get(network);

            const current =
              known !== undefined && known.has(address)
                ? known
                : yield* refreshOwners(network);

            const endpoint = current.get(address);

            if (endpoint === undefined) {
              return yield* unmanagedPeer();
            }

            const box = yield* load(endpoint.peonId);

            if (
              box.template.imageKey === "browser" &&
              network !== BROWSER_BOX_NETWORK
            ) {
              return yield* refusal(
                "Model requests from browser boxes on the shared network are refused. Recreate the browser box on its dedicated network before retrying.",
                403
              );
            }

            const owner = {
              peonId: box.peonId,
              imageKey: box.template.imageKey ?? "full",
            };

            owners.set(address, {
              ...owner,
              containerId: endpoint.containerId,
            });

            return owner;
          },
          topology.whileStill,
          Effect.catchTag("PlatformError", hostFailure)
        );

        const save = (box: BoxMetadata) =>
          writeJson(metadataPath(box.peonId), box);

        const unlock = (ids: readonly string[]) =>
          Ref.update(
            locks,
            (held) => new Set([...held].filter((id) => !ids.includes(id)))
          );

        const locked = <A, E, R>(
          ids: readonly string[],
          effect: Effect.Effect<A, E, R>
        ) =>
          Effect.scoped(
            Effect.gen(function* lockBoxes() {
              yield* Effect.acquireRelease(
                Effect.gen(function* acquireBoxes() {
                  const accepted = yield* Ref.modify(locks, (held) => [
                    ids.every((id) => !held.has(id)),
                    ids.some((id) => held.has(id))
                      ? held
                      : new Set([...held, ...ids]),
                  ]);

                  if (!accepted) {
                    return yield* refusal(
                      "Box is busy or not stopped; simultaneous prompts or lifecycle changes could corrupt its session. GET /v1/boxes/{id}, then retry after the active request finishes.",
                      409
                    );
                  }

                  return yield* Effect.void;
                }),
                () => unlock(ids)
              );

              return yield* effect;
            })
          );

        const prepareTree = (id: string) =>
          fs.makeDirectory(temp(id), { mode: 0o770 }).pipe(
            Effect.andThen(
              execute({
                args: ["-R", "u+rwX,g+rwX,o-rwx", base(id)],
                executable: "chmod",
              })
            )
          );

        const managerUid = (yield* execute({
          executable: "id",
          args: ["-u"],
        })).trim();

        const acceptTraversal = Effect.fn("Boxes.acceptTraversal")(
          function* acceptTraversal(
            output: ProcessOutput,
            root: string,
            stage: string
          ) {
            const diagnostics = (output.stderr ?? "")
              .trim()
              .split("\n")
              .filter(Boolean);

            const unreadableOwnerSubtrees =
              output.exit === 1 &&
              diagnostics.length > 0 &&
              diagnostics.every((line) => {
                const denied =
                  /^(?:\/usr\/bin\/)?find: '(?<path>[^']+)': Permission denied$/u.exec(
                    line
                  )?.[1];

                return (
                  denied !== undefined &&
                  (denied === root || denied.startsWith(`${root}/`))
                );
              });

            if (
              output.stderrTruncated === true ||
              (!(output.exit === 0 && diagnostics.length === 0) &&
                !unreadableOwnerSubtrees)
            ) {
              return yield* refusal(
                `Box ${stage} recovery failed (exit ${output.exit}): ${diagnosticOf(output.stderr)}; continuing could leave a partially transferred tree unreadable. Check the owner chmod and CHOWN-only find helpers, then retry GET /v1/boxes/{id} before copying or deleting it.`,
                503
              );
            }

            return yield* Effect.void;
          }
        );

        const regrant = Effect.fn("Boxes.regrant")(function* regrant(
          id: string
        ) {
          const granted = yield* runner.run({
            executable: "env",
            args: [
              "LC_ALL=C",
              "find",
              base(id),
              "-xdev",
              "-user",
              managerUid,
              "!",
              "-type",
              "l",
              "-exec",
              "chmod",
              "u+rwX,g+rwX,o-rwx",
              "{}",
              "+",
            ],
          });

          yield* acceptTraversal(granted, base(id), "manager permissions");

          const recovered = yield* runner.run({
            executable: "docker",
            args: [
              "run",
              "--rm",
              "--network",
              "none",
              "--read-only",
              "--cap-drop",
              "ALL",
              "--cap-add",
              "CHOWN",
              "--security-opt",
              "no-new-privileges",
              "--user",
              `0:${config.gid}`,
              "--env",
              "LC_ALL=C",
              "--mount",
              `type=bind,source=${base(id)},target=/box`,
              "--entrypoint",
              "/usr/bin/find",
              config.image,
              "/box",
              "-xdev",
              "-depth",
              "(",
              "-user",
              "0",
              "-o",
              "-user",
              managerUid,
              ")",
              "-exec",
              "/bin/chown",
              "-h",
              `65534:${config.gid}`,
              "{}",
              "+",
            ],
          });

          yield* acceptTraversal(recovered, "/box", "root ownership");

          yield* docker([
            "run",
            "--rm",
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--user",
            `65534:${config.gid}`,
            "--mount",
            `type=bind,source=${base(id)},target=/box`,
            "--entrypoint",
            "/bin/chmod",
            config.image,
            "-R",
            "u+rwX,g+rwX,o-rwx",
            "/box",
          ]);

          return yield* Effect.void;
        });

        const owned = (id: string, initialize = false) =>
          runner
            .run({
              executable: "docker",
              args: [
                "run",
                "--rm",
                "--network",
                "none",
                "--read-only",
                "--cap-drop",
                "ALL",
                "--cap-add",
                "CHOWN",
                "--security-opt",
                "no-new-privileges",
                "--user",
                `0:${config.gid}`,
                "--mount",
                `type=bind,source=${base(id)},target=/box`,
                "--entrypoint",
                "/bin/sh",
                config.image,
                "-c",
                `chown -hR 0:${config.gid} /box && ${initialize ? `cp /opt/peon/models.json /opt/peon/settings.json /box/home/${agentDirs.PI_CODING_AGENT_DIR}/ && ` : ""}chmod -R g+rwX /box && chown -hR 65534:${config.gid} /box`,
              ],
            })
            .pipe(
              Effect.flatMap((output) => {
                if (output.exit === 0) {
                  return Effect.void;
                }

                const diagnostic = diagnosticOf(output.stderr);

                return refusal(
                  `Box ownership preparation failed (exit ${output.exit}): ${diagnostic}. uid 65534 needs a writable workspace and the manager gid needs snapshot/delete access. Check the isolated CHOWN helper and retry.`,
                  503
                );
              })
            );

        const gitName = "shitratgit[bot]";
        const gitEmail = "286405550+shitratgit[bot]@users.noreply.github.com";

        const launchArgs = (
          template: BoxMetadata["template"],
          state?: typeof PeonState.Type
        ) =>
          browserArgs(
            template,
            config.browserBuildRoot ?? DEFAULT_BROWSER_BUILD_ROOT,
            managerUid,
            state
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path)
          );

        const requireBoxNetwork = (network: BoxNetwork) =>
          runDocker([
            "network",
            "inspect",
            "--format",
            "{{.Name}}",
            network,
          ]).pipe(
            Effect.asVoid,
            Effect.mapError(
              () =>
                new BoxNetworkUnavailable({
                  message: `Docker could not confirm network ${network}. The host owner must create it if missing. Verify it on the manager, then retry the same request.`,
                  network,
                  status: 503,
                })
            )
          );

        interface PreparedContainer {
          readonly args: readonly string[];
          readonly baseUrl: string;
          readonly network: BoxNetwork;
          readonly peonId: string;
        }

        const prepareContainer = Effect.fnUntraced(function* prepareContainer(
          box: BoxMetadata,
          launch: readonly string[]
        ): Effect.fn.Return<PreparedContainer, BoxDnsRefused> {
          const network = networkFor(box.template);
          const browser = network === BROWSER_BOX_NETWORK;
          const baseUrl = modelBaseUrl(network);

          const args = [
            "create",
            "--name",
            containerOf(box.peonId),
            "--init",
            "--network",
            network,
            "--cgroup-parent",
            "mischief-peon-boxes.slice",
            "--read-only",
            "--tmpfs",
            `/tmp:rw,nosuid,nodev,size=${box.template.limits.tmp}`,
            ...(browser
              ? ["--dns", BROWSER_BOX_GATEWAY]
              : DNS_WITHOUT_LAN_ROUTER_FORWARDING),
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--user",
            `65534:${config.gid}`,
            "--cpus",
            String(box.template.limits.cpus),
            "--memory",
            box.template.limits.memory,
            "--pids-limit",
            String(box.template.limits.pids),
            "--restart",
            "no",
            "--workdir",
            "/work",
            "--env",
            "HOME=/home/peon",
            ...[
              "TMPDIR=/var/tmp",
              "XDG_CACHE_HOME=/home/peon/.cache",
              "XDG_CONFIG_HOME=/home/peon/.config",
              "XDG_DATA_HOME=/home/peon/.local/share",
              "XDG_STATE_HOME=/home/peon/.local/state",
              "npm_config_cache=/home/peon/.cache/npm",
              "npm_config_prefix=/home/peon/.local",
              "PNPM_HOME=/home/peon/.local/share/pnpm",
              "npm_config_store_dir=/home/peon/.local/share/pnpm/store",
              "PIP_CACHE_DIR=/home/peon/.cache/pip",
              "PYTHONUSERBASE=/home/peon/.local",
              "COREPACK_HOME=/home/peon/.cache/corepack",
              "DISABLE_AUTOUPDATER=1",
              "CLAUDE_CODE_NO_MODEL_FALLBACK=1",
              "CLAUDE_CODE_DISABLE_FILE_MENTIONS=1",
              `GIT_AUTHOR_NAME=${gitName}`,
              `GIT_AUTHOR_EMAIL=${gitEmail}`,
              `GIT_COMMITTER_NAME=${gitName}`,
              `GIT_COMMITTER_EMAIL=${gitEmail}`,
              ...Object.entries(agentDirs).map(
                ([key, value]) => `${key}=/home/peon/${value}`
              ),
            ].flatMap((value) => ["--env", value]),
            "--env",
            `ANTHROPIC_BASE_URL=${baseUrl}`,
            "--env",
            "ANTHROPIC_AUTH_TOKEN=proxy",
            "--env",
            `OPENAI_BASE_URL=${baseUrl}/v1`,
            "--mount",
            `type=bind,source=${work(box.peonId)},target=/work`,
            "--mount",
            `type=bind,source=${home(box.peonId)},target=/home/peon`,
            "--mount",
            `type=bind,source=${temp(box.peonId)},target=/var/tmp`,
            ...launch,
            ...(browser ? ["--label", BROWSER_LABEL] : []),
            "--entrypoint",
            "/bin/sleep",
            box.image,
            "infinity",
          ];

          yield* checkBoxCreateDns(network, args);

          return { args, baseUrl, network, peonId: box.peonId };
        });

        const startContainer = Effect.fnUntraced(function* startContainer(
          peonId: string,
          network: BoxNetwork
        ) {
          const name = containerOf(peonId);

          if (network === BROWSER_BOX_NETWORK) {
            const attachment = yield* docker([
              "inspect",
              "--format",
              "{{range $name, $config := .NetworkSettings.Networks}}{{$name}} {{end}}",
              name,
            ]);

            if (attachment.trim() !== BROWSER_BOX_NETWORK) {
              return yield* new BoxNetworkStale({
                message:
                  "A browser box must be attached only to the browser network. Recreate or destroy this browser box before retrying.",
                status: 409,
              });
            }
          }

          return yield* docker(["start", name]).pipe(Effect.asVoid);
        });

        const container = Effect.fnUntraced(function* container(
          { args, baseUrl, network, peonId }: PreparedContainer,
          start: boolean
        ) {
          if (network === BROWSER_BOX_NETWORK) {
            const rewritten = yield* rewriteBrowserProviders(
              base(peonId),
              baseUrl
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path)
            );

            if (rewritten) {
              yield* owned(peonId);
            }
          }

          yield* docker(args);

          if (start) {
            yield* startContainer(peonId, network);
          }
        });

        const size = Effect.fn("Boxes.size")(function* size(
          directory: string,
          policy: "advisory" | "strict"
        ) {
          if (!(yield* fs.exists(directory))) {
            return 0;
          }

          const command = { args: ["-sb", directory], executable: "du" };

          const text =
            policy === "advisory"
              ? (yield* runner.run(command)).stdout
              : yield* execute(command);

          const bytes = decodeDuBytes(/^\d+(?=\t)/u.exec(text)?.[0]);

          if (Option.isNone(bytes)) {
            return yield* refusal(
              "Host du returned an invalid storage measurement. Check host coreutils and inspect the box again.",
              503
            );
          }

          return bytes.value;
        });

        const hash = Effect.fn("Boxes.hash")(function* hash(file: string) {
          const output = yield* execute({
            args: [file],
            executable: "sha256sum",
          });

          const digest = output.split(/\s/u)[0] ?? "";

          if (!/^[0-9a-f]{64}$/u.test(digest)) {
            return yield* refusal(
              "Snapshot checksum could not be measured; restoring unchecked bytes could corrupt a session. Check sha256sum and retry.",
              503
            );
          }

          return digest;
        });

        const ready = Effect.fn("Boxes.ready")(function* ready(id: string) {
          const output = yield* docker([
            "inspect",
            "--format",
            "{{json .State}}",
            containerOf(id),
          ]);

          return yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(DockerState)
          )(output.trim()).pipe(
            Effect.mapError(() =>
              refusal(
                "Docker inspect returned invalid box state. Check the container and retry GET /v1/boxes/{id}.",
                503
              )
            )
          );
        });

        const cleanTemp = Effect.fn("Boxes.cleanTemp")(
          function* cleanTemp(id: string) {
            const directory = temp(id);

            if (!(yield* fs.exists(directory))) {
              return yield* Effect.void;
            }

            if (
              (yield* fs.realPath(directory)) !== directory ||
              (yield* fs.lstat(directory)).type !== "Directory"
            ) {
              return yield* refusal(
                "Box temp must be a real directory. Inspect the stopped box and restore its temp mount.",
                503
              );
            }

            const helper = `mischief-peon-tmp-${id}-${yield* Random.nextInt}`;

            return yield* runDocker([
              "run",
              "--rm",
              "--network",
              "none",
              "--name",
              helper,
              "--read-only",
              "--cap-drop",
              "ALL",
              "--security-opt",
              "no-new-privileges",
              "--user",
              `65534:${config.gid}`,
              "--mount",
              `type=bind,source=${directory},target=/box`,
              "--entrypoint",
              "/usr/bin/timeout",
              config.image,
              "-k",
              "1",
              "4",
              "/bin/sh",
              "-ec",
              'chmod 0770 "$1"; empty() { find -P "$1" -xdev -mindepth 1 -delete; }; empty "$1" || { chmod -R u+rwX "$1" && empty "$1"; }',
              "clean-temp",
              "/box",
            ]).pipe(
              Effect.asVoid,
              Effect.timeout("6 seconds"),
              Effect.onError(() =>
                runDocker(["rm", "--force", helper]).pipe(
                  Effect.timeout("2 seconds"),
                  Effect.ignore
                )
              )
            );
          },
          (effect, id) =>
            effect.pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "Box temp cleanup failed. Check the stopped box's temp mount and helper; the next stop retries cleanup."
                ).pipe(Effect.annotateLogs({ box: id }))
              )
            )
        );

        const stop = Effect.fn("Boxes.stop")(function* stop(
          id: string,
          execDocker: typeof docker = docker,
          cleanup: "now" | "defer" = "now"
        ) {
          yield* execDocker(["stop", containerOf(id)]);
          const stopped = yield* ready(id);

          if (stopped.Running || stopped.Pid !== 0) {
            return yield* refusal(
              "Suspend left a live process; claiming sleep would hide resource use. Inspect Docker state and retry suspend.",
              503
            );
          }

          return yield* cleanup === "now" ? cleanTemp(id) : Effect.void;
        });

        const restore = Effect.fn("Boxes.restore")(function* restore(
          box: BoxMetadata,
          target: string
        ) {
          if (box.snapshot === undefined) {
            return yield* refusal(
              "Hibernated box has no snapshot; creating an empty session would lose memory. Restore its metadata before resuming.",
              503
            );
          }

          const snapshot = yield* snapshotPath(box);

          if ((yield* hash(snapshot.path)) !== snapshot.sha256) {
            return yield* refusal(
              "Snapshot sha256 differs from its receipt; restoring it would corrupt the workspace. Recover the original snapshot and retry resume.",
              409
            );
          }

          yield* fs.makeDirectory(base(target), {
            mode: 0o770,
            recursive: true,
          });
          yield* execute({
            args: ["--no-same-owner", "-xf", snapshot.path, "-C", base(target)],
            executable: "tar",
          });
          yield* prepareTree(target);
          yield* owned(target);

          return yield* Effect.void;
        });

        const resume = Effect.fn("Boxes.resume")(function* resume(
          box: BoxMetadata
        ) {
          if (box.state === "idle") {
            return { box, restored: false };
          }

          const state = yield* nextState(box.state, "RESUME");

          const sleeping =
            box.state === "hibernated" ? "hibernated" : "suspended";

          const launch = yield* launchArgs(box.template, sleeping);

          const prepared =
            sleeping === "hibernated"
              ? yield* prepareContainer(box, launch.args)
              : undefined;

          return yield* Effect.gen(function* wakeBrowserOrFull() {
            if (prepared !== undefined) {
              yield* requireBoxNetwork(prepared.network);
              yield* restore(box, box.peonId);
              yield* container(prepared, false);
            } else if (launch.build !== undefined) {
              const mounted = yield* docker([
                "inspect",
                "--format",
                '{{range .Mounts}}{{if eq .Destination "/opt/burrow"}}{{.Source}}{{end}}{{end}}',
                containerOf(box.peonId),
              ]);

              if (mounted.trimEnd() !== launch.build) {
                return yield* new BoxBuildRefused({
                  message:
                    "The stopped container points at another Burrow directory. Restore its original build-root configuration or hibernate the box before resuming so Docker can bind the verified directory.",
                  state: sleeping,
                  status: 409,
                });
              }
            }

            if (prepared === undefined) {
              const stopped = yield* ready(box.peonId);

              if (!stopped.Running && stopped.Pid === 0) {
                yield* cleanTemp(box.peonId);
              }
            }

            yield* startContainer(box.peonId, networkFor(box.template));

            if (!(yield* ready(box.peonId)).Running) {
              return yield* refusal(
                "Docker start did not leave the box running. Inspect its exit state, then retry resume.",
                503
              );
            }

            const { snapshot, ...metadata } = box;

            const updated =
              snapshot === undefined
                ? { ...metadata, state }
                : {
                    ...metadata,
                    state,
                    snapshot: {
                      bytes: snapshot.bytes,
                      path: snapshot.path,
                      sha256: snapshot.sha256,
                    },
                  };

            yield* save(updated);

            return { box: updated, restored: prepared !== undefined };
          }).pipe(withBrowserCapacity(box.template, box.peonId, sleeping));
        });

        const containerPresent = (id: string) =>
          docker([
            "ps",
            "-a",
            "--filter",
            `name=^/${containerOf(id)}$`,
            "--format",
            "{{.Names}}",
          ]).pipe(Effect.map((output) => output.trim() !== ""));

        const lastPromptReceipt = Effect.fn("Boxes.lastPromptReceipt")(
          function* lastPromptReceipt(id: string) {
            const requests = path.join(meta(id), "requests");

            const entries = (yield* fs.exists(requests))
              ? yield* fs.readDirectory(requests)
              : [];

            let newest: string | undefined;
            let began = 0;

            for (const entry of entries) {
              const file = path.join(requests, entry);
              const info = yield* fs.stat(file);

              const modified = Option.match(info.mtime, {
                onNone: () => 0,
                onSome: (date) => date.getTime(),
              });

              if (info.type === "Directory" && modified > began) {
                newest = `${file}.json`;
                began = modified;
              }
            }

            return newest;
          }
        );

        const recordOrphanedPrompt = Effect.fn("Boxes.recordOrphanedPrompt")(
          function* recordOrphanedPrompt(id: string) {
            const file = yield* lastPromptReceipt(id);

            if (file === undefined || !(yield* fs.exists(file))) {
              return;
            }

            const receipt = Schema.decodeOption(Schema.fromJsonString(Receipt))(
              yield* fs.readFileString(file)
            );

            if (
              Option.isSome(receipt) &&
              receipt.value.result === undefined &&
              receipt.value.error === undefined
            ) {
              yield* writeJson(file, {
                error: cutOff(),
                requestId: receipt.value.requestId,
              });
            }
          }
        );

        const repairOrphan = Effect.fn("Boxes.repairOrphan")(
          function* repairOrphan(box: BoxMetadata) {
            const id = box.peonId;

            yield* containerPresent(id).pipe(
              Effect.flatMap((present) =>
                present ? stop(id, runDocker, "defer") : Effect.void
              ),
              Effect.timeoutOrElse({
                duration: REPAIR_CONTAINER_TIMEOUT,
                orElse: () =>
                  Effect.fail(
                    refusal("Docker did not stop the container in time.", 503)
                  ),
              })
            );
            yield* cleanTemp(id);
            yield* recordOrphanedPrompt(id);
            yield* save({ ...box, state: yield* nextState(box.state, "LOST") });
            yield* Effect.logWarning(
              "Parked a box whose prompt turn had lost its manager"
            ).pipe(Effect.annotateLogs({ box: id }));
          },
          (repair, box) =>
            repair.pipe(
              Effect.tapError(({ message }) =>
                Effect.logError(
                  "Box still counts as running after its turn lost its manager. Check its container; the next request for this box repairs it again."
                ).pipe(
                  Effect.annotateLogs({
                    box: box.peonId,
                    failure: diagnosticOf(message),
                  })
                )
              ),
              Effect.mapError(stillRunning)
            )
        );

        const lockedAndRepaired = <A, E, R>(
          ids: readonly [string, ...string[]],
          effect: Effect.Effect<A, E, R>
        ) =>
          locked(
            ids,
            Effect.option(load(ids[0])).pipe(
              Effect.flatMap((box) =>
                Option.isSome(box) && box.value.state === "running"
                  ? repairOrphan(box.value)
                  : Effect.void
              ),
              Effect.andThen(effect)
            )
          );

        const findOrphans = Effect.fn("Boxes.findOrphans")(
          function* findOrphans() {
            const orphans: BoxMetadata[] = [];

            for (const entry of yield* fs.readDirectory(config.metadata)) {
              if (Schema.is(PeonId)(entry)) {
                const box = yield* fs.exists(metadataPath(entry)).pipe(
                  Effect.flatMap((recorded) =>
                    recorded ? Effect.asSome(load(entry)) : Effect.succeedNone
                  ),
                  Effect.catch(({ message }) =>
                    Effect.logError("Box record is unreadable").pipe(
                      Effect.annotateLogs({
                        box: entry,
                        failure: diagnosticOf(message),
                      }),
                      Effect.as(Option.none<BoxMetadata>())
                    )
                  )
                );

                if (Option.isSome(box) && box.value.state === "running") {
                  orphans.push(box.value);
                }
              }
            }

            return orphans;
          }
        );

        const snapshotRoot = Effect.fn("Boxes.snapshotRoot")(
          function* snapshotRoot() {
            const root = yield* fs.realPath(config.snapshots);

            if (root !== config.snapshots) {
              return yield* refusal(
                "Snapshot storage is not canonical. Restore the original snapshot root before retrying.",
                503
              );
            }

            return root;
          }
        );

        const snapshotPath = Effect.fn("Boxes.snapshotPath")(
          function* snapshotPath(
            box: BoxMetadata,
            canonical: SnapshotRoot = snapshotRoot()
          ) {
            const { snapshot } = box;
            const root = yield* canonical;

            if (
              snapshot === undefined ||
              path.dirname(snapshot.path) !== path.join(root, box.peonId) ||
              (yield* fs.lstat(snapshot.path)).type !== "File" ||
              (yield* fs.realPath(snapshot.path)) !== snapshot.path
            ) {
              return yield* refusal(
                "Box has no canonical recorded hibernation snapshot. Recover the original snapshot before retrying.",
                409
              );
            }

            return snapshot;
          }
        );

        const extractSnapshot = Effect.fn("Boxes.extractSnapshot")(
          function* extractSnapshot(
            box: BoxMetadata,
            part: "home" | "work",
            canonical?: SnapshotRoot
          ) {
            const snapshot = yield* snapshotPath(box, canonical);

            if ((yield* hash(snapshot.path)) !== snapshot.sha256) {
              return yield* refusal(
                "Recorded hibernation snapshot SHA differs. Recover the original before retrying.",
                409
              );
            }

            const staging = yield* fs.makeTempDirectoryScoped({
              directory: meta(box.peonId),
              prefix: "snapshot-read-",
            });

            yield* execute({
              executable: "tar",
              args: [
                "--no-same-owner",
                ...(part === "work" ? ["--same-permissions"] : []),
                "-xf",
                snapshot.path,
                "-C",
                staging,
                "--",
                part,
              ],
            });

            return path.join(staging, part);
          }
        );

        const archiveSource = Effect.fn("Boxes.archiveSource")(
          function* archiveSource(
            box: BoxMetadata,
            row?: string,
            canonical?: SnapshotRoot
          ) {
            const id = box.peonId;
            let source = home(id);

            if (box.state === "hibernated") {
              if (
                (yield* containerPresent(id)) ||
                (yield* fs.exists(base(id)))
              ) {
                return yield* refusal(
                  "Hibernated box still has a container or live tree. Reconcile the interrupted lifecycle before exporting history.",
                  409
                );
              }

              source = yield* extractSnapshot(box, "home", canonical);
            } else {
              const status = (yield* containerPresent(id))
                ? yield* ready(id)
                : undefined;

              if (
                box.state !== "suspended" ||
                (status !== undefined && (status.Running || status.Pid !== 0))
              ) {
                return yield* refusal(
                  `Box ${id} is not stopped; Pi may still be writing its session. POST /v1/boxes/${id}/export to stop an idle box before destroying it.`,
                  409
                );
              }

              yield* regrant(id);
            }

            const identity = {
              boxId: containerOf(id),
              host: hostname().split(".")[0] ?? hostname(),
            };

            const snapshotHome =
              box.state !== "hibernated" && box.snapshot !== undefined
                ? yield* extractSnapshot(box, "home", canonical)
                : undefined;

            return yield* collectArchive(
              source,
              box,
              row === undefined ? identity : { ...identity, row },
              snapshotHome
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
              Effect.mapError(archiveRefusal)
            );
          }
        );

        const openCustody = archive.open.pipe(Effect.mapError(archiveError));

        const publishArchive = Effect.fn("Boxes.publishArchive")(
          function* publishArchive(
            box: BoxMetadata,
            { files, manifest }: ArchiveSource,
            custody: OpenArchive
          ) {
            const latest = latestImmutableArchive(box);

            const receipt = yield* custody
              .put(
                latest === undefined
                  ? manifest
                  : linkManifest(manifest, latest),
                files
              )
              .pipe(Effect.mapError(archiveError));

            const proof = yield* custody
              .readBack(receipt, "publish")
              .pipe(Effect.mapError(archiveError));

            if (!ReadBackResult.$is("Verified")(proof)) {
              return yield* mismatch(
                box.peonId,
                `Primary archive read-back did not match: ${proof.reason}`
              );
            }

            const updated = { ...box, archive: receipt };
            yield* save(updated);

            return { box: updated, exportReceipt: proof.exportReceipt };
          }
        );

        const parkArchive = Effect.fn("Boxes.parkArchive")(
          function* parkArchive(box: BoxMetadata, row?: string) {
            if (archive.disabled === true) {
              return { parkExport: "disabled" } satisfies typeof Result.Type;
            }

            const source = yield* archiveSource(box, row);
            const current = currentArchive(box, source);

            if (
              current !== undefined &&
              (yield* archive.primaryReceiptExists(current))
            ) {
              return { parkExport: "unchanged" } satisfies typeof Result.Type;
            }

            const { exportReceipt } = yield* publishArchive(
              box,
              source,
              yield* openCustody
            );

            return {
              exportReceipt,
              parkExport:
                source.manifest.skipped.length === 0
                  ? "exported"
                  : "incomplete",
            } satisfies typeof Result.Type;
          },
          Effect.scoped,
          Effect.timeoutOrElse({
            duration:
              config.parkArchiveTimeout ??
              PROMPT_TIME_BUDGET.archiveAfterFailedTurn,
            orElse: () =>
              Effect.logWarning(
                "Park archive timed out; retry on the next park or DELETE"
              ).pipe(
                Effect.as({
                  parkExport: "failed",
                  parkExportFailure: "timeout",
                } satisfies typeof Result.Type)
              ),
          }),
          Effect.catch(({ _tag }) =>
            Effect.logWarning(
              "Park archive failed; retry on the next park or DELETE"
            ).pipe(
              Effect.annotateLogs({ failure: _tag }),
              Effect.as({ parkExport: "failed" } satisfies typeof Result.Type)
            )
          ),
          Effect.catchDefect((defect) =>
            Effect.logError(
              "Park archive defect; retry on the next park or DELETE"
            ).pipe(
              Effect.annotateLogs({
                cause: diagnosticOf(Cause.pretty(Cause.die(defect))),
              }),
              Effect.as({ parkExport: "failed" } satisfies typeof Result.Type)
            )
          )
        );

        const exportBox = Effect.fn("Boxes.export")(function* exportBox(
          id: string,
          row?: string
        ) {
          let box = yield* load(id);

          if (box.destroying !== undefined) {
            return yield* inProgress(box.destroying);
          }

          if (box.state === "running") {
            return yield* refusal(
              "Box is not stopped; wait for the active Pi prompt to exit, then retry export.",
              409
            );
          }

          const state = yield* nextState(box.state, "EXPORT");

          if (box.state === "idle") {
            yield* stop(id);
            box = { ...box, state };
            yield* save(box);
          }

          const source = yield* archiveSource(box, row);
          const custody = yield* openCustody;
          const current = currentArchive(box, source);

          if (current !== undefined) {
            const previous = yield* custody
              .readBack(current, "primary")
              .pipe(Effect.mapError(archiveError));

            if (ReadBackResult.$is("Verified")(previous)) {
              return { exportReceipt: previous.exportReceipt, state };
            }
          }

          const { exportReceipt } = yield* publishArchive(box, source, custody);

          return { exportReceipt, state };
        }, Effect.scoped);

        const proveArchive = Effect.fn("Boxes.proveArchive")(
          function* proveArchive(box: BoxMetadata, custody: OpenArchive) {
            const receipt = latestImmutableArchive(box);

            if (receipt === undefined) {
              return yield* needsExport(box.peonId);
            }

            const proof = yield* custody
              .readBack(receipt, "check")
              .pipe(Effect.mapError(archiveError));

            if (ReadBackResult.$is("ReplicaPending")(proof)) {
              return yield* new ReplicaPending({
                archiveId: archiveId(receipt),
                message: proof.reason,
                status: 409,
              });
            }

            if (ReadBackResult.$is("ReplicaMismatch")(proof)) {
              return yield* new ReplicaMismatch({
                archiveId: archiveId(receipt),
                message: proof.reason,
                status: 409,
              });
            }

            if (ReadBackResult.$is("Mismatch")(proof)) {
              return yield* mismatch(
                box.peonId,
                `Cannot verify primary custody: ${proof.reason}`
              );
            }

            return proof.exportReceipt;
          }
        );

        const authorizeWorkspace = Effect.fn("Boxes.authorizeWorkspace")(
          function* authorizeWorkspace(
            box: BoxMetadata,
            input: typeof Action.Type,
            canonical: SnapshotRoot
          ) {
            const { landedHead } = input;

            if (input.discardWorkspace === true && landedHead === undefined) {
              yield* Effect.logInfo(
                "Explicit peon workspace discard authorized"
              ).pipe(
                Effect.annotateLogs({
                  box: box.peonId,
                  requester: input.row ?? "authenticated box client",
                  requestId: input.requestId ?? "",
                })
              );

              return { abandoned: [], ignored: 0 };
            }

            if (landedHead === undefined || input.discardWorkspace === true) {
              return yield* unlanded(
                "Workspace teardown requires exactly one disposition."
              );
            }

            const verify = (directory: string) =>
              verifyWorkspace(
                directory,
                landedHead,
                box.image,
                managerUid,
                config.gid
              ).pipe(
                Effect.provideService(Runner, runner),
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path)
              );

            return box.state === "hibernated"
              ? yield* Effect.scoped(
                  extractSnapshot(box, "work", canonical).pipe(
                    Effect.flatMap(verify)
                  )
                )
              : yield* verify(work(box.peonId));
          }
        );

        const beginDestroy = Effect.fn("Boxes.beginDestroy")(
          function* beginDestroy(
            original: BoxMetadata,
            input: typeof Action.Type,
            custody: OpenArchive,
            canonical: SnapshotRoot
          ) {
            const id = original.peonId;

            if (original.state === "idle") {
              if (latestImmutableArchive(original) === undefined) {
                return yield* needsExport(id);
              }

              return yield* mismatch(
                id,
                "Box is not stopped; export must suspend it before destroy."
              );
            }

            yield* nextState(original.state, "DESTROY");

            const box = yield* Effect.scoped(
              Effect.gen(function* refreshArchive() {
                const source = yield* archiveSource(
                  original,
                  input.row,
                  canonical
                );

                const { skipped } = source.manifest;

                if (skipped.length > 0) {
                  return yield* new CustodyIncomplete({
                    skipped,
                    message: `Some session files were skipped. Recover them and POST /v1/boxes/${id}/export before destroying.`,
                    status: 409,
                  });
                }

                if (currentArchive(original, source) !== undefined) {
                  return original;
                }

                return (yield* publishArchive(original, source, custody)).box;
              })
            );

            const proof = yield* proveArchive(box, custody);

            const retainSnapshot =
              input.retained ?? box.snapshot?.retained === true;

            if (retainSnapshot && box.state !== "hibernated") {
              return yield* unlanded(
                "Hibernate the current workspace before retaining it."
              );
            }

            const snapshot =
              box.snapshot === undefined
                ? undefined
                : yield* snapshotPath(box, canonical);

            const { requestId } = input;
            const disposition = dispositionOf(input);

            if (disposition === undefined || requestId === undefined) {
              return yield* unlanded(
                "Workspace teardown requires exactly one disposition and a requestId."
              );
            }

            const workspace = yield* authorizeWorkspace(box, input, canonical);

            const bytesFreed =
              (yield* size(base(id), "strict")) +
              (retainSnapshot ? 0 : (snapshot?.bytes ?? 0));

            const marker = {
              ...workspace,
              ...supersededWork(
                box.state === "hibernated" ? undefined : snapshot?.bytes
              ),
              bytesFreed,
              disposition,
              requestId,
              receiptId: proof.id,
              retainSnapshot,
            };

            yield* save({ ...box, destroying: marker });

            return { exportReceipt: proof, marker };
          }
        );

        const destroyBox = Effect.fn("Boxes.destroy")(function* destroyBox(
          box: BoxMetadata,
          input: typeof Action.Type
        ) {
          if (box.state === "destroyed") {
            return (
              box.tombstone ??
              Tombstone.make({
                state: "destroyed",
                bytesFreed: 0,
                snapshotKept: box.snapshot !== undefined,
              })
            );
          }

          const id = box.peonId;

          if (
            box.destroying !== undefined &&
            (box.destroying.disposition !== dispositionOf(input) ||
              box.destroying.retainSnapshot !==
                (input.retained ?? box.snapshot?.retained === true))
          ) {
            return yield* inProgress(box.destroying);
          }

          const custody = yield* openCustody;

          const canonical =
            box.snapshot === undefined
              ? snapshotRoot()
              : Effect.succeed(yield* snapshotRoot());

          if (
            box.destroying !== undefined &&
            (box.archive === undefined ||
              box.destroying.receiptId !== archiveId(box.archive))
          ) {
            return yield* refusal(
              "Destroy marker does not match the recorded archive receipt. Reconcile host metadata before retrying DELETE.",
              409
            );
          }

          const { exportReceipt, marker } =
            box.destroying === undefined
              ? yield* beginDestroy(box, input, custody, canonical)
              : {
                  exportReceipt: yield* proveArchive(box, custody),
                  marker: box.destroying,
                };

          yield* execute({ args: ["-f", meta(id)], executable: "sync" });
          yield* sweepSnapshotReads(id);

          if (yield* containerPresent(id)) {
            yield* docker(["rm", "--force", containerOf(id)]).pipe(
              Effect.catch((error) =>
                containerPresent(id).pipe(
                  Effect.flatMap((present) =>
                    present ? Effect.fail(error) : Effect.void
                  )
                )
              )
            );
          }

          if (yield* fs.exists(base(id))) {
            yield* regrant(id);
            yield* owned(id);
            yield* fs.remove(base(id), { recursive: true });
          }

          const { snapshot, destroying: _destroying, ...metadata } = box;

          if (!marker.retainSnapshot && snapshot !== undefined) {
            yield* canonical;

            if (yield* fs.exists(snapshot.path)) {
              yield* snapshotPath(box, canonical);
              yield* fs.remove(snapshot.path);
            }
          }

          const tombstone = Tombstone.make({
            abandoned: marker.abandoned,
            ignored: marker.ignored,
            bytesFreed: marker.bytesFreed,
            exportReceipt,
            snapshotKept: marker.retainSnapshot,
            ...supersededWork(marker.snapshotBytes),
            state: "destroyed",
          });

          const finished = { ...metadata, state: tombstone.state, tombstone };
          yield* save(
            marker.retainSnapshot && snapshot !== undefined
              ? { ...finished, snapshot: { ...snapshot, retained: true } }
              : finished
          );

          return tombstone;
        });

        const promptFailure = Effect.fn("Boxes.promptFailure")(
          function* promptFailure(id: string, error: BridgeFailure) {
            const state = yield* load(id).pipe(
              Effect.map((box) => box.state),
              Effect.catch(() => Effect.succeed(undefined))
            );

            const failure = { message: error.message, status: error.status };

            return yield* new PromptFailed(
              Schema.is(PeonState)(state) ? { ...failure, state } : failure
            );
          }
        );

        const request = Effect.fn("Boxes.request")(function* request<E>(
          id: string,
          requestId: string,
          admit: Effect.Effect<
            void,
            BridgeFailure | PlatformError.PlatformError
          >,
          committedFailure: (error: BridgeFailure) => Effect.Effect<never, E>,
          operation: Effect.Effect<
            typeof Result.Type,
            BridgeFailure | RetryableBoxRefusal | PlatformError.PlatformError
          >
        ) {
          const requests = path.join(meta(id), "requests");
          const file = path.join(requests, `${yield* keyOf(requestId)}.json`);

          if (yield* fs.exists(file)) {
            const receipt = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(Receipt)
            )(yield* fs.readFileString(file)).pipe(
              Effect.mapError(() =>
                refusal(
                  "Box request receipt is corrupt. Recover its host-owned copy before retrying; repeating an unknown prompt could duplicate tools.",
                  503
                )
              )
            );

            if (receipt.requestId !== requestId) {
              return yield* refusal(
                "Request hash matched a different raw requestId; replaying that receipt could return another operation's result. Inspect the host receipt and use a distinct requestId.",
                409
              );
            }

            if (receipt.result !== undefined) {
              return receipt.result;
            }

            if (receipt.error !== undefined) {
              return yield* committedFailure(receipt.error);
            }

            return yield* new BoxRequestHeld({
              message:
                "This request began but has no committed result; repeating it could duplicate tool effects. GET /v1/boxes/{id} and reconcile the host request receipt before sending a new requestId.",
              status: 409,
            });
          }

          yield* admit;
          yield* fs.makeDirectory(requests, { mode: 0o700, recursive: true });
          yield* writeJson(file, { requestId });

          return yield* operation.pipe(
            Effect.catchTag("PlatformError", (error) =>
              Effect.fail(hostFailure(error))
            ),
            Effect.matchEffect({
              onFailure: (
                error
              ): Effect.Effect<
                never,
                E | RetryableBoxRefusal | PlatformError.PlatformError
              > =>
                Predicate.isTagged(error, "BoxCapacity") ||
                Predicate.isTagged(error, "BoxBuildRefused") ||
                Predicate.isTagged(error, "BoxDnsRefused") ||
                Predicate.isTagged(error, "BoxImageMissing") ||
                Predicate.isTagged(error, "BoxNetworkStale") ||
                Predicate.isTagged(error, "BoxNetworkUnavailable")
                  ? fs.remove(file).pipe(Effect.andThen(Effect.fail(error)))
                  : writeJson(file, { error, requestId }).pipe(
                      Effect.andThen(committedFailure(error))
                    ),
              onSuccess: (result) =>
                writeJson(file, { requestId, result }).pipe(Effect.as(result)),
            })
          );
        });

        const cloneWorkspace = Effect.fn("Boxes.cloneWorkspace")(
          function* cloneWorkspace(id: string, mirror: string, sha: string) {
            const staging = path.join(base(id), ".creating");

            const git = (...args: string[]) =>
              execute({ executable: "git", args: ["-C", staging, ...args] });

            yield* fs.remove(staging, { recursive: true, force: true });
            yield* execute({
              args: [
                "clone",
                "--quiet",
                "--local",
                "--no-hardlinks",
                "--no-checkout",
                "--",
                mirror,
                staging,
              ],
              executable: "git",
            });
            yield* git("checkout", "--detach", sha);

            if ((yield* git("rev-parse", "HEAD")).trim() !== sha) {
              return yield* refusal(
                "Git checkout differs from the pinned sha; using it would run the wrong code. Repair the local mirror and retry create.",
                409
              );
            }

            yield* git("remote", "remove", "origin");

            const refs = (...args: string[]) =>
              git("for-each-ref", "--format=%(refname)", ...args).pipe(
                Effect.map((text) => text.split("\n").filter(Boolean))
              );

            const inherited = yield* refs("refs/heads", "refs/tags");

            const reachableTags = new Set(
              yield* refs(`--merged=${sha}`, "refs/tags")
            );

            const input = inherited
              .filter((ref) => !reachableTags.has(ref))
              .map((ref) =>
                ref.startsWith("refs/heads/")
                  ? `update ${ref}\0${sha}\0\0`
                  : `delete ${ref}\0\0`
              )
              .join("");

            yield* execute({
              executable: "git",
              args: ["-C", staging, "update-ref", "--stdin", "-z"],
              input,
            });
            yield* git("reflog", "expire", "--expire=all", "--all");

            return yield* fs.rename(staging, work(id));
          }
        );

        const create = Effect.fn("Boxes.create")(
          function* create(input: typeof Create.Type) {
            const { peonId: id, template } = input;

            return yield* locked(
              [id],
              request(
                id,
                input.requestId,
                checkDisk,
                Effect.fail,
                Effect.gen(function* createBox() {
                  if (yield* fs.exists(metadataPath(id))) {
                    return yield* refusal(
                      `Box ${id} already exists; replacing it would discard its session. GET /v1/boxes/${id} or choose a new peonId.`,
                      409
                    );
                  }

                  const image = images[template.imageKey ?? "full"];

                  if (image === undefined) {
                    return yield* new BoxImageMissing({
                      message:
                        "Browser image is not configured. Set the browser entry in MISCHIEF_PEON_BOX_IMAGES to its immutable @sha256 digest and restart, then retry the same create request.",
                      state: "spawned",
                      status: 503,
                    });
                  }

                  const launch = yield* launchArgs(template, "spawned");

                  const box: BoxMetadata = {
                    image,
                    lastPromptAt: null,
                    peonId: id,
                    state: "idle",
                    template,
                  };

                  const prepared = yield* prepareContainer(box, launch.args);

                  return yield* Effect.gen(function* spawnPreparedBox() {
                    const mirror = config.mirrors[template.workspace.repo];

                    if (mirror === undefined || !path.isAbsolute(mirror)) {
                      return yield* refusal(
                        "No local walgit mirror is configured for this repo. Add its absolute mirror path to MISCHIEF_BOX_MIRRORS, then retry create.",
                        403
                      );
                    }

                    yield* requireBoxNetwork(prepared.network);
                    yield* fs.makeDirectory(base(id), {
                      mode: 0o770,
                      recursive: true,
                    });
                    yield* cloneWorkspace(id, mirror, template.workspace.sha);

                    const agent = path.join(
                      home(id),
                      agentDirs.PI_CODING_AGENT_DIR
                    );

                    yield* fs.makeDirectory(agent, {
                      mode: 0o770,
                      recursive: true,
                    });
                    yield* fs.writeFileString(
                      path.join(home(id), "append-system.md"),
                      [template.system, template.warm?.contract]
                        .filter((value) => value !== undefined)
                        .join("\n\n"),
                      { mode: 0o660 }
                    );

                    for (const doc of template.warm?.docs ?? []) {
                      const target = path.join(home(id), "warm", doc.path);
                      yield* fs.makeDirectory(path.dirname(target), {
                        mode: 0o770,
                        recursive: true,
                      });
                      yield* fs.writeFileString(target, doc.text, {
                        mode: 0o660,
                      });
                    }

                    yield* fs.writeFileString(
                      path.join(agent, "claude-bridge.json"),
                      JSON.stringify({
                        provider: {
                          env: {
                            ANTHROPIC_AUTH_TOKEN: "proxy",
                            ANTHROPIC_BASE_URL: prepared.baseUrl,
                          },
                          pathToClaudeCodeExecutable: "/usr/local/bin/claude",
                          plan: "max",
                        },
                      }),
                      { mode: 0o660 }
                    );

                    yield* prepareTree(id);
                    yield* owned(id, true);

                    yield* container(prepared, true);
                    yield* save(box);

                    return {
                      image,
                      peonId: id,
                      state: "idle",
                      workspace: template.workspace,
                    };
                  }).pipe(withBrowserCapacity(template, id, "spawned"));
                })
              )
            );
          },
          Effect.catchTag("PlatformError", hostFailure)
        );

        const act = Effect.fn("Boxes.act")(
          function* act(input: typeof Action.Type) {
            const id = input.peonId;

            if (input.action === "export") {
              return yield* lockedAndRepaired([id], exportBox(id, input.row));
            }

            const { requestId } = input;

            if (requestId === undefined) {
              return yield* refusal(
                "Supply a nonempty requestId for this box lifecycle action."
              );
            }

            if (input.action === "destroy") {
              return yield* lockedAndRepaired(
                [id],
                load(id).pipe(Effect.flatMap((box) => destroyBox(box, input)))
              );
            }

            return yield* lockedAndRepaired(
              input.action === "clone" && input.newPeonId !== undefined
                ? [id, input.newPeonId]
                : [id],
              request(
                id,
                requestId,
                Effect.gen(function* admitAllocation() {
                  if (
                    input.action === "prompt" ||
                    input.action === "clone" ||
                    (input.action === "resume" &&
                      (yield* load(id)).state === "hibernated")
                  ) {
                    yield* checkDisk;
                  }
                }),
                (error): Effect.Effect<never, BridgeFailure | PromptFailed> =>
                  input.action === "prompt"
                    ? promptFailure(id, error)
                    : Effect.fail(error),
                Effect.gen(function* actBox() {
                  const began = yield* Clock.currentTimeMillis;
                  let box = yield* load(id);

                  if (box.destroying !== undefined) {
                    return yield* refusal(
                      inProgress(box.destroying).message,
                      409
                    );
                  }

                  if (input.action === "resume") {
                    const result = yield* resume(box);

                    return {
                      restored: result.restored,
                      state: result.box.state,
                    };
                  }

                  if (input.action === "prompt") {
                    const text = yield* requireText(input.text);

                    let resumeMs = 0;

                    if (
                      box.state === "suspended" ||
                      box.state === "hibernated"
                    ) {
                      ({ box } = yield* resume(box));
                      resumeMs = (yield* Clock.currentTimeMillis) - began;
                    }

                    box = {
                      ...box,
                      lastPromptAt: yield* Clock.currentTimeMillis,
                      state: yield* nextState(box.state, "PROMPT"),
                    };
                    yield* save(box);

                    const requestKey = yield* keyOf(requestId);

                    const directory = path.join(
                      meta(id),
                      "requests",
                      requestKey
                    );

                    const parked = {
                      ...box,
                      state: "suspended",
                    } satisfies BoxMetadata;

                    const receipt = `${directory}.json`;

                    const parkAndRecord =
                      (
                        whenCutOff: Effect.Effect<
                          void,
                          PlatformError.PlatformError
                        >
                      ) =>
                      (cause: Cause.Cause<BridgeFailure>) =>
                        stop(
                          id,
                          docker,
                          Cause.hasInterrupts(cause) ? "defer" : "now"
                        ).pipe(
                          Effect.andThen(save(parked)),
                          Effect.andThen(
                            Cause.hasDies(cause)
                              ? Effect.void
                              : Option.match(Cause.findErrorOption(cause), {
                                  onNone: () => whenCutOff,
                                  onSome: (error) =>
                                    writeJson(receipt, {
                                      error,
                                      requestId,
                                    }),
                                })
                          ),
                          Effect.orDie
                        );

                    const recordCutOff = writeJson(receipt, {
                      error: cutOff(),
                      requestId,
                    });

                    const keepRecordedResult = Effect.void;

                    const limit = Duration.fromInputUnsafe(
                      config.promptTimeout ??
                        PROMPT_TIME_BUDGET.turnIncludingWake
                    );

                    const elapsed = (yield* Clock.currentTimeMillis) - began;

                    const remaining = Math.max(
                      0,
                      Duration.toMillis(limit) - elapsed
                    );

                    const turn = promptPi(
                      containerOf(id),
                      box.template,
                      text,
                      began,
                      resumeMs,
                      directory
                    ).pipe(
                      Effect.provideService(Runner, runner),
                      Effect.provideService(FileSystem.FileSystem, fs),
                      Effect.provideService(Path.Path, path),
                      Effect.timeoutOrElse({
                        duration: remaining,
                        orElse: () =>
                          Effect.fail(
                            refusal(
                              `This prompt turn passed the box manager's limit of ${Duration.toSeconds(limit)} seconds and was stopped. ${KEPT_AFTER_STOP}`,
                              504
                            )
                          ),
                      })
                    );

                    const copyIntoContainer = (result: typeof Result.Type) =>
                      docker(
                        [
                          "exec",
                          "-i",
                          containerOf(id),
                          "node",
                          "--input-type=module",
                          "-e",
                          "import{mkdir,writeFile}from'node:fs/promises';process.umask(0o0007);await mkdir('/home/peon/.box/requests',{recursive:true});const chunks=[];for await(const chunk of process.stdin)chunks.push(chunk);await writeFile(process.argv[1],Buffer.concat(chunks))",
                          `/home/peon/.box/requests/${requestKey}.json`,
                        ],
                        JSON.stringify({ requestId, result })
                      );

                    const idle = {
                      ...box,
                      state: yield* nextState(box.state, "DONE"),
                    };

                    return yield* Effect.uninterruptibleMask((interruptible) =>
                      Effect.gen(function* runPrompt() {
                        const result = yield* interruptible(turn).pipe(
                          Effect.catchTag("PlatformError", hostFailure),
                          Effect.onError(parkAndRecord(recordCutOff))
                        );

                        yield* save(idle).pipe(
                          Effect.andThen(
                            writeJson(receipt, { requestId, result })
                          ),
                          Effect.andThen(
                            interruptible(copyIntoContainer(result))
                          ),
                          Effect.catchTag("PlatformError", hostFailure),
                          Effect.onError(parkAndRecord(keepRecordedResult))
                        );

                        return result;
                      })
                    ).pipe(
                      Effect.tapError(() => parkArchive(parked, input.row))
                    );
                  }

                  const state = yield* nextState(
                    box.state,
                    input.action.toUpperCase()
                  );

                  if (input.action === "suspend") {
                    yield* stop(id);

                    const parked = { ...box, state };
                    yield* save(parked);

                    return {
                      state,
                      ...(yield* parkArchive(parked, input.row)),
                    };
                  }

                  if (input.action === "hibernate") {
                    if (box.state === "hibernated") {
                      const previous = box.snapshot;

                      if (
                        input.retained !== undefined &&
                        previous !== undefined
                      ) {
                        const { retained: _retained, ...evidence } =
                          yield* snapshotPath(box);

                        const snapshot = input.retained
                          ? { ...evidence, retained: input.retained }
                          : evidence;

                        yield* save({ ...box, snapshot });

                        return { snapshot, state };
                      }

                      return {
                        snapshot: previous,
                        state,
                        ...(yield* parkArchive(box, input.row)),
                      };
                    }

                    yield* stop(id);
                    yield* regrant(id);
                    yield* owned(id);
                    const directory = path.join(yield* snapshotRoot(), id);
                    yield* fs.makeDirectory(directory, {
                      mode: 0o700,
                      recursive: true,
                    });

                    const file = path.join(
                      directory,
                      `${yield* Clock.currentTimeMillis}-${yield* keyOf(requestId)}.tar`
                    );

                    yield* execute({
                      args: [
                        "--hard-dereference",
                        "-cf",
                        `${file}.tmp`,
                        "-C",
                        base(id),
                        "work",
                        "home",
                      ],
                      executable: "tar",
                    });
                    yield* fs.rename(`${file}.tmp`, file);

                    const snapshot = {
                      bytes: Number((yield* fs.stat(file)).size),
                      path: file,
                      sha256: yield* hash(file),
                    };

                    const recorded =
                      input.retained === true
                        ? { ...snapshot, retained: input.retained }
                        : snapshot;

                    const parked = { ...box, snapshot: recorded, state };
                    yield* save(parked);
                    yield* docker(["rm", containerOf(id)]);
                    yield* fs.remove(base(id), { recursive: true });

                    return {
                      snapshot: recorded,
                      state,
                      ...(yield* parkArchive(parked, input.row)),
                    };
                  }

                  const target = input.newPeonId;

                  if (target === undefined || target === id) {
                    return yield* refusal(
                      "Clone needs a distinct newPeonId; copying over the source would lose its session. Retry clone with a new id."
                    );
                  }

                  if (
                    (yield* fs.exists(meta(target))) ||
                    (yield* fs.exists(base(target)))
                  ) {
                    return yield* refusal(
                      "Clone target already exists; replacing it would discard another session. Choose a newPeonId and retry clone.",
                      409
                    );
                  }

                  const launch = yield* launchArgs(box.template);

                  const clone: BoxMetadata = {
                    image: box.image,
                    lastPromptAt: box.lastPromptAt,
                    peonId: target,
                    state: "suspended",
                    template: box.template,
                  };

                  const prepared = yield* prepareContainer(clone, launch.args);

                  yield* requireBoxNetwork(prepared.network);
                  yield* fs.makeDirectory(meta(target), {
                    mode: 0o700,
                    recursive: true,
                  });

                  if (box.state === "hibernated") {
                    yield* restore(box, target);
                  } else {
                    yield* regrant(id);
                    yield* owned(id);
                    yield* fs.makeDirectory(base(target), { mode: 0o770 });
                    yield* execute({
                      args: [
                        "-R",
                        "--preserve=mode,timestamps",
                        "--",
                        work(id),
                        home(id),
                        base(target),
                      ],
                      executable: "cp",
                    });
                    yield* prepareTree(target);
                    yield* owned(target);
                  }

                  yield* container(prepared, false);
                  yield* save(clone);

                  return { peonId: target, state: "suspended" };
                })
              )
            );
          },
          Effect.catchTag("PlatformError", hostFailure)
        );

        const inspect = Effect.fn("Boxes.inspect")(
          function* inspect(id: string) {
            yield* Schema.decodeUnknownEffect(PeonId)(id).pipe(
              Effect.mapError(() =>
                refusal(
                  "Invalid peonId could escape the box directory. Use 1–40 lowercase letters, digits or hyphens, starting with a letter or digit."
                )
              )
            );
            const box = yield* load(id);
            let processes = 0;

            if (!["hibernated", "destroyed"].includes(box.state)) {
              const status = yield* ready(id);

              if (
                box.state === "suspended" &&
                (status.Running || status.Pid !== 0)
              ) {
                return yield* refusal(
                  "Suspended box still has a Docker process; its stored state is stale. Inspect Docker state and retry suspend before claiming zero processes.",
                  503
                );
              }

              if (status.Running) {
                const top = yield* docker([
                  "top",
                  containerOf(id),
                  "-eo",
                  "pid",
                ]);

                processes = Math.max(0, top.trim().split("\n").length - 1);
              }
            }

            if (yield* fs.exists(base(id))) {
              yield* regrant(id);
            }

            return {
              bytes: yield* Effect.all({
                home: size(home(id), "advisory"),
                snapshot: Effect.succeed(box.snapshot?.bytes ?? 0),
                work: size(work(id), "advisory"),
              }).pipe(Effect.orElseSucceed(() => null)),
              container: ["hibernated", "destroyed"].includes(box.state)
                ? null
                : containerOf(id),
              lastPromptAt: box.lastPromptAt,
              processes,
              state: box.state,
            };
          },
          Effect.catchTag("PlatformError", hostFailure)
        );

        const tail = Effect.fn("Boxes.tail")(
          function* tail(
            id: string,
            query: typeof PeonTailQuery.Type,
            mode?: "resume"
          ) {
            yield* Schema.decodeUnknownEffect(PeonId)(id).pipe(
              Effect.mapError(() =>
                refusal(
                  "Invalid peonId. Call listPeons and retry tailPeon with an existing id."
                )
              )
            );
            const box = yield* load(id);

            if (box.peonId !== id) {
              return yield* refusal(
                "Box metadata does not match its id. Check the box record before retrying tailPeon.",
                503
              );
            }

            if (
              box.state === "hibernated" ||
              box.state === "destroyed" ||
              box.state === "absent"
            ) {
              return { reason: box.state, status: "not-live" } as const;
            }

            return yield* readSessionTail(base(box.peonId), query, mode);
          },
          Effect.catchTag("PlatformError", hostFailure)
        );

        const checkBundleState = (id: string, phase: "before" | "after") =>
          Effect.gen(function* checkState() {
            const box = yield* load(id);

            if (box.peonId !== id || box.destroying !== undefined) {
              return yield* refusal(
                "Box metadata mismatches its id or destruction has started. Check the box record before retrying readPeonBundle.",
                503
              );
            }

            if (box.state === "running") {
              return yield* new PeonBundleRefused({
                code: "BundleBoxRunning",
                message:
                  "A prompt may still be writing packet.bundle. Retry readPeonBundle after it finishes.",
                status: 409,
              });
            }

            if (box.state === "idle" || box.state === "suspended") {
              return yield* Effect.void;
            }

            if (box.state === "hibernated") {
              return yield* new PeonBundleRefused({
                code: "BundleBoxHibernated",
                message:
                  "The box is hibernated and reading its bundle would unpack the full home. Resume it first, then retry readPeonBundle.",
                status: 409,
              });
            }

            return yield* refusal(
              `Box ${id} is ${box.state}; readPeonBundle only works for idle or suspended boxes.`,
              409
            );
          }).pipe(
            Effect.catchTag("PlatformError", hostFailure),
            Effect.catchTag("BridgeFailure", (failure) =>
              Effect.gen(function* bundleFailure() {
                const missing =
                  failure.status === 404 &&
                  phase === "before" &&
                  !(yield* Ref.get(locks)).has(id);

                return yield* new PeonBundleRefused({
                  code: missing ? "BundleBoxMissing" : "BundleBoxUnavailable",
                  message: missing
                    ? failure.message
                    : "Box is unavailable or changing. Call inspectPeon and retry readPeonBundle when idle or suspended.",
                  status: missing ? 404 : 409,
                });
              })
            )
          );

        const readBundle = Effect.fn("Boxes.readBundle")(function* readBundle(
          id: string
        ) {
          if (!Schema.is(PeonId)(id)) {
            return yield* new PeonBundleRefused({
              code: "BundleBoxUnavailable",
              message:
                "Invalid peonId. Call listPeons and retry readPeonBundle with an existing id.",
              status: 409,
            });
          }

          yield* checkBundleState(id, "before");
          const result = yield* Effect.result(readBundleFile(base(id)));
          yield* checkBundleState(id, "after");

          return yield* Effect.fromResult(result);
        });

        const orphans = yield* findOrphans();

        yield* Ref.update(
          locks,
          (held) => new Set([...held, ...orphans.map(({ peonId }) => peonId)])
        );
        yield* Effect.forEach(
          orphans,
          (box) =>
            repairOrphan(box).pipe(
              Effect.ignore,
              Effect.ensuring(unlock([box.peonId]))
            ),
          { concurrency: REPAIRS_AT_ONCE, discard: true }
        ).pipe(Effect.forkScoped);

        return Boxes.of({ act, create, inspect, ownerAt, readBundle, tail });
      }).pipe(Effect.catchTag("PlatformError", hostFailure))
    );
}
