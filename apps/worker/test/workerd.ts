// @effect-diagnostics nodeBuiltinImport:off -- The eviction test runs the real workerd binary as a child process, kills it with SIGKILL and restarts it on the same disk; Effect has no wrapper that sends SIGKILL to a long-running server.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";

import { peonContracts } from "@mischief/core";
import type { DocumentsValue } from "@rat-king/mailbox-client/auth";
import {
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Schedule,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { bearer, freshCaller, MISCHIEF_DID } from "./callers.js";
import type { Caller } from "./callers.js";

export { AUDIENCE, bearer, freshCaller, MISCHIEF_DID } from "./callers.js";

export type { Caller, ClaimsChange } from "./callers.js";

export interface Workerd {
  readonly dir: string;
  readonly driver: Caller;
  port: number;
  boxPort?: number | undefined;
}

const PORT_RETRIES = 3;

const PORT_TAKEN =
  /Fatal uncaught kj::Exception: [^\n]*bind\(\): Address already in use/u;

export class PortTaken extends Schema.TaggedError<PortTaken>()("PortTaken", {
  port: Schema.Int,
}) {
  override get message() {
    return `workerd could not listen on ${this.port} because another process took it, and ${PORT_RETRIES} new ports were taken too. Rerun the test when the host is quieter.`;
  }
}

const PortSchema = Schema.Struct({ port: Schema.Int });

const decodeListening = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      event: Schema.Literal("listen"),
      port: Schema.Int,
      socket: Schema.Literal("http"),
    })
  )
);

const listening = (child: ChildProcess, port: number) =>
  Effect.callback<number, PortTaken>((resume) => {
    let pending = "";
    let errors = "";

    const onErrorOutput = (chunk: Buffer) => {
      errors += chunk.toString();
    };

    const onData = (chunk: Buffer) => {
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";

      for (const line of lines) {
        if (
          Option.exists(decodeListening(line), (event) => event.port === port)
        ) {
          resume(Effect.succeed(port));
        }
      }
    };

    const onError = (error: Error) => {
      resume(Effect.die(error));
    };

    const onClose = (code: number | null, signal: string | null) => {
      resume(
        PORT_TAKEN.test(errors)
          ? Effect.fail(new PortTaken({ port }))
          : Effect.die(
              `workerd exited before listening on ${port}: code=${code}, signal=${signal}; check the test worker bundle and config.capnp, then rerun the test. It said: ${errors.slice(-2000)}`
            )
      );
    };

    child.stdout?.on("data", onData);
    child.once("error", onError);
    child.once("close", onClose);
    child.stderr?.on("data", onErrorOutput);

    return Effect.sync(() => {
      child.stdout?.off("data", onData);
      child.off("error", onError);
      child.off("close", onClose);
      child.stderr?.off("data", onErrorOutput);
      child.stderr?.resume();
    });
  }).pipe(Effect.timeout("5 seconds"));

export const freePort = Effect.callback<number>((resume) => {
  const server = createServer();

  server.listen(0, "127.0.0.1", () => {
    const port = Schema.decodeUnknownOption(PortSchema)(server.address());

    server.close(() => {
      resume(
        Option.match(port, {
          onNone: () => Effect.die("the OS gave no port"),
          onSome: ({ port: found }) => Effect.succeed(found),
        })
      );
    });
  });
});

export const anHourFromNow = DateTime.now.pipe(
  Effect.map((now) => DateTime.formatIso(DateTime.add(now, { hours: 1 })))
);

const textBinding = (name: string, value: string | undefined) =>
  value === undefined
    ? ""
    : `(name = ${JSON.stringify(name)}, text = ${JSON.stringify(value)}),`;

interface SignedBox {
  readonly port: number;
  readonly url: string;
  readonly signer: string;
  readonly reader: string;
}

const boxSettings = (boxPort: number | undefined, signedBox?: SignedBox) => {
  if (boxPort === undefined && signedBox === undefined) {
    return {
      bindings: "",
      namespaces: "",
      ingress: "",
      outbound: "",
      readers: [],
    };
  }

  return {
    bindings: `(name = "PEON", durableObjectNamespace = "Peon"),
    (name = "PEON_TEMPLATES", durableObjectNamespace = "PeonTemplates"),
    (name = "MISCHIEF_PEON_BOXES", text = "on"),
    ${textBinding("MISCHIEF_BOX_URL", signedBox?.url ?? "http://192.0.2.1")}
    ${textBinding("MISCHIEF_BOX_LINK", signedBox === undefined ? undefined : "signed")}
    ${textBinding("MISCHIEF_BOX_LINK_SIGNER", signedBox?.signer)}
    (name = "MISCHIEF_BOX_KEY", text = "fake-box-key"),`,
    namespaces:
      '(className = "Peon", uniqueKey = "mischief-peon", enableSql = true), (className = "PeonTemplates", uniqueKey = "mischief-peon-templates", enableSql = true),',
    ingress:
      signedBox === undefined
        ? ""
        : `(name = "ingress", external = (address = "127.0.0.1:${signedBox.port}", http = ())),`,
    outbound:
      signedBox === undefined
        ? 'globalOutbound = "box",'
        : 'globalOutbound = "ingress",',
    readers: signedBox === undefined ? [] : [signedBox.reader],
  };
};

const configOf = (
  dir: string,
  port: number,
  guardMs: number,
  callers: DocumentsValue,
  jevKey: string | undefined,
  stepKinds: string,
  mailReach: string,
  boxPort: number | undefined,
  peonReaders: readonly string[],
  peonCloners: readonly string[],
  watchOwners: readonly string[] | undefined,
  watchMail: { readonly port: number; readonly identity: string } | undefined,
  fleetAdmission: "on" | "off" | undefined,
  fleetDefaults: string | undefined,
  fleetCallerThinks: string | undefined,
  holdAlarmTo: string | undefined,
  admissionReservedNames: string | undefined,
  deskWakeSender: string | undefined,
  listedScan: string | undefined,
  listedScanUntil: string,
  evidenceBindings: string,
  authBindings: string,
  box: ReturnType<typeof boxSettings>
) => `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "disk", disk = (path = "${dir}/do", writable = true)),
    ${boxPort === undefined ? "" : '(name = "box", worker = .boxWorker),'}
    ${box.ingress}
    ${watchMail === undefined ? "" : `(name = "watch-mail", external = (address = "127.0.0.1:${watchMail.port}", http = ())),`}
  ],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")${boxPort === undefined ? "" : `, (name = "box", address = "127.0.0.1:${boxPort}", http = (), service = "box")`}],
);
const worker :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "2026-09-01",
  ${watchMail === undefined ? "" : 'globalOutbound = "watch-mail",'}
  ${box.outbound}
  durableObjectNamespaces = [
    (className = "PlanRun", uniqueKey = "mischief-plan-run", enableSql = true),
    (className = "ServiceTokenLedger", uniqueKey = "mischief-service-tokens", enableSql = true),
    (className = "DeskWaker", uniqueKey = "mischief-desk-waker", enableSql = true),
    (className = "Postbox", uniqueKey = "mischief-postbox", enableSql = true),
    (className = "Schedule", uniqueKey = "mischief-schedule", enableSql = true),
    (className = "CallerThinks", uniqueKey = "mischief-caller-thinks", enableSql = true),
    ${fleetAdmission === undefined ? "" : '(className = "FleetDirectory", uniqueKey = "mischief-fleet-directory", enableSql = true),'}

    ${watchOwners === undefined ? "" : '(className = "WatchObject", uniqueKey = "mischief-watch", enableSql = true),'}
    ${box.namespaces}
  ],
  durableObjectStorage = (localDisk = "disk"),
  bindings = [
    (name = "PLAN_RUN", durableObjectNamespace = "PlanRun"),
    (name = "SERVICE_TOKENS", durableObjectNamespace = "ServiceTokenLedger"),
    (name = "DESK_WAKER", durableObjectNamespace = "DeskWaker"),
    (name = "MISCHIEF_DESK_WAKE", text = "on"),
    ${textBinding("MISCHIEF_DESK_WAKE_SENDER", deskWakeSender)}
    ${textBinding("MISCHIEF_LISTED_SCAN", listedScan)}
    ${textBinding("MISCHIEF_LISTED_SCAN_UNTIL", listedScanUntil)}
    ${evidenceBindings}
    (name = "POSTBOX", durableObjectNamespace = "Postbox"),
    (name = "SCHEDULE", durableObjectNamespace = "Schedule"),
    (name = "CALLER_THINKS", durableObjectNamespace = "CallerThinks"),
    ${fleetAdmission === undefined ? "" : `(name = "FLEET_DIRECTORY", durableObjectNamespace = "FleetDirectory"), (name = "MISCHIEF_FLEET_ADMISSION", text = "${fleetAdmission}"),`}
    ${fleetDefaults === undefined ? "" : `(name = "MISCHIEF_FLEET_DEFAULTS", text = ${JSON.stringify(fleetDefaults)}),`}
    ${textBinding("MISCHIEF_FLEET_CALLER_THINKS", fleetCallerThinks)}
    ${textBinding("MISCHIEF_ADMISSION_RESERVED_NAMES", admissionReservedNames)}
    ${holdAlarmTo === undefined ? "" : `(name = "MISCHIEF_HOLD_ALARM_TO", text = ${JSON.stringify(holdAlarmTo)}),`}
    ${watchOwners === undefined ? "" : '(name = "WATCH", durableObjectNamespace = "WatchObject"), (name = "MISCHIEF_WATCH_HTTP_HOSTS", text = "checks.example.invalid"),'}
    ${box.bindings}
    (name = "MISCHIEF_PEON_GRANTS", text = ${JSON.stringify(
      JSON.stringify({
        ...Object.fromEntries(
          box.readers.map((did) => [did, ["readPeonBundle"]])
        ),
        ...Object.fromEntries(peonReaders.map((did) => [did, ["inspectPeon"]])),
        ...Object.fromEntries(
          peonCloners.map((did) => [did, ["spawnPeon", "clonePeon"]])
        ),
        ...Object.fromEntries(
          (watchOwners ?? []).map((did) => [did, ["armWatch"]])
        ),
        [callers[0]?.id ?? ""]: [
          ...peonContracts.flatMap(({ name }) =>
            name === "tailPeon" ? [] : [name]
          ),
          ...(watchOwners === undefined ? [] : ["armWatch"]),
        ],
      })
    )}),

    ${
      watchMail === undefined
        ? ""
        : `(name = "MISCHIEF_MAILBOX_URL", text = "https://mail.example.invalid"),
    (name = "MISCHIEF_MAILBOX_DID", text = "did:web:mail.example.invalid"),
    (name = "MISCHIEF_IDENTITY", text = ${JSON.stringify(watchMail.identity)}),`
    }
    ${authBindings}
    (name = "MISCHIEF_MAIL_REACH", text = ${JSON.stringify(mailReach)}),
    (name = "MISCHIEF_MODEL", text = "faux"),
    (name = "MISCHIEF_GUARD_MS", text = "${guardMs}"),
    (name = "MISCHIEF_STEP_KINDS", text = ${JSON.stringify(stepKinds)}),
    (name = "MISCHIEF_JUDGE", text = "shadow"),${jevKey === undefined ? "" : `\n    (name = "MISCHIEF_JEV_KEY", text = "${jevKey}"),`}
  ],
);
`;

const boxConfig = `const boxWorker :Workerd.Worker = (
  modules = [(name = "box.js", esModule = embed "box.js")],
  compatibilityDate = "2026-09-01",
  durableObjectNamespaces = [(className = "FakeBox", uniqueKey = "fake-peon-box", enableSql = true)],
  durableObjectStorage = (localDisk = "disk"),
  bindings = [(name = "TEST_BOX", durableObjectNamespace = "FakeBox")],
);
`;

const appDir = Path.Path.use(({ resolve }) =>
  Effect.succeed(resolve(import.meta.dirname, ".."))
);

export const prepare = (
  guardMs: number,
  others: readonly Caller[] = [],
  jevKey?: string,
  options: {
    readonly bundle?: string | undefined;
    readonly evidence?:
      | {
          readonly operatorDid: string;
          readonly issuerCommit: string;
          readonly operatorDocument?: Caller["document"];
        }
      | undefined;
    readonly fleetAdmission?: "on" | "off";
    readonly fleetDefaults?: string;
    readonly fleetCallerThinks?: string;
    readonly holdAlarmTo?: string;
    readonly admissionReservedNames?: string;
    readonly deskWakeSender?: string;
    readonly listedScan?: string;
    readonly listedScanUntil?: string | undefined;
    readonly stepKinds?: string;
    readonly mayMail?: readonly string[];
    readonly mailReach?: string;
    readonly driverName?: string;
    readonly callerConfig?: (documents: DocumentsValue) => string;
    readonly omitAuthBinding?: "did" | "callers";
    readonly peons?: boolean;
    readonly signedBox?: SignedBox;
    readonly peonReaders?: readonly string[];
    readonly peonCloners?: readonly string[];
    readonly watchOwners?: readonly string[];
    readonly watchMail?: { readonly port: number; readonly identity: string };
  } = {}
) =>
  Effect.gen(function* prepareWorkerd() {
    const driver = yield* freshCaller(options.driverName ?? "driver");
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const app = yield* appDir;
    const dir = yield* fs.makeTempDirectoryScoped();
    const port = yield* freePort;
    const boxPort = options.peons === true ? yield* freePort : undefined;

    yield* fs.makeDirectory(path.join(dir, "do"));
    yield* fs.copyFile(
      options.bundle ?? path.join(app, "dist", "worker.js"),
      path.join(dir, "worker.js")
    );

    if (boxPort !== undefined) {
      yield* fs.copyFile(
        path.join(app, "dist", "peon-box.js"),
        path.join(dir, "box.js")
      );
    }

    yield* fs.writeFileString(
      path.join(dir, "config.capnp"),
      configOf(
        dir,
        port,
        guardMs,
        [driver, ...others].map(({ document }) => document),
        jevKey,
        options.stepKinds ?? "",
        options.mailReach ??
          JSON.stringify(
            options.mayMail === undefined
              ? {}
              : { [driver.did]: options.mayMail }
          ),
        boxPort,
        options.peonReaders ?? [],
        options.peonCloners ?? [],
        options.watchOwners,
        options.watchMail,
        options.fleetAdmission,
        options.fleetDefaults,
        options.fleetCallerThinks,
        options.holdAlarmTo,
        options.admissionReservedNames,
        options.deskWakeSender,
        options.listedScan,
        options.listedScanUntil ?? (yield* anHourFromNow),
        textBinding("MISCHIEF_ARM_OPERATOR", options.evidence?.operatorDid) +
          textBinding(
            "MISCHIEF_LOOKUP_OPERATOR_DOCUMENT",
            JSON.stringify(options.evidence?.operatorDocument)
          ) +
          textBinding(
            "MISCHIEF_LOOKUP_ISSUER_COMMIT",
            options.evidence?.issuerCommit
          ),
        textBinding(
          "MISCHIEF_DID",
          options.omitAuthBinding === "did" ? undefined : MISCHIEF_DID
        ) +
          textBinding(
            "MISCHIEF_CALLERS",
            options.omitAuthBinding === "callers"
              ? undefined
              : (options.callerConfig ?? JSON.stringify)(
                  [driver, ...others].map(({ document }) => document)
                )
          ),
        boxSettings(boxPort, options.signedBox)
      ) + (boxPort === undefined ? "" : boxConfig)
    );

    return { boxPort, dir, driver, port } satisfies Workerd;
  });

export const postAs = (
  { port }: Workerd,
  capability: string,
  body: Schema.Json,
  authorization: string
) =>
  HttpClientRequest.post(`http://127.0.0.1:${port}/${capability}`).pipe(
    HttpClientRequest.setHeader("authorization", authorization),
    HttpClientRequest.bodyJsonUnsafe(body),
    HttpClient.execute,
    Effect.flatMap((response) =>
      response.json.pipe(
        Effect.map((json) => ({ body: json, status: response.status }))
      )
    )
  );

export const postStored = (
  world: Workerd,
  capability: string,
  body: Schema.Json,
  caller: Caller = world.driver
) =>
  bearer(caller, capability).pipe(
    Effect.flatMap((authorization) =>
      postAs(world, capability, body, authorization)
    )
  );

const advancing = new Set([
  "submitPlan",
  "resumeRun",
  "answerRun",
  "deliverReply",
  "extendRun",
]);

const StoredReport = Schema.Struct({
  runId: Schema.String,
  status: Schema.String,
});

const storedReport = Schema.decodeUnknownOption(StoredReport);

export const post = (
  world: Workerd,
  capability: string,
  body: Schema.Json,
  caller: Caller = world.driver
) =>
  Effect.gen(function* storeThenPoll() {
    const stored = yield* postStored(world, capability, body, caller);

    const revision = Schema.decodeUnknownOption(
      Schema.Struct({ dryRun: Schema.Boolean, run: StoredReport })
    )(stored.body);

    const report =
      Option.isSome(revision) && !revision.value.dryRun
        ? Option.some(revision.value.run)
        : storedReport(stored.body);

    if (
      stored.status !== 200 ||
      (!advancing.has(capability) && capability !== "reviseRun") ||
      Option.isNone(report)
    ) {
      return stored;
    }

    const settled = yield* postStored(
      world,
      "inspectRun",
      { runId: report.value.runId },
      caller
    ).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("10 millis"),
        while: ({ body: current }) =>
          Option.match(storedReport(current), {
            onNone: () => false,
            onSome: ({ status }) => status === "running",
          }),
      }),
      Effect.timeout("60 seconds")
    );

    return Option.isSome(revision)
      ? {
          ...settled,
          body: {
            ...(yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
              stored.body
            )),
            run: settled.body,
          },
        }
      : settled;
  });

export const getJson = ({ port }: Workerd, route: string, authorization = "") =>
  HttpClientRequest.get(`http://127.0.0.1:${port}${route}`).pipe(
    HttpClientRequest.setHeader("authorization", authorization),
    HttpClient.execute,
    Effect.flatMap((response) =>
      response.json.pipe(
        Effect.map((json) => ({
          body: json,
          retryAfter: response.headers["retry-after"],
          status: response.status,
        }))
      )
    )
  );

const exited = (child: ChildProcess) =>
  Effect.callback<string>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resume(Effect.succeed("exited"));

      return;
    }

    child.once("exit", () => {
      resume(Effect.succeed("exited"));
    });
  });

export const kill = (child: ChildProcess) =>
  Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(exited(child)));

const launch = (world: Workerd, logs?: string[]) =>
  Effect.gen(function* launchWorkerd() {
    const path = yield* Path.Path;
    const app = yield* appDir;

    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        spawn(
          path.join(app, "node_modules", ".bin", "workerd"),
          [
            "serve",
            "--control-fd=1",
            `--socket-addr=http=127.0.0.1:${world.port}`,
            ...(world.boxPort === undefined
              ? []
              : [`--socket-addr=box=127.0.0.1:${world.boxPort}`]),
            "config.capnp",
          ],
          { cwd: world.dir, stdio: ["ignore", "pipe", "pipe"] }
        )
      ),
      kill
    );

    if (logs !== undefined) {
      const capture = (chunk: Buffer) => {
        logs.push(chunk.toString());
      };

      child.stderr.on("data", capture);
      child.stdout.on("data", capture);
    }

    yield* listening(child, world.port);

    return child;
  });

export const start = (
  world: Workerd,
  logs?: string[],
  nextPort: Effect.Effect<number> = freePort
) =>
  Effect.gen(function* startWorkerd() {
    let retries = 0;

    const child = yield* launch(world, logs).pipe(
      Effect.tapErrorTag("PortTaken", () =>
        retries === PORT_RETRIES
          ? Effect.void
          : Effect.gen(function* movePorts() {
              retries += 1;
              world.port = yield* nextPort;

              if (world.boxPort !== undefined) {
                world.boxPort = yield* nextPort;
              }
            })
      ),
      Effect.retry({ times: PORT_RETRIES, while: Schema.is(PortTaken) })
    );

    yield* post(world, "inspectRun", {});

    return child;
  });
