import { normalizeContext } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  NodeHttpClient,
  NodeHttpServer,
  NodeServices,
} from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { toHttpApi } from "@mischief/capability/http-api";
import {
  fullPeonTemplate,
  PeonBundle,
  PeonRefused,
  PeonReport,
} from "@mischief/core";
import { BridgeFailure } from "@mischief/model-bridge/bridge-failure";
import { base64url, Claims, unbase64url } from "@rat-king/mailbox-client/auth";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import * as Arbitrary from "effect/Arbitrary";
import * as Digest from "effect/crypto/Digest";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
} from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { TestClock } from "effect/testing";

import { BoxTailCursorStale } from "../../worker/src/box-tail-cursor-stale.js";
import { resolvePeonAddress } from "../../worker/src/peon-address.js";
import { peonBox } from "../../worker/src/peon-box.js";
import { hashPeonText } from "../../worker/src/peon-crypto.js";
import { peonHost } from "../../worker/src/peon-host.js";
import type {
  PeonRequestReceipt,
  PeonStoredValue,
} from "../../worker/src/peon-state.js";
import { fetchPeonTail } from "../../worker/src/peon-tail.js";
import { SignedTail, signedTailPeon } from "../../worker/src/signed-tail.js";
import {
  freshCaller,
  post as postPeon,
  prepare,
  start as startWorkerd,
} from "../../worker/test/workerd.js";
import { archiveDiskLayer } from "../src/box/archive-disk.js";
import { agentDirs, isArchivePath, sha256 } from "../src/box/archive-source.js";
import {
  ArchivePort,
  ManifestSchema,
  ReadBackResult,
} from "../src/box/archive.js";
import { BoxBuildRefused } from "../src/box/box-build-refused.js";
import { BoxCapacity } from "../src/box/box-capacity.js";
import { BoxImageMissing } from "../src/box/box-image-missing.js";
import { BoxNetworkStale } from "../src/box/box-network-stale.js";
import { BoxNetworkUnavailable } from "../src/box/box-network-unavailable.js";
import { readPacketBundle } from "../src/box/bundle.js";
import { boxRoutes } from "../src/box/http.js";
import { boxLinkRoutes } from "../src/box/link-http.js";
import { BoxLinkLedger } from "../src/box/link-ledger.js";
import { nextState } from "../src/box/machine.js";
import { Boxes, PROMPT_TIME_BUDGET } from "../src/box/manager.js";
import type { BoxConfig } from "../src/box/manager.js";
import { modelOf, promptInput } from "../src/box/pi.js";
import { PromptFailed } from "../src/box/prompt-failed.js";
import {
  Metadata,
  Template,
  PromptResult,
  Snapshot,
  State,
  Tombstone,
} from "../src/box/protocol.js";
import type { BoxTemplate } from "../src/box/protocol.js";
import { receiptKey } from "../src/box/receipt.js";
import { BoxRequestHeld } from "../src/box/request-held.js";
import { boxRunnerLayer } from "../src/box/runner.js";
import { serveBoxLink, serveBoxManager } from "../src/box/serve.js";
import { SpendLedger } from "../src/box/spend-ledger.js";
import {
  ADMIT_PATH,
  RECORD_PATH,
  spendMessage,
  spendReading,
} from "../src/box/spend-protocol.js";
import { createStartingServer } from "../src/box/starting-server.js";
import { FullProxy, fullProxyRoutes } from "../src/full-proxy.js";
import { refusal } from "../src/protocol.js";
import { checked, Runner } from "../src/runner.js";
import type { Command } from "../src/runner.js";
import {
  controlKey,
  linkFixture,
  loopbackFetch,
  loseReply,
  send,
  serverOptions,
  signed,
  spendKey,
  startServer,
} from "./box-link-fixture.js";
import { image, piOutput, sha } from "./fixtures.js";
import { observedServer } from "./server-fixture.js";

const piHeader =
  '{"type":"session","version":3,"id":"f4f15679-4146-4f95-8917-09c60abe812b","timestamp":"2026-01-01T00:00:00Z","cwd":"/work"}';

const template: BoxTemplate = {
  limits: { cpus: 2, memory: "4g", pids: 512, tmp: "384m" },
  model: "sol",
  system: "Warm system",
  thinking: "medium",
  tools: "all",
  warm: {
    contract: "Warm contract",
    docs: [{ path: "docs/guide.md", text: "Warm guide" }],
  },
  workspace: { repo: "example/review", sha },
};

it.each([
  ["opus", "claude-bridge/claude-opus-5-5"],
  ["claude-opus-5-5", "claude-bridge/claude-opus-5-5"],
  ["claude-opus-5-6", "claude-bridge/claude-opus-5-6"],
  ["sol", "peon/gpt-6.1-sol"],
  ["gpt-6.1-sol", "peon/gpt-6.1-sol"],
  ["gpt-6.2-sol", "peon/gpt-6.2-sol"],
  ["gpt-6.3-astra", "peon/gpt-6.3-astra"],
])("stored model %s selects %s even after a box restart", (model, expected) => {
  const restored = Schema.decodeUnknownSync(Template)({ ...template, model });
  expect(modelOf(restored)).toBe(expected);
});

const fullProxyUrl = "http://172.30.212.1:28013";

const browserProxyUrl = "http://172.30.213.1:28013";

const modelFixture = (baseUrl: string) => ({
  providers: {
    peon: { baseUrl: `${baseUrl}/v1`, models: [{ id: "sol" }] },
    unrelated: { baseUrl: `${fullProxyUrl}/v1` },
  },
});

const fullModels = JSON.stringify(modelFixture(fullProxyUrl));

const claudeFixture = (baseUrl: string) => ({
  provider: {
    env: { ANTHROPIC_AUTH_TOKEN: "proxy", ANTHROPIC_BASE_URL: baseUrl },
    pathToClaudeCodeExecutable: "/usr/local/bin/claude",
    plan: "max",
  },
});

const harness = Effect.gen(function* harness() {
  const fs = yield* FileSystem.FileSystem;

  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({
      prefix: "mischief-box-test-",
    })
  );

  yield* fs.makeDirectory(`${root}/bin`);
  yield* fs.makeDirectory(`${root}/fake`);
  yield* fs.writeFileString(`${root}/network-inventory`, "{}");
  yield* fs.writeFileString(`${root}/browser-network-inventory`, "{}");

  const script = `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> '${root}/commands'
command="$1"; shift
case "$command" in
run)
  if printf '%s' "$*" | grep -q -- '--entrypoint /usr/bin/env .*GIT_DIR=/proof/repo'; then
    objects=''
    for arg in "$@"; do
      case "$arg" in
        type=bind,source=*,target=/proof,readonly)
          proof="\${arg#type=bind,source=}"
          proof="\${proof%,target=/proof,readonly}";;
        type=bind,source=*,target=/objects,readonly)
          storage="\${arg#type=bind,source=}"
          storage="\${storage%,target=/objects,readonly}";;
        GIT_OBJECT_DIRECTORY=/objects) objects="$storage";;
      esac
    done
    until [ "$1" = /usr/bin/git ] || [ "$1" = /bin/sh ]; do
      if [ "$1" = --user ]; then test "$2" = "$(id -u):1000"; fi
      shift
    done
    if [ -n "$objects" ]; then export GIT_OBJECT_DIRECTORY="$objects"; fi
    export GIT_DIR="$proof/repo" GIT_WORK_TREE="$proof/ignore"
    export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1
    if [ "$1" = /bin/sh ]; then exec "$@"; fi
    shift
    exec git -C "$proof/ignore" "$@"
  fi
  if [ -f '${root}/helper-error' ]; then cat '${root}/helper-error' >&2; exit 1; fi
  previous=''
  box=''
  for arg in "$@"; do
    if [ "$previous" = --user ]; then user="$arg"; fi
    case "$arg" in type=bind,source=*,target=/box) box="\${arg#type=bind,source=}"; box="\${box%,target=/box}";; esac
    previous="$arg"
  done
  test -n "$box"
  if [ "$user" = 0:1000 ] && printf '%s' "$*" | grep -q -- '--entrypoint /usr/bin/find'; then
    test "$*" = "--rm --network none --read-only --cap-drop ALL --cap-add CHOWN --security-opt no-new-privileges --user 0:1000 --env LC_ALL=C --mount type=bind,source=$box,target=/box --entrypoint /usr/bin/find ${image} /box -xdev -depth ( -user 0 -o -user $(id -u) ) -exec /bin/chown -h 65534:1000 {} +"
    if [ -f '${root}/recovery-error' ]; then cat '${root}/recovery-error' >&2; exit 1; fi
    if [ -f '${root}/manager-owned' ]; then
      if find "$box" -type d ! -perm 0770 | grep -q .; then printf 'chown: manager-owned tree is not group traversable\\n' >&2; exit 1; fi
      unlink '${root}/manager-owned'
    fi
    if [ -f '${root}/partial-root-owned' ]; then unlink '${root}/partial-root-owned'; fi
    if find "$box" -type d ! -perm 0770 | grep -q .; then
      printf "/usr/bin/find: '/box/home/.claude/projects': Permission denied\\n" >&2
      exit 1
    fi
    exit 0
  fi
  if [ "$user" = 65534:1000 ] && printf '%s' "$*" | grep -q -- '--entrypoint /usr/bin/timeout'; then
    test "$1 $2 $3" = "--rm --network none"
    test "$4" = "--name"
    test "$box" = "${root}/boxes/$(basename "$(dirname "$box")")/tmp"
    while [ "$1" != --entrypoint ]; do shift; done
    shift
    timeout="$1"
    shift 2
    test "$8" = /box
    "$timeout" "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$box"
    exit 0
  fi
  if [ "$user" = 65534:1000 ]; then
    test ! -f '${root}/partial-root-owned'
    test ! -f '${root}/manager-owned'
    test "$*" = "--rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:1000 --mount type=bind,source=$box,target=/box --entrypoint /bin/chmod ${image} -R u+rwX,g+rwX,o-rwx /box"
    chmod -R u+rwX,g+rwX,o-rwx "$box"
    exit 0
  fi
  test "$user" = 0:1000
  case "$*" in
    *'cp /opt/peon/models.json'*)
      printf '%s\\n' '${fullModels}' > "$box/home/.pi/agent/models.json";;
  esac
  if find "$box" -type d ! -perm 0770 | grep -q .; then
    printf 'partial ownership transfer\\n' > '${root}/partial-root-owned'
    printf 'group cannot traverse box directories\\n' >&2
    exit 1
  fi
  exit 0;;
create)
  test "$1" = --name
  name="$2"
  test -d '${root}/boxes/'"\${name#mischief-peon-box-}/tmp"
  printf stopped > '${root}/fake/'"$name"
  printf '%s\n' "$@" > '${root}/fake/'"$name"'.args'
  ;;
start) printf running > '${root}/fake/'"$1";;
stop) if [ ! -f '${root}/stop-stuck' ]; then printf stopped > '${root}/fake/'"$1"; fi;;
rm) for name in "$@"; do case "$name" in mischief-peon-box-*) unlink '${root}/fake/'"$name";; esac; done;;
inspect)
  if [ "$2" = '{{range $name, $config := .NetworkSettings.Networks}}{{$name}} {{end}}' ]; then
    awk 'previous == "--network" { printf "%s ", $0 } { previous = $0 }' '${root}/fake/'"$3"'.args'
    exit 0
  fi
  if [ "$2" != '{{json .State}}' ]; then
    grep '^type=bind,source=.*target=/opt/burrow,readonly,bind-recursive=disabled$' '${root}/fake/'"$3"'.args' |
      cut -d, -f2 | cut -d= -f2-
    exit 0
  fi
  shift; shift
  if grep -qx running '${root}/fake/'"$1"; then printf '{"Running":true,"Pid":123}'; else printf '{"Running":false,"Pid":0}'; fi;;
ps)
  if [ "$1" = --filter ] && [ "$2" = label=sh.mischief.box.image-key=browser ]; then
    for status in '${root}/fake/'mischief-peon-box-*; do
      case "$status" in *.args) continue;; esac
      [ -f "$status" ] || continue
      if grep -qx running "$status" && grep -qx 'sh.mischief.box.image-key=browser' "$status.args"; then
        printf '%s\\n' "\${status##*/}"
      fi
    done
    exit 0
  fi
  for file in '${root}/fake/'*; do
    name="\${file##*/}"
    if [ "$2" = --filter ] && [ "$3" = "name=^/$name$" ]; then printf '%s\\n' "$name"; fi
  done;;
network)
  test "$1" = inspect
  test "$2" = --format
  case "$4" in
    mischief-peon-boxes) inventory='${root}/network-inventory';;
    mischief-peon-browser)
      if [ -f '${root}/browser-network-missing' ]; then exit 1; fi
      inventory='${root}/browser-network-inventory';;
    *) exit 1;;
  esac
  case "$3" in
    '{{json .Containers}}') cat "$inventory";;
    '{{.Name}}') printf '%s\\n' "$4";;
    *) exit 1;;
  esac;;
top) printf 'PID\\n123\\n';;
exec)
  while [ "\${1#mischief-peon-box-}" = "$1" ]; do shift; done
  id="\${1#mischief-peon-box-}"; shift
  if [ "$1" = git ]; then
    grep -qx running '${root}/fake/mischief-peon-box-'"$id"
    shift
    base='${root}/boxes/'"$id"
    env -i PATH=/usr/bin:/bin HOME="$base/home" GIT_CONFIG_NOSYSTEM=1 /bin/sh -eu -c '
      config="$1"; work="$2"; shift 2
      previous=""
      while IFS= read -r arg; do
        if [ "$previous" = --env ]; then
          case "$arg" in
            GIT_AUTHOR_NAME=*|GIT_AUTHOR_EMAIL=*|GIT_COMMITTER_NAME=*|GIT_COMMITTER_EMAIL=*) export "$arg";;
          esac
        fi
        previous="$arg"
      done < "$config"
      exec git -C "$work" "$@"
    ' git '${root}/fake/mischief-peon-box-'"$id"'.args' "$base/work" "$@"
  elif [ "$1" = /bin/sh ]; then
    boxenv='${root}/fake/mischief-peon-box-'"$id"'.args'
    base='${root}/boxes/'"$id"'/home'
    for key in PI_CODING_AGENT_DIR CLAUDE_CONFIG_DIR CODEX_HOME; do
      value="$(grep "^$key=/home/peon/" "$boxenv" | cut -d/ -f4-)"
      export "$key=$base/$value"
    done
    PEON_TEST_ID="$id" "$@"
  else
    umask 0007
    mkdir -p '${root}/boxes/'"$id"'/home/.box/requests'
    for arg in "$@"; do case "$arg" in /home/peon/.box/requests/*) file="\${arg##*/}";; esac; done
    cat > '${root}/boxes/'"$id"'/home/.box/requests/'"$file"
  fi;;
*) exit 91;;
esac
`;

  yield* fs.writeFileString(`${root}/bin/docker`, script, { mode: 0o700 });
  yield* fs.writeFileString(
    `${root}/bin/env`,
    `#!/bin/sh
set -eu
if [ "$1" = LC_ALL=C ] && [ "$2" = find ]; then
  shift; shift
  box="$1"
  test "$*" = "$box -xdev -user $(id -u) ! -type l -exec chmod u+rwX,g+rwX,o-rwx {} +"
  printf 'host-find %s\\n' "$*" >> '${root}/commands'
  if [ -f '${root}/manager-error' ]; then cat '${root}/manager-error' >&2; exit 1; fi
  if [ -f '${root}/manager-owned' ]; then exec /usr/bin/find "$@"; fi
  printf "find: '$box/home/.claude/projects': Permission denied\\n" >&2
  exit 1
fi
exec /usr/bin/env "$@"
`,
    { mode: 0o700 }
  );
  yield* fs.writeFileString(
    `${root}/bin/du`,
    `#!/bin/sh
set -eu
if find "$2" -type d ! -perm 0770 | grep -q .; then
  printf 'size cannot traverse private directories before owner regrant\\n' >&2
  exit 1
fi
exec /usr/bin/du "$@"
`,
    { mode: 0o700 }
  );
  yield* fs.writeFileString(
    `${root}/bin/sync`,
    `#!/bin/sh
set -eu
test "$1" = -f
test -d "$2"
printf 'sync %s\\n' "$*" >> '${root}/commands'
`,
    { mode: 0o700 }
  );
  yield* fs.writeFileString(
    `${root}/bin/pi`,
    `#!/bin/sh
set -eu
id="$PEON_TEST_ID"
sent="$(cat)"
input="\${sent#Message:
}"
if [ "$input" = 'fail without new history' ]; then
  exit 7
fi
session='${root}/boxes/'"$id"'/home/session.jsonl'
if [ ! -f "$session" ]; then printf '%s\\n' '${piHeader}' > "$session"; fi
printf '%s\\n' "$sent" >> "$session"
mkdir -p '${root}/boxes/'"$id"'/home/tool/nested'
for directory in .claude/projects .claude/sessions .claude/plugins .pi/agent/claude-bridge; do
  mkdir -p '${root}/boxes/'"$id"'/home/'"$directory"
  chmod 700 '${root}/boxes/'"$id"'/home/'"$directory"
done
mkdir -p "$PI_CODING_AGENT_DIR/sessions" "$CODEX_HOME/sessions" "$CODEX_HOME/archived_sessions"
printf '%s\\n' '${piHeader}' > "$PI_CODING_AGENT_DIR/sessions/fixture.jsonl"
printf '%s\\n' '{"sessionId":"8bef6a17-e343-4849-9858-aa31eafe62af"}' > "$CLAUDE_CONFIG_DIR/projects/fixture.jsonl"
printf '%s\\n' '{}' > "$PI_CODING_AGENT_DIR/claude-bridge/state.json"
printf '%s\\n' '{"type":"session_meta","payload":{"id":"b4419e3f-b704-4d1a-a45b-161a1695ae9c"}}' > "$CODEX_HOME/sessions/fixture.jsonl"
cp "$CODEX_HOME/sessions/fixture.jsonl" "$CODEX_HOME/archived_sessions/fixture.jsonl"
printf '%s\\n' '{}' > "$CODEX_HOME/history.jsonl"
printf 'changed by tool\\n' > '${root}/boxes/'"$id"'/work/result.txt'
if [ "$input" = 'fail after writing history' ]; then
  exit 7
fi
if [ "$input" = 'provider unavailable' ]; then
  printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"HTTP 503 unavailable","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}}'
  exit 1
fi
if [ "$input" = 'large event stream' ]; then
  printf '%s\\n' '{"type":"tool_execution_start","toolName":"inspect"}'
  printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"toolUse","usage":{"input":3,"output":2,"cacheRead":0,"cacheWrite":0}}}'
  printf '%s' '{"type":"tool_execution_end","result":"'
  head -c $((33 * 1024 * 1024)) /dev/zero | tr '\\000' x
  printf '%s\\n' '"}'
elif [ "$input" = 'large reply' ]; then
  printf '%s' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"'
  head -c $((17 * 1024 * 1024)) /dev/zero | tr '\\000' x
  printf '%s\\n' '"}],"stopReason":"stop","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0}}}'
  exit 0
fi
printf '%s\\n' '${piOutput}'
`,
    { mode: 0o700 }
  );
  const source = `${root}/source`;
  yield* checked({ args: ["init", source], executable: "git" });
  yield* fs.writeFileString(`${source}/proof.txt`, "pinned contents\n");
  yield* fs.writeFileString(`${source}/.gitignore`, "build/\n");
  yield* checked({
    args: ["-C", source, "add", ".gitignore", "proof.txt"],
    executable: "git",
  });
  yield* checked({
    args: [
      "-C",
      source,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "fixture",
    ],
    executable: "git",
  });

  const pinned = (yield* checked({
    args: ["-C", source, "rev-parse", "HEAD"],
    executable: "git",
  })).trim();

  const runner = yield* Runner.pipe(
    Effect.provide(boxRunnerLayer(`${root}/bin:/usr/bin:/bin`))
  );

  return {
    config: {
      gid: 1000,
      image,
      metadata: `${root}/metadata`,
      mount: root,
      mirrors: { "example/review": source },
      root: `${root}/boxes`,
      snapshots: `${root}/snapshots`,
    },
    root,
    runner,
    template: {
      ...template,
      workspace: { ...template.workspace, sha: pinned },
    },
  };
});

it.effect.each(["partial total", "no total"])(
  "inspects a stopped box when du exits 1 with %s",
  (measurement) =>
    Effect.gen(function* inspectStoppedBox() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const peonId = "size-test";
      const measuredRoot = `${fixture.root}/measurement`;
      yield* fs.makeDirectory(`${measuredRoot}/private`, { recursive: true });
      yield* fs.writeFileString(`${measuredRoot}/private/profile`, "profile", {
        mode: 0o600,
      });

      const output =
        measurement === "partial total"
          ? yield* Effect.acquireUseRelease(
              fs.chmod(`${measuredRoot}/private`, 0o000),
              () =>
                fixture.runner.run({
                  args: ["-sb", measuredRoot],
                  executable: "/usr/bin/du",
                }),
              () =>
                fs.chmod(`${measuredRoot}/private`, 0o700).pipe(Effect.orDie)
            )
          : { exit: 1, stderr: "", stdout: "" };

      expect(output.exit).toBe(1);

      if (measurement === "partial total") {
        expect(output.stderr).toContain("Permission denied");
        expect(output.stdout).toMatch(/^\d+\t/u);
      }

      const runner = Runner.of({
        run: (command) =>
          command.executable === "du" &&
          command.args[1] === `${fixture.config.root}/${peonId}/home`
            ? Effect.succeed(output)
            : fixture.runner.run(command),
      });

      yield* Effect.gen(function* inspect() {
        const boxes = yield* Boxes;
        yield* boxes.create({
          peonId,
          requestId: "create",
          template: fixture.template,
        });
        yield* boxes.act({ action: "suspend", peonId, requestId: "suspend" });
        const report = yield* boxes.inspect(peonId);

        expect(report).toMatchObject({ processes: 0, state: "suspended" });

        if (measurement === "partial total") {
          expect(report.bytes).toMatchObject({
            home: Number(output.stdout.split("\t")[0]),
            snapshot: 0,
          });
        } else {
          expect(report.bytes).toBeNull();
        }
      }).pipe(
        Effect.provide(Boxes.layer(fixture.config)),
        Effect.provideService(Runner, runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              NodeServices.layer,
              Digest.layerWebCrypto,
              ArchivePort.disabled
            )
          )
        )
      )
    )
);

it.effect(
  "browser containers preserve full hardening and mount only a root-attested release",
  () =>
    Effect.gen(function* browserBox() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const browserRoot = `${fixture.root}/browser-builds`;
      const browserImage = `example/browser@sha256:${"b".repeat(64)}`;
      const digest = "c".repeat(64);
      const build = `${browserRoot}/${digest}`;
      const receipt = `${build}.sha256`;

      const statOverrides = new Map<
        string,
        { readonly uid: number; readonly mode: number }
      >();

      const custodyFs = FileSystem.FileSystem.of({
        ...fs,
        lstat: (file) =>
          fs.lstat(file).pipe(
            Effect.map((stat) => {
              const { uid, mode } = statOverrides.get(file) ?? {
                uid: 0,
                mode: 0o755,
              };

              return { ...stat, mode, uid: Option.some(uid) };
            })
          ),
      });

      const nonRootRunner = Runner.of({
        run: (command) =>
          command.executable === "id"
            ? Effect.succeed({ exit: 0, stdout: "1000\n" })
            : fixture.runner.run(command),
      });

      yield* fs.makeDirectory(build, { recursive: true });

      yield* Effect.gen(function* verifyMounts() {
        const boxes = yield* Boxes;

        const create = (peonId: string, selected: BoxTemplate) =>
          boxes.create({ peonId, requestId: peonId, template: selected });

        const browser: BoxTemplate = {
          ...fixture.template,
          browser: { burrowSha256: digest, hosts: ["test.example"] },
          imageKey: "browser",
          limits: { cpus: 4, memory: "4g", pids: 1024, tmp: "2g" },
        };

        const args = (id: string) =>
          fs
            .readFileString(`${fixture.root}/fake/mischief-peon-box-${id}.args`)
            .pipe(Effect.map((raw) => raw.trimEnd().split("\n")));

        yield* create("full", fixture.template);
        const full = yield* args("full");
        expect(full).toContain(image);
        expect(full[full.indexOf("--network") + 1]).toBe("mischief-peon-boxes");
        expect(full.filter((_, index) => full[index - 1] === "--dns")).toEqual([
          "1.1.1.1",
          "9.9.9.9",
        ]);
        expect(full).toContain(`ANTHROPIC_BASE_URL=${fullProxyUrl}`);
        expect(full).toContain(`OPENAI_BASE_URL=${fullProxyUrl}/v1`);
        const fullAgent = `${fixture.root}/boxes/full/home/.pi/agent`;
        expect(yield* fs.readFileString(`${fullAgent}/models.json`)).toBe(
          `${fullModels}\n`
        );
        expect(
          yield* fs.readFileString(`${fullAgent}/claude-bridge.json`)
        ).toBe(JSON.stringify(claudeFixture(fullProxyUrl)));
        expect(full).not.toContain("--shm-size");
        expect(full).not.toContain("PEON_BROWSER_HOSTS=test.example");

        const attempt = create("browser", browser);

        const requireRefusal = Effect.gen(function* requireRefusal() {
          const error = yield* Effect.flip(attempt);

          expect(error).toBeInstanceOf(BoxBuildRefused);
          expect(error).toMatchObject({ state: "spawned", status: 409 });
          expect(
            yield* fs.exists(
              `${fixture.root}/fake/mischief-peon-box-browser.args`
            )
          ).toBe(false);
        });

        yield* requireRefusal;
        yield* fs.writeFileString(receipt, "d".repeat(64));
        yield* requireRefusal;
        yield* fs.writeFileString(receipt, `${digest}\n`);
        yield* requireRefusal;

        const program = `${build}/helium`;
        yield* fs.writeFileString(program, "fixture");

        for (const file of [receipt, build, program]) {
          for (const stat of [
            { uid: 1000, mode: 0o755 },
            { uid: 0, mode: 0o775 },
            { uid: 0, mode: 0o757 },
          ]) {
            statOverrides.set(file, stat);
            yield* requireRefusal;
          }

          statOverrides.delete(file);
        }

        const escaped = `${build}/escape`;
        yield* fs.symlink("../outside", escaped);
        yield* fs.writeFileString(`${browserRoot}/outside`, "outside");
        yield* requireRefusal;
        yield* fs.remove(escaped);
        yield* fs.symlink("helium", `${build}/in-tree-link`);

        expect((yield* create("browser", browser)).image).toBe(browserImage);
        const actual = yield* args("browser");
        expect(actual).toContain(browserImage);
        expect(actual[actual.indexOf("--network") + 1]).toBe(
          "mischief-peon-browser"
        );
        expect(
          actual.filter((_, index) => actual[index - 1] === "--dns")
        ).toEqual(["172.30.213.1"]);
        expect(actual).toContain(`ANTHROPIC_BASE_URL=${browserProxyUrl}`);
        expect(actual).toContain(`OPENAI_BASE_URL=${browserProxyUrl}/v1`);
        expect(actual).toContain("/tmp:rw,nosuid,nodev,size=2g");
        expect(actual).toContain("--read-only");
        expect(actual).toContain("ALL");
        expect(actual).toContain("65534:1000");
        expect(actual).toContain("PEON_BROWSER_HOSTS=test.example");
        expect(actual).toContain("BURROW_CELL_IN_BOX=1");
        expect(actual).toContain(
          "BURROW_CELL_EGRESS_FLAGS=--proxy-server=http://127.0.0.1:9"
        );

        const egress = [
          "--proxy-server=http://127.0.0.1:9",
          "--proxy-bypass-list=test.example;<-loopback>",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE test.example",
        ].join("\n");

        expect(actual.join("\n")).toContain(
          `BURROW_CELL_EGRESS_FLAGS=${egress}\n--label`
        );
        expect(actual.join("\n")).toContain(
          `PEON_BROWSER_EGRESS_FLAGS=${egress}\n--mount`
        );
        expect(
          actual.filter((_, index) => actual[index - 1] === "--security-opt")
        ).toEqual(["no-new-privileges"]);
        expect(actual).not.toContain("--privileged");
        expect(actual).not.toContain("--cap-add");
        expect(actual).not.toContain("--shm-size");
        expect(
          actual.filter((_, index) => actual[index - 1] === "--mount")
        ).toEqual([
          `type=bind,source=${fixture.root}/boxes/browser/work,target=/work`,
          `type=bind,source=${fixture.root}/boxes/browser/home,target=/home/peon`,
          `type=bind,source=${fixture.root}/boxes/browser/tmp,target=/var/tmp`,
          `type=bind,source=${build},target=/opt/burrow,readonly,bind-recursive=disabled`,
        ]);

        yield* boxes.act({
          action: "suspend",
          peonId: "browser",
          requestId: "suspend",
        });
        statOverrides.set(program, { uid: 1000, mode: 0o755 });

        const resume = boxes.act({
          action: "resume",
          peonId: "browser",
          requestId: "resume",
        });

        const refusedWake = yield* Effect.flip(resume);

        expect(refusedWake).toBeInstanceOf(BoxBuildRefused);
        expect(refusedWake).toMatchObject({ state: "suspended", status: 409 });
        expect(
          yield* fs.readFileString(
            `${fixture.root}/fake/mischief-peon-box-browser`
          )
        ).toBe("stopped");

        statOverrides.delete(program);

        const savedArgs = `${fixture.root}/fake/mischief-peon-box-browser.args`;
        const originalArgs = yield* fs.readFileString(savedArgs);

        yield* fs.writeFileString(
          savedArgs,
          originalArgs.replace(build, `${browserRoot}/unverified`)
        );
        expect((yield* Effect.flip(resume)).message).toContain(
          "points at another Burrow directory"
        );
        yield* fs.writeFileString(
          `${fixture.root}/network-inventory`,
          JSON.stringify({
            stale: {
              IPv4Address: "172.30.212.19/24",
              Name: "mischief-peon-box-browser",
            },
          })
        );
        expect(
          (yield* Effect.flip(boxes.ownerAt("172.30.212.19"))).status
        ).toBe(403);

        const commandLog = `${fixture.root}/commands`;

        for (const attachment of [
          "mischief-peon-boxes",
          "mischief-peon-browser\n--network\nmischief-peon-boxes",
        ]) {
          yield* fs.writeFileString(
            savedArgs,
            originalArgs.replace("mischief-peon-browser", attachment)
          );
          const beforeResume = yield* fs.readFileString(commandLog);
          const stale = yield* Effect.flip(resume);

          const attempted = (yield* fs.readFileString(commandLog)).slice(
            beforeResume.length
          );

          expect(attempted.split("\n")).not.toContain(
            "start mischief-peon-box-browser"
          );
          expect(stale).toBeInstanceOf(BoxNetworkStale);
          expect(stale).toMatchObject({ status: 409 });
          expect(
            yield* fs.readFileString(
              `${fixture.root}/fake/mischief-peon-box-browser`
            )
          ).toBe("stopped");
        }

        yield* fs.writeFileString(savedArgs, originalArgs);
        expect((yield* resume).state).toBe("idle");
      }).pipe(
        Effect.provide(
          Boxes.layer({
            ...fixture.config,
            browserBuildRoot: browserRoot,
            browserImage,
          })
        ),
        Effect.provideService(FileSystem.FileSystem, custodyFs),
        Effect.provideService(Runner, nonRootRunner)
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          boxRunnerLayer().pipe(Layer.provideMerge(NodeServices.layer)),
          Digest.layerWebCrypto,
          ArchivePort.disabled
        )
      )
    )
);

it.effect(
  "six live browser boxes fill the host quota and suspension frees a slot for spawn or resume",
  () =>
    Effect.gen(function* browserCapacity() {
      const fixture = yield* harness;
      const browserImage = `example/browser@sha256:${"b".repeat(64)}`;

      yield* Effect.gen(function* admit() {
        const boxes = yield* Boxes;

        const browser: BoxTemplate = {
          ...fixture.template,
          browser: { hosts: ["qa.example.test"] },
          imageKey: "browser",
        };

        const spawn = (peonId: string, selected: BoxTemplate = browser) =>
          boxes.create({ peonId, requestId: "spawn", template: selected });

        const ids = [
          "browser-a",
          "browser-b",
          "browser-c",
          "browser-d",
          "browser-e",
        ];

        const started = yield* Effect.forEach(ids, (id) => spawn(id), {
          concurrency: "unbounded",
        });

        expect(started.map((box) => box.image)).toEqual(
          Array.from({ length: 5 }, () => browserImage)
        );

        const lastSlot = yield* Effect.forEach(
          ["browser-f", "browser-race"],
          (id) =>
            spawn(id).pipe(
              Effect.match({
                onFailure: (failure) => failure,
                onSuccess: (box) => box,
              })
            ),
          { concurrency: "unbounded" }
        );

        expect(lastSlot.filter(Schema.is(BoxCapacity))).toHaveLength(1);
        expect(lastSlot).toContainEqual(
          expect.objectContaining({ image: browserImage, state: "idle" })
        );
        expect((yield* spawn("full", fixture.template)).image).toBe(image);
        const refusedCreate = yield* Effect.flip(spawn("browser-g"));

        expect(refusedCreate).toBeInstanceOf(BoxCapacity);
        expect(refusedCreate).toMatchObject({ status: 429, state: "spawned" });

        yield* boxes.act({
          action: "suspend",
          peonId: "browser-a",
          requestId: "suspend",
        });
        expect((yield* spawn("browser-g")).state).toBe("idle");

        const wake = boxes.act({
          action: "resume",
          peonId: "browser-a",
          requestId: "resume",
        });

        const refusedWake = yield* Effect.flip(wake);

        expect(refusedWake).toBeInstanceOf(BoxCapacity);
        expect(refusedWake).toMatchObject({ status: 429, state: "suspended" });
        yield* boxes.act({
          action: "suspend",
          peonId: "browser-g",
          requestId: "suspend",
        });
        expect((yield* wake).state).toBe("idle");
      }).pipe(
        Effect.provide(Boxes.layer({ ...fixture.config, browserImage })),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          boxRunnerLayer().pipe(Layer.provideMerge(NodeServices.layer)),
          Digest.layerWebCrypto,
          ArchivePort.disabled
        )
      )
    )
);

it.effect(
  "a missing browser image can be retried after reconfiguration without changing existing box images",
  () =>
    Effect.gen(function* browserImageRotation() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const digestA = `example/browser@sha256:${"a".repeat(64)}`;
      const digestB = `example/browser@sha256:${"b".repeat(64)}`;

      const browser: BoxTemplate = {
        ...fixture.template,
        browser: { hosts: ["qa.example.test"] },
        imageKey: "browser",
      };

      const original = {
        peonId: "original",
        requestId: "create",
        template: browser,
      };

      const agent = (id: string) =>
        `${fixture.root}/boxes/${id}/home/.pi/agent`;

      const decodeJson = Schema.decodeEffect(
        Schema.fromJsonString(Schema.Json)
      );

      const assertBrowserProviders = Effect.fnUntraced(
        function* assertBrowserProviders(id: string) {
          expect(
            yield* fs
              .readFileString(`${agent(id)}/models.json`)
              .pipe(Effect.flatMap(decodeJson))
          ).toEqual(modelFixture(browserProxyUrl));
          expect(
            yield* fs
              .readFileString(`${agent(id)}/claude-bridge.json`)
              .pipe(Effect.flatMap(decodeJson))
          ).toEqual(claudeFixture(browserProxyUrl));
        }
      );

      const withoutImage = yield* Boxes.use(({ create }) =>
        Effect.flip(create(original))
      ).pipe(
        Effect.provide(Boxes.layer(fixture.config)),
        Effect.provideService(Runner, fixture.runner)
      );

      expect(withoutImage).toBeInstanceOf(BoxImageMissing);
      expect(withoutImage).toMatchObject({ status: 503, state: "spawned" });

      yield* Effect.gen(function* createOnA() {
        const boxes = yield* Boxes;
        const marker = `${fixture.root}/browser-network-missing`;

        yield* fs.writeFileString(marker, "missing");

        const absent = yield* Effect.flip(boxes.create(original));
        expect(absent).toBeInstanceOf(BoxNetworkUnavailable);
        expect(absent).toMatchObject({
          network: "mischief-peon-browser",
          status: 503,
        });
        expect(absent.message).toMatch(
          /mischief-peon-browser.*host owner must create/u
        );

        const commands = yield* fs.readFileString(`${fixture.root}/commands`);

        expect(commands).not.toMatch(/^(?:create|run|start) /mu);
        yield* fs.remove(marker);

        expect((yield* boxes.create(original)).image).toBe(digestA);
        yield* assertBrowserProviders(original.peonId);

        yield* fs.writeFileString(
          `${agent(original.peonId)}/models.json`,
          fullModels
        );
        yield* fs.writeFileString(
          `${agent(original.peonId)}/claude-bridge.json`,
          JSON.stringify(claudeFixture(fullProxyUrl))
        );

        const parked = yield* boxes.act({
          action: "hibernate",
          peonId: original.peonId,
          requestId: "hibernate",
        });

        expect(parked.state).toBe("hibernated");
      }).pipe(
        Effect.provide(
          Boxes.layer({ ...fixture.config, browserImage: digestA })
        ),
        Effect.provideService(Runner, fixture.runner)
      );

      yield* Effect.gen(function* recreateOnA() {
        const boxes = yield* Boxes;

        const clone = yield* boxes.act({
          action: "clone",
          peonId: original.peonId,
          newPeonId: "copy",
          requestId: "clone",
        });

        expect(clone.state).toBe("suspended");

        const resumed = yield* boxes.act({
          action: "resume",
          peonId: original.peonId,
          requestId: "resume",
        });

        expect(resumed.state).toBe("idle");
        expect(
          (yield* boxes.create({ ...original, peonId: "fresh" })).image
        ).toBe(digestB);

        for (const id of ["original", "copy"]) {
          const args = yield* fs.readFileString(
            `${fixture.root}/fake/mischief-peon-box-${id}.args`
          );

          const lines = args.trimEnd().split("\n");
          expect(lines[lines.indexOf("--network") + 1]).toBe(
            "mischief-peon-browser"
          );
          expect(lines.slice(-2)).toEqual([digestA, "infinity"]);
          yield* assertBrowserProviders(id);
        }

        yield* boxes.create({
          ...original,
          peonId: "plain",
          template: fixture.template,
        });
        yield* boxes.act({
          action: "hibernate",
          peonId: "plain",
          requestId: "hibernate",
        });
        yield* boxes.act({
          action: "clone",
          peonId: "plain",
          newPeonId: "plain-copy",
          requestId: "clone",
        });
        yield* boxes.act({
          action: "resume",
          peonId: "plain",
          requestId: "resume",
        });

        for (const id of ["plain", "plain-copy"]) {
          expect(yield* fs.readFileString(`${agent(id)}/models.json`)).toBe(
            `${fullModels}\n`
          );
          expect(
            yield* fs.readFileString(`${agent(id)}/claude-bridge.json`)
          ).toBe(JSON.stringify(claudeFixture(fullProxyUrl)));
        }
      }).pipe(
        Effect.provide(
          Boxes.layer({ ...fixture.config, browserImage: digestB })
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          boxRunnerLayer().pipe(Layer.provideMerge(NodeServices.layer)),
          Digest.layerWebCrypto,
          ArchivePort.disabled
        )
      )
    )
);

const custodyFixture = Effect.gen(function* custodyFixture() {
  const fixture = yield* harness;
  const fs = yield* FileSystem.FileSystem;

  const roots = {
    replica: `${fixture.root}/replica-custody`,
    primary: `${fixture.root}/primary-custody`,
  };

  yield* fs.makeDirectory(roots.primary);
  yield* fs.makeDirectory(roots.replica);
  const alias = `${fixture.root}/primary-alias`;
  yield* fs.symlink(roots.primary, alias);

  return {
    ...fixture,
    disk: archiveDiskLayer(
      { ...roots, checkerHost: "test-host", primary: alias },
      () => Effect.void
    ).pipe(Layer.provide(Layer.succeed(Runner, fixture.runner))),
    roots,
    replicate: (id: string) =>
      Effect.gen(function* replicate() {
        yield* fs.makeDirectory(`${roots.replica}/${id.split("/")[0]}`, {
          recursive: true,
        });
        yield* checked({
          executable: "cp",
          args: [
            "-a",
            "--",
            `${roots.primary}/${id}`,
            `${roots.replica}/${id}`,
          ],
        });
      }),
  };
});

const Export = Schema.Struct({
  exportReceipt: Schema.Struct({
    id: Schema.String,
    location: Schema.String,
    mirror: Schema.String,
    replicaState: Schema.Literals(["pending", "verified"]),
    sha256: Schema.String,
  }),
});

it.effect("commits as the bot in a spawned box", () =>
  Effect.gen(function* boxGitIdentity() {
    const fixture = yield* harness;

    yield* Effect.gen(function* commitInBox() {
      const boxes = yield* Boxes;
      yield* boxes.create({
        peonId: "identity",
        requestId: "create",
        template: fixture.template,
      });

      const git = (args: readonly string[]) =>
        fixture.runner.run({
          args: ["exec", "mischief-peon-box-identity", "git", ...args],
          executable: "docker",
        });

      const commit = yield* git([
        "commit",
        "--allow-empty",
        "-m",
        "Identity proof",
      ]);

      expect(commit.exit, commit.stderr).toBe(0);

      const log = yield* git(["log", "-1", "--format=%an <%ae>%n%cn <%ce>"]);
      expect(log.stdout.trim()).toEqual(
        "shitratgit[bot] <286405550+shitratgit[bot]@users.noreply.github.com>\n" +
          "shitratgit[bot] <286405550+shitratgit[bot]@users.noreply.github.com>"
      );
    }).pipe(
      Effect.provide(
        Boxes.layer(fixture.config).pipe(Layer.provide(ArchivePort.memory))
      ),
      Effect.provideService(Runner, fixture.runner)
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      boxRunnerLayer().pipe(
        Layer.provideMerge(
          Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
        )
      )
    )
  )
);

it.effect(
  "a prompt failure archives new history only when it parks the box",
  () =>
    Effect.gen(function* failedPark() {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* custodyFixture;

      yield* Effect.gen(function* verifyPark() {
        const boxes = yield* Boxes;
        const peonId = "failed-park";
        const primary = `${fixture.roots.primary}/${peonId}`;

        yield* boxes.create({
          peonId,
          requestId: "create",
          template: fixture.template,
        });

        const refused = yield* Effect.flip(
          boxes.act({ action: "prompt", peonId, requestId: "empty", text: " " })
        );

        expect(refused).toBeInstanceOf(PromptFailed);
        expect(refused).toMatchObject({ state: "idle", status: 400 });
        expect(yield* boxes.inspect(peonId)).toMatchObject({
          state: "idle",
          processes: 1,
        });
        expect(yield* fs.exists(primary)).toBe(false);

        const prompt = boxes.act({
          action: "prompt",
          peonId,
          requestId: "failed-turn",
          text: "fail after writing history",
        });

        const failed = yield* Effect.flip(prompt);
        expect(failed).toBeInstanceOf(PromptFailed);
        expect(failed).toMatchObject({ state: "suspended", status: 502 });
        expect(yield* boxes.inspect(peonId)).toMatchObject({
          state: "suspended",
          processes: 0,
        });

        const receipts = yield* fs.readDirectory(primary);
        expect(receipts).toHaveLength(1);
        expect(
          yield* fs.readFileString(`${primary}/${receipts[0]}/session.jsonl`)
        ).toContain("fail after writing history");

        expect(yield* Effect.flip(prompt)).toMatchObject({
          state: "suspended",
          status: 502,
        });
        expect(
          yield* Effect.flip(
            boxes.act({
              action: "prompt",
              peonId,
              requestId: "unchanged-history",
              text: "fail without new history",
            })
          )
        ).toMatchObject({ state: "suspended", status: 502 });
        expect(yield* fs.readDirectory(primary)).toEqual(receipts);

        yield* boxes.act({ action: "resume", peonId, requestId: "wake" });
        expect(yield* Effect.flip(prompt)).toMatchObject({
          state: "idle",
          status: 502,
        });
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect(
  "park archives changed history and chains the latest hibernation receipt",
  () =>
    Effect.gen(function* parkHistory() {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* custodyFixture;
      yield* Effect.gen(function* history() {
        const boxes = yield* Boxes;
        const peonId = "park-history";
        const home = `${fixture.root}/boxes/${peonId}/home`;
        const primary = `${fixture.roots.primary}/${peonId}`;

        const park = (action: "suspend" | "hibernate", requestId: string) =>
          boxes.act({ action, peonId, requestId });

        yield* boxes.create({
          peonId,
          requestId: "create",
          template: fixture.template,
        });
        yield* fs.writeFileString(`${home}/incidental.jsonl`, "first\n");
        const first = yield* park("suspend", "first");
        expect(first).toMatchObject({
          state: "suspended",
          parkExport: "exported",
        });
        const initial = yield* fs.readDirectory(primary);
        expect(initial).toHaveLength(1);
        expect(yield* park("suspend", "unchanged")).toEqual({
          state: "suspended",
          parkExport: "unchanged",
        });
        expect(yield* fs.readDirectory(primary)).toEqual(initial);

        yield* fs.writeFileString(
          `${home}/incidental.jsonl`,
          "first\nsecond\n"
        );
        const grown = yield* park("suspend", "grown");
        expect(grown).toMatchObject({
          parkExport: "exported",
          exportReceipt: { previousReceiptId: first.exportReceipt?.id },
        });
        expect(
          yield* fs.readFileString(
            `${fixture.roots.primary}/${grown.exportReceipt?.id}/incidental.jsonl`
          )
        ).toBe("first\nsecond\n");

        yield* fs.remove(
          `${fixture.roots.primary}/${grown.exportReceipt?.id}/RECEIPT.json`
        );
        const repaired = yield* park("suspend", "repair");
        expect(repaired).toMatchObject({
          parkExport: "exported",
          exportReceipt: { previousReceiptId: grown.exportReceipt?.id },
        });
        expect(repaired.exportReceipt?.id).not.toBe(grown.exportReceipt?.id);
        expect(yield* park("hibernate", "unchanged-hibernate")).toMatchObject({
          state: "hibernated",
          parkExport: "unchanged",
        });
        expect(yield* fs.readDirectory(primary)).toHaveLength(3);
        yield* boxes.act({ action: "resume", peonId, requestId: "wake" });

        yield* fs.writeFileString(`${home}/incidental.jsonl`, "first\n");
        const hibernated = yield* park("hibernate", "hibernate");
        const predecessor = repaired.exportReceipt?.id ?? "";
        expect(hibernated).toMatchObject({
          state: "hibernated",
          parkExport: "exported",
          exportReceipt: { previousReceiptId: predecessor },
        });
        const latest = hibernated.exportReceipt?.id ?? "";

        const manifest = yield* Schema.decodeEffect(
          Schema.fromJsonString(ManifestSchema)
        )(
          yield* fs.readFileString(
            `${fixture.roots.primary}/${latest}/manifest.json`
          )
        );

        expect(manifest.observed_at).toBe("1970-01-01T00:00:00.000Z");
        expect(manifest.created_at).not.toBe(manifest.observed_at);
        expect(yield* fs.exists(home)).toBe(false);
        expect(yield* park("hibernate", "hibernate")).toEqual(hibernated);
        expect(yield* park("hibernate", "hibernate-again")).toEqual({
          state: "hibernated",
          snapshot: hibernated.snapshot,
          parkExport: "unchanged",
        });
        expect(yield* fs.readDirectory(primary)).toHaveLength(4);

        yield* fixture.replicate(latest);

        const destroy = () =>
          boxes.act({
            action: "destroy",
            peonId,
            requestId: "delete",
            discardWorkspace: true,
          });

        const link = `"previous_receipt_id":"${predecessor}"`;

        for (const [root, mismatchTag] of [
          [fixture.roots.primary, "ReceiptMismatch"],
          [fixture.roots.replica, "ReplicaMismatch"],
        ] as const) {
          for (const name of ["manifest.json", "RECEIPT.json"]) {
            const file = `${root}/${latest}/${name}`;
            const original = yield* fs.readFileString(file);
            expect(original).toContain(link);
            yield* fs.writeFileString(
              file,
              original.replace(
                link,
                `"previous_receipt_id":"${first.exportReceipt?.id}"`
              )
            );
            expect((yield* Effect.flip(destroy()))._tag).toBe(mismatchTag);
            yield* fs.writeFileString(file, original);
          }
        }

        const flushes = fs
          .readFileString(`${fixture.root}/commands`)
          .pipe(
            Effect.map((commands) =>
              commands.split("\n").filter((line) => line.startsWith("sync "))
            )
          );

        expect(yield* flushes).toEqual([]);
        expect(yield* destroy()).toMatchObject({
          state: "destroyed",
          exportReceipt: { id: latest, replicaState: "verified" },
        });
        expect(yield* flushes).toEqual([
          `sync -f ${fixture.config.metadata}/${peonId}`,
        ]);
        expect(yield* fs.readDirectory(primary)).toHaveLength(4);
        expect(
          yield* fs.readFileString(
            `${fixture.roots.primary}/${predecessor}/incidental.jsonl`
          )
        ).toBe("first\nsecond\n");
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    ),
  { timeout: 30_000 }
);

it.effect(
  "custody failures leave boxes parked and retry on the next park or destroy",
  () =>
    Effect.gen(function* retryParkHistory() {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* custodyFixture;
      yield* Effect.gen(function* retry() {
        const boxes = yield* Boxes;
        const offline = `${fixture.roots.primary}-offline`;

        for (const action of ["suspend", "hibernate"] as const) {
          const peonId = `retry-${action}`;
          const state = action === "suspend" ? "suspended" : "hibernated";

          const park = (requestId: string) =>
            boxes.act({ action, peonId, requestId });

          yield* boxes.create({
            peonId,
            requestId: "create",
            template: fixture.template,
          });
          yield* fs.writeFileString(
            `${fixture.root}/boxes/${peonId}/home/cut.jsonl`,
            "recover me\n"
          );
          yield* fs.rename(fixture.roots.primary, offline);
          const failed = yield* park("offline");
          expect(failed).toMatchObject({ parkExport: "failed", state });
          expect(failed.exportReceipt).toBeUndefined();
          expect(yield* boxes.inspect(peonId)).toMatchObject({
            state,
            processes: 0,
          });
          yield* fs.rename(offline, fixture.roots.primary);
          expect(yield* park("offline")).toEqual(failed);

          if (action === "suspend") {
            expect(yield* park("retry")).toMatchObject({
              parkExport: "exported",
            });
          } else {
            const destroy = () =>
              boxes.act({
                action: "destroy",
                requestId: "delete",
                peonId,
                discardWorkspace: true,
              });

            const pending = yield* Effect.flip(destroy());
            expect(pending._tag).toBe("ReplicaPending");

            const id = Predicate.isTagged(pending, "ReplicaPending")
              ? pending.archiveId
              : "";

            expect(
              yield* fs.readFileString(
                `${fixture.roots.primary}/${id}/cut.jsonl`
              )
            ).toBe("recover me\n");
            yield* fixture.replicate(id);
            expect(yield* destroy()).toMatchObject({
              state: "destroyed",
              exportReceipt: { id },
            });
          }
        }
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect.each(["suspend", "prompt"] as const)(
  "park times out a hung archive without keeping the box busy after %s",
  (action) =>
    Effect.gen(function* hungArchive() {
      const fixture = yield* custodyFixture;
      const entered = yield* Deferred.make<undefined>();
      const cancelled = yield* Deferred.make<undefined>();
      const disk = yield* ArchivePort.pipe(Effect.provide(fixture.disk));

      const hanging = Layer.succeed(ArchivePort, {
        ...disk,
        open: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined))
        ),
      });

      yield* Effect.gen(function* park() {
        const boxes = yield* Boxes;
        const peonId = "timed-park";

        const parkResult = boxes
          .act({
            action,
            peonId,
            requestId: "sleep",
            text: "fail after writing history",
          })
          .pipe(
            Effect.match({
              onSuccess: (result) => result,
              onFailure: (failure) => failure,
            })
          );

        yield* boxes.create({
          peonId,
          template: fixture.template,
          requestId: "create",
        });
        const parking = yield* Effect.forkChild(parkResult);
        yield* Deferred.await(entered);
        expect(yield* boxes.inspect(peonId)).toMatchObject({
          state: "suspended",
          processes: 0,
        });
        yield* TestClock.adjust("1 second");
        const receipt = yield* Fiber.join(parking);

        if (action === "prompt") {
          expect(receipt).toBeInstanceOf(PromptFailed);
          expect(receipt).toMatchObject({ state: "suspended", status: 502 });
        } else {
          expect(receipt).toEqual({
            state: "suspended",
            parkExport: "failed",
            parkExportFailure: "timeout",
          });
        }

        expect(yield* Deferred.isDone(cancelled)).toBe(true);
        expect(yield* parkResult).toEqual(receipt);
        expect(
          yield* boxes.act({ action: "resume", peonId, requestId: "wake" })
        ).toMatchObject({ state: "idle" });
      }).pipe(
        Effect.provide(
          Boxes.layer({
            ...fixture.config,
            parkArchiveTimeout: "1 second",
          }).pipe(Layer.provide(hanging))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect(
  "without custody, park records a no-op and destroy still refuses",
  () =>
    Effect.gen(function* parkWithoutCustody() {
      const fixture = yield* custodyFixture;
      yield* Effect.gen(function* disabled() {
        const boxes = yield* Boxes;
        const peonId = "custody-off";
        yield* boxes.create({
          peonId,
          requestId: "create",
          template: fixture.template,
        });
        expect(
          yield* boxes.act({ action: "suspend", requestId: "sleep", peonId })
        ).toEqual({ state: "suspended", parkExport: "disabled" });

        const hibernated = yield* boxes.act({
          action: "hibernate",
          requestId: "snapshot",
          peonId,
        });

        expect(hibernated).toMatchObject({
          state: "hibernated",
          parkExport: "disabled",
        });
        expect(hibernated.exportReceipt).toBeUndefined();

        const denied = yield* Effect.flip(
          boxes.act({
            action: "destroy",
            requestId: "delete",
            peonId,
            discardWorkspace: true,
          })
        );

        expect(denied._tag).toBe("CustodyMissing");
        expect(yield* boxes.inspect(peonId)).toMatchObject({
          state: "hibernated",
        });
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(ArchivePort.disabled))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect(
  "destroy requires two verified custody copies of the current stopped session set",
  () =>
    Effect.gen(function* dualCustody() {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* custodyFixture;

      const boxLayer = Boxes.layer(fixture.config).pipe(
        Layer.provide(fixture.disk)
      );

      yield* Effect.gen(function* actAndVerify() {
        const boxes = yield* Boxes;
        const peonId = "custody";
        const home = `${fixture.root}/boxes/${peonId}/home`;
        const managed = `${home}/session.jsonl`;
        yield* boxes.create({
          peonId,
          requestId: "create",
          template: fixture.template,
        });

        const filesInHome = checked({
          executable: "find",
          args: [home, "-type", "f", "-printf", "%P\\n"],
        }).pipe(Effect.map((files) => files.split("\n").filter(Boolean)));

        const before = new Set(yield* filesInHome);
        yield* boxes.act({
          action: "prompt",
          peonId,
          requestId: "turn",
          text: "synthetic turn 🐀",
        });

        const written = (yield* filesInHome).filter(
          (name) =>
            !before.has(name) &&
            (name === "session.jsonl" ||
              Object.values(agentDirs).some((dir) =>
                name.startsWith(`${dir}/`)
              ))
        );

        expect(written).toHaveLength(7);
        expect(written.filter((name) => !isArchivePath(name))).toEqual([]);
        expect(
          (yield* Effect.flip(
            boxes.act({ action: "destroy", peonId, requestId: "early-delete" })
          )).message
        ).toContain("no matching verified receipt");
        yield* fs.remove(managed);
        expect(
          (yield* Effect.flip(
            boxes.act({
              action: "export",
              peonId,
              requestId: "missing-session",
            })
          )).message
        ).toContain("missing its managed Pi session");
        expect(yield* fs.readDirectory(fixture.roots.primary)).toEqual([]);
        const original = `${piHeader}\nsynthetic turn 🐀\n`;
        yield* fs.writeFileString(managed, original);
        yield* fs.makeDirectory(`${home}/.codex/sessions/2026`, {
          mode: 0o770,
          recursive: true,
        });
        yield* fs.writeFileString(
          `${home}/.codex/sessions/2026/rollout.jsonl`,
          '{"event":"fixture"}\n'
        );
        yield* fs.link(managed, `${home}/.codex/sessions/raw transcript.jsonl`);
        yield* checked({
          executable: "mkfifo",
          args: [`${home}/.codex/sessions/pipe`],
        });
        const target = `${fixture.root}/not-a-session`;
        yield* fs.writeFileString(target, "must not be copied\n");
        yield* fs.symlink(target, `${home}/.codex/sessions/never-follow`);

        const unavailable = `${fixture.roots.primary}-offline`;
        yield* fs.rename(fixture.roots.primary, unavailable);

        const offline = yield* Effect.flip(
          boxes.act({ action: "export", peonId })
        );

        expect(offline._tag).toBe("CustodyMissing");
        yield* fs.rename(unavailable, fixture.roots.primary);

        const exported = yield* Schema.decodeUnknownEffect(Export)(
          yield* boxes.act({
            action: "export",
            peonId,
            requestId: "first-export",
          })
        );

        const proof = exported.exportReceipt;
        expect(
          yield* boxes.act({
            action: "export",
            peonId,
            requestId: "retry-export",
          })
        ).toMatchObject(exported);
        expect(
          yield* fs.readDirectory(`${fixture.roots.primary}/${peonId}`)
        ).toEqual([proof.id.split("/")[1]]);

        expect(proof.replicaState).toBe("pending");
        expect(yield* fs.readDirectory(fixture.roots.replica)).toEqual([]);

        const pending = yield* Effect.flip(
          boxes.act({
            action: "destroy",
            peonId,
            requestId: "pending",
            discardWorkspace: true,
          })
        );

        expect(pending._tag).toBe("ReplicaPending");
        expect(
          Predicate.isTagged(pending, "ReplicaPending") && pending.archiveId
        ).toBe(proof.id);
        yield* fixture.replicate(proof.id);

        for (const root of Object.values(fixture.roots)) {
          const dest = `${root}/${proof.id}`;
          expect(yield* fs.readFileString(`${dest}/session.jsonl`)).toBe(
            original
          );
          expect(
            yield* fs.readFileString(
              `${dest}/.codex/sessions/2026/rollout.jsonl`
            )
          ).toBe('{"event":"fixture"}\n');
          expect(yield* fs.exists(`${dest}/.codex/sessions/never-follow`)).toBe(
            false
          );
          expect(yield* fs.readFileString(`${dest}/SYMLINKS.tsv`)).toBe(
            `.codex/sessions/never-follow\t${target}\n`
          );

          const manifestText = yield* fs.readFileString(
            `${dest}/manifest.json`
          );

          const manifest = yield* Schema.decodeEffect(
            Schema.fromJsonString(ManifestSchema)
          )(manifestText);

          const checksums = yield* fs.readFileString(`${dest}/MANIFEST.sha256`);

          const listed = checksums
            .trimEnd()
            .split("\n")
            .map((line) => line.slice(66))
            .toSorted();

          const renamed = manifest.renamed ?? [];
          expect(renamed.map(({ from }) => from)).toEqual([
            ".codex/sessions/raw transcript.jsonl",
          ]);
          expect(new Set(renamed.map(({ from }) => from)).size).toBe(
            renamed.length
          );
          expect(renamed.every(({ to }) => listed.includes(to))).toBe(true);

          for (const { to } of renamed) {
            expect(yield* fs.readFileString(`${dest}/${to}`)).toBe(original);
          }

          expect(manifest.nonData).toEqual([
            { path: ".codex/sessions/pipe", type: "FIFO" },
          ]);
          expect(listed).toEqual(
            [
              ...written,
              ".codex/sessions/2026/rollout.jsonl",
              ...renamed.map(({ to }) => to),
            ].toSorted()
          );
          expect(yield* fs.exists(`${dest}/.codex/sessions/pipe`)).toBe(false);
          let bytes = 0;

          for (const name of listed) {
            bytes += Number((yield* fs.stat(`${dest}/${name}`)).size);
          }

          expect(manifest.files).toBe(listed.length);
          expect(manifest.bytes).toBe(bytes);
          const receiptText = yield* fs.readFileString(`${dest}/RECEIPT.json`);
          expect(receiptText).toContain(
            `"manifest_sha256":"${sha256(checksums)}"`
          );
          expect(receiptText).toContain(
            `"manifest_json_sha256":"${sha256(manifestText)}"`
          );
          expect(receiptText).toContain('"sessions":3');
          expect(receiptText).toContain('"unparsed":2');
          expect(receiptText).toContain('"skipped":0');
        }

        yield* fs.rename(`${home}/.pi/agent`, `${home}/.pi/agent-held`);
        expect(
          (yield* Effect.flip(
            boxes.act({
              action: "destroy",
              peonId,
              requestId: "missing-agent-directory",
            })
          )).message
        ).toContain("Pi agent directory is missing");
        yield* fs.rename(`${home}/.pi/agent-held`, `${home}/.pi/agent`);
        const mirrorFile = `${fixture.roots.replica}/${proof.id}/session.jsonl`;
        yield* fs.writeFileString(
          mirrorFile,
          original.replace("synthetic", "different")
        );
        expect(
          (yield* Effect.flip(
            boxes.act({
              action: "destroy",
              peonId,
              requestId: "changed-mirror",
            })
          )).message
        ).toContain("sha256sum verification failed");
        expect(yield* fs.readFileString(managed)).toBe(original);
        yield* fs.writeFileString(mirrorFile, original);
        const mirrorManifest = `${fixture.roots.replica}/${proof.id}/manifest.json`;
        const recordedManifest = yield* fs.readFileString(mirrorManifest);
        yield* fs.writeFileString(mirrorManifest, `${recordedManifest}\n`);

        const badManifest = yield* Effect.flip(
          boxes.act({
            action: "destroy",
            peonId,
            requestId: "changed-manifest",
          })
        );

        expect(badManifest._tag).toBe("ReplicaMismatch");
        yield* fs.writeFileString(mirrorManifest, recordedManifest);
        const originalProof = yield* fs.readFileString(proof.mirror);
        yield* fs.writeFileString(proof.mirror, `${originalProof}\n`);
        expect(
          (yield* Effect.flip(
            boxes.act({
              action: "destroy",
              peonId,
              requestId: "replica-receipt-drift",
            })
          ))._tag
        ).toBe("ReplicaMismatch");
        yield* fs.remove(proof.mirror);
        expect(
          (yield* Effect.flip(
            boxes.act({
              action: "destroy",
              peonId,
              requestId: "missing-mirror-receipt",
            })
          )).status
        ).toBe(409);
        yield* fs.writeFileString(proof.mirror, originalProof);

        const noDisposition = yield* Effect.flip(
          boxes.act({ action: "destroy", peonId, requestId: "no-disposition" })
        );

        expect(noDisposition._tag).toBe("WorkspaceUnlanded");
        const changedWork = `${fixture.root}/boxes/${peonId}/work/result.txt`;

        const dirty = yield* Effect.flip(
          boxes.act({
            action: "destroy",
            peonId,
            requestId: "dirty",
            landedHead: fixture.template.workspace.sha,
          })
        );

        expect(
          Predicate.isTagged(dirty, "WorkspaceUnlanded") && dirty.dirtyPaths
        ).toEqual(["result.txt"]);
        yield* fs.remove(changedWork);

        const destroyed = yield* boxes.act({
          action: "destroy",
          peonId,
          landedHead: fixture.template.workspace.sha,
          requestId: "verified-delete",
        });

        expect(destroyed).toMatchObject({
          exportReceipt: { ...proof, replicaState: "verified" },
          snapshotKept: false,
          state: "destroyed",
        });
        expect(Number(destroyed.bytesFreed)).toBeGreaterThan(0);
        expect(yield* fs.exists(home)).toBe(false);
      }).pipe(
        Effect.provide(boxLayer),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect(
  "a hibernate crash before publish leaves a parked snapshot that destroy exports again",
  () =>
    Effect.gen(function* crashAfterPut() {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* custodyFixture;
      const disk = yield* ArchivePort.pipe(Effect.provide(fixture.disk));

      const crash = Layer.succeed(
        ArchivePort,
        ArchivePort.of({
          ...disk,
          open: disk.open.pipe(
            Effect.map((archive) => ({
              ...archive,
              readBack: () => Effect.interrupt,
            }))
          ),
        })
      );

      const peonId = "crash";
      const before = Boxes.layer(fixture.config).pipe(Layer.provide(crash));

      const after = Boxes.layer(fixture.config).pipe(
        Layer.provide(fixture.disk)
      );

      yield* Effect.gen(function* interruptedExport() {
        const boxes = yield* Boxes;
        yield* boxes.create({
          peonId,
          requestId: "create",
          template: fixture.template,
        });

        const attempt = yield* Effect.forkChild(
          boxes.act({ action: "hibernate", peonId, requestId: "cut" })
        );

        expect(Exit.isFailure(yield* Fiber.await(attempt))).toBe(true);
      }).pipe(
        Effect.provide(before),
        Effect.provideService(Runner, fixture.runner)
      );

      const incoming = `${fixture.roots.primary}/${peonId}/.incoming-mischief-peon-box-crash-19700101T000000.000Z`;
      expect(yield* fs.exists(`${incoming}/manifest.json`)).toBe(true);
      expect(yield* fs.exists(`${incoming}/RECEIPT.json`)).toBe(false);
      expect(yield* fs.readDirectory(fixture.roots.replica)).toEqual([]);

      yield* Effect.gen(function* recoveredExport() {
        const boxes = yield* Boxes;
        expect(yield* boxes.inspect(peonId)).toMatchObject({
          state: "hibernated",
          processes: 0,
        });
        yield* TestClock.adjust(1000);

        const destroy = () =>
          boxes.act({
            action: "destroy",
            peonId,
            discardWorkspace: true,
            requestId: "recovered-delete",
          });

        const pending = yield* Effect.flip(destroy());
        expect(pending._tag).toBe("ReplicaPending");

        const id = Predicate.isTagged(pending, "ReplicaPending")
          ? pending.archiveId
          : "";

        expect(
          yield* fs.readFileString(
            `${fixture.roots.primary}/${id}/RECEIPT.json`
          )
        ).toContain('"sessions":0');
        yield* fixture.replicate(id);
        expect(yield* destroy()).toMatchObject({
          state: "destroyed",
          exportReceipt: { id, replicaState: "verified" },
        });
      }).pipe(
        Effect.provide(after),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect(
  "a destroy cut after Docker removal resumes from custody and returns the original tombstone",
  () =>
    Effect.gen(function* destroyCut() {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* custodyFixture;
      const peonId = "cut-destroy";
      const atPut = yield* Deferred.make<undefined>();
      const releasePut = yield* Deferred.make<undefined>();
      const disk = yield* ArchivePort.pipe(Effect.provide(fixture.disk));

      const delayed = Layer.succeed(
        ArchivePort,
        ArchivePort.of({
          ...disk,
          open: disk.open.pipe(
            Effect.map((archive) => ({
              ...archive,
              put: (
                manifest: Parameters<typeof archive.put>[0],
                files: Parameters<typeof archive.put>[1]
              ) =>
                Deferred.succeed(atPut, undefined).pipe(
                  Effect.andThen(Deferred.await(releasePut)),
                  Effect.andThen(archive.put(manifest, files))
                ),
            }))
          ),
        })
      );

      const cutting = Runner.of({
        run: (command) => {
          const run = fixture.runner.run(command);

          return command.executable === "docker" &&
            command.args[0] === "rm" &&
            command.args[1] === "--force"
            ? run.pipe(Effect.andThen(Effect.interrupt))
            : run;
        },
      });

      const before = Boxes.layer(fixture.config).pipe(Layer.provide(delayed));
      yield* Effect.gen(function* cut() {
        const boxes = yield* Boxes;
        yield* boxes.create({
          peonId,
          template: fixture.template,
          requestId: "create",
        });

        const exporter = yield* Effect.forkChild(
          boxes.act({ action: "export", peonId })
        );

        yield* Deferred.await(atPut);

        const busy = yield* Effect.flip(
          boxes.act({
            action: "destroy",
            peonId,
            requestId: "delete",
            discardWorkspace: true,
          })
        );

        expect(busy.message).toContain("Box is busy");
        yield* Deferred.succeed(releasePut, undefined);

        const exported = yield* Schema.decodeUnknownEffect(Export)(
          yield* Fiber.join(exporter)
        );

        yield* fixture.replicate(exported.exportReceipt.id);

        const deleter = yield* Effect.forkChild(
          boxes.act({
            action: "destroy",
            peonId,
            requestId: "delete",
            discardWorkspace: true,
            row: "test-row",
          })
        );

        expect(Exit.isFailure(yield* Fiber.await(deleter))).toBe(true);
        expect(
          yield* fs.exists(`${fixture.root}/fake/mischief-peon-box-${peonId}`)
        ).toBe(false);
      }).pipe(Effect.provide(before), Effect.provideService(Runner, cutting));
      const meta = `${fixture.root}/metadata/${peonId}`;
      const startupStaging = `${meta}/snapshot-read-startup`;
      yield* fs.makeDirectory(startupStaging);
      yield* Effect.gen(function* resumeDestroy() {
        const boxes = yield* Boxes;

        const exporting = yield* Effect.flip(
          boxes.act({ action: "export", peonId })
        );

        expect(exporting._tag).toBe("DestroyInProgress");
        expect(yield* fs.exists(startupStaging)).toBe(false);
        const teardownStaging = `${meta}/snapshot-read-teardown`;
        yield* fs.makeDirectory(teardownStaging);

        const conflicting = yield* Effect.flip(
          boxes.act({
            action: "destroy",
            peonId,
            requestId: "other",
            landedHead: fixture.template.workspace.sha,
          })
        );

        expect(conflicting._tag).toBe("DestroyInProgress");

        const result = yield* boxes.act({
          action: "destroy",
          peonId,
          requestId: "delete",
          discardWorkspace: true,
        });

        expect(result.state).toBe("destroyed");
        expect(yield* fs.exists(teardownStaging)).toBe(false);
        expect(Number(result.bytesFreed)).toBeGreaterThan(0);
        expect(yield* fs.exists(`${fixture.root}/boxes/${peonId}`)).toBe(false);
        expect(
          yield* boxes.act({ action: "destroy", peonId, requestId: "repeat" })
        ).toEqual(result);
        yield* fs.writeFileString(
          `${fixture.root}/metadata/${peonId}/box.json`,
          JSON.stringify({
            image,
            lastPromptAt: null,
            peonId,
            state: "destroyed",
            template: fixture.template,
          })
        );
        expect(
          yield* boxes.act({
            action: "destroy",
            peonId,
            requestId: "legacy-repeat",
          })
        ).toEqual({ bytesFreed: 0, snapshotKept: false, state: "destroyed" });
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect("hibernated custody preserves a retained snapshot", () =>
  Effect.gen(function* hibernatedCustody() {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* custodyFixture;
    const peonId = "retained";
    yield* Effect.gen(function* exportAndRetain() {
      const boxes = yield* Boxes;
      yield* boxes.create({
        peonId,
        template: fixture.template,
        requestId: "create",
      });
      yield* boxes.act({
        action: "prompt",
        peonId,
        requestId: "turn",
        text: "owned fixture",
      });
      yield* fs.remove(`${fixture.root}/boxes/${peonId}/work/result.txt`);

      const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(
        (yield* boxes.act({ action: "hibernate", peonId, requestId: "park" }))
          .snapshot
      );

      const exported = yield* Schema.decodeUnknownEffect(Export)(
        yield* boxes.act({ action: "export", peonId, row: "tested-row" })
      );

      yield* fixture.replicate(exported.exportReceipt.id);

      const kept = yield* boxes.act({
        action: "hibernate",
        peonId,
        requestId: "mark",
        retained: true,
      });

      expect(kept.snapshot).toMatchObject({ retained: true });

      const cleared = yield* boxes.act({
        action: "hibernate",
        peonId,
        requestId: "clear",
        retained: false,
      });

      expect(cleared.snapshot).not.toHaveProperty("retained");

      const result = yield* boxes.act({
        action: "destroy",
        peonId,
        requestId: "retain",
        retained: true,
        landedHead: fixture.template.workspace.sha,
      });

      expect(result).toMatchObject({
        bytesFreed: 0,
        snapshotKept: true,
        state: "destroyed",
      });
      expect(yield* fs.exists(snapshot.path)).toBe(true);
      const commands = yield* fs.readFileString(`${fixture.root}/commands`);
      expect(
        commands
          .split("\n")
          .filter((line) => line === `start mischief-peon-box-${peonId}`)
      ).toHaveLength(1);
    }).pipe(
      Effect.provide(
        Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk))
      ),
      Effect.provideService(Runner, fixture.runner)
    );
  }).pipe(
    Effect.provide(
      boxRunnerLayer().pipe(
        Layer.provideMerge(
          Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
        )
      )
    )
  )
);

const gitAt =
  (directory: string) =>
  (...args: string[]) =>
    checked({
      executable: "git",
      args: [
        "-C",
        directory,
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
    });

it.effect.each([
  "older",
  "current",
  "tags",
  "branch",
  "diverged",
  "detached",
  "retry",
  "unlanded",
])("box creation leaves only pinned history: %s", (scenario) =>
  Effect.gen(function* pinnedHistory() {
    const fixture = yield* custodyFixture;
    const peonId = "pinned";
    const work = `${fixture.root}/boxes/${peonId}/work`;
    const mirror = gitAt(fixture.config.mirrors["example/review"]);
    const git = gitAt(work);
    const branch = scenario === "diverged" ? "release/stable" : "main";
    const pin = fixture.template.workspace.sha;
    yield* mirror("branch", "-M", branch);
    yield* mirror("tag", "-a", "base", "-m", "base");

    if (scenario !== "current") {
      if (scenario === "diverged") {
        yield* mirror("branch", "topic");
        yield* mirror("switch", "--orphan", "other");
        yield* mirror("branch", "-M", branch);
      }

      yield* mirror("commit", "--allow-empty", "-m", "later");
    }

    if (scenario === "tags") {
      yield* mirror("tag", "future/'$odd");
      yield* mirror("tag", "-a", "later", "-m", "later");
      yield* mirror("tag", "tree", "HEAD^{tree}");
      yield* mirror("checkout", "-B", branch, pin);
    }

    if (scenario === "detached") {
      yield* mirror("checkout", "--detach");
      yield* mirror("commit", "--allow-empty", "-m", "detached tip");
    }

    const create = { peonId, template: fixture.template, requestId: "create" };
    const layer = Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk));

    if (scenario === "retry") {
      const cutting = Runner.of({
        run: (command) =>
          command.executable === "git" && command.args.includes("checkout")
            ? fixture.runner.run(command).pipe(Effect.andThen(Effect.interrupt))
            : fixture.runner.run(command),
      });

      const attempt = yield* Effect.forkChild(
        Boxes.use((boxes) => boxes.create(create)).pipe(
          Effect.provide(layer),
          Effect.provideService(Runner, cutting)
        )
      );

      expect(Exit.isFailure(yield* Fiber.await(attempt))).toBe(true);
    }

    yield* Effect.gen(function* closePinnedBox() {
      const boxes = yield* Boxes;

      if (scenario === "retry") {
        expect(yield* Effect.flip(boxes.create(create))).toBeInstanceOf(
          BoxRequestHeld
        );
      }

      yield* boxes.create({ ...create, requestId: "fresh" });
      expect((yield* git("describe", "--exact-match")).trim()).toBe("base");

      if (scenario !== "detached") {
        expect((yield* git("rev-parse", branch)).trim()).toBe(pin);
      }

      const exported = yield* Schema.decodeUnknownEffect(Export)(
        yield* boxes.act({ action: "export", peonId })
      );

      yield* fixture.replicate(exported.exportReceipt.id);

      const destroy = (requestId: string, landedHead: string) =>
        boxes.act({ action: "destroy", peonId, requestId, landedHead });

      if (scenario === "unlanded") {
        yield* git("switch", "main");
        yield* git("commit", "--allow-empty", "-m", "local work");
        yield* git("checkout", "--detach", pin);
        const mainRefusal = yield* Effect.flip(destroy("main", pin));
        expect(
          Predicate.isTagged(mainRefusal, "WorkspaceUnlanded") &&
            mainRefusal.refs
        ).toEqual(["refs/heads/main"]);
        yield* git("tag", "keep", "main");
        yield* git("branch", "-f", "main", pin);
        const tagRefusal = yield* Effect.flip(destroy("tag", pin));
        expect(
          Predicate.isTagged(tagRefusal, "WorkspaceUnlanded") && tagRefusal.refs
        ).toEqual(["refs/tags/keep"]);

        return;
      }

      if (scenario === "branch") {
        yield* git("switch", "-c", "fix");
        yield* git("commit", "--allow-empty", "-m", "landed");
      }

      const landed =
        scenario === "branch" ? (yield* git("rev-parse", "HEAD")).trim() : pin;

      expect(yield* destroy("verified", landed)).toMatchObject({
        abandoned: [],
        state: "destroyed",
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(Runner, fixture.runner)
    );
  }).pipe(
    Effect.provide(
      boxRunnerLayer().pipe(
        Layer.provideMerge(
          Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
        )
      )
    )
  )
);

it.effect(
  "destroy checks landed bytes and refs without using worktree Git settings",
  () =>
    Effect.gen(function* compareWorkspace() {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* custodyFixture;
      yield* Effect.gen(function* workspaceProof() {
        const boxes = yield* Boxes;
        const peonId = "landed-proof";
        const base = `${fixture.root}/boxes/${peonId}`;
        const work = `${base}/work`;
        const landedHead = fixture.template.workspace.sha;

        const git = (...args: string[]) =>
          checked({ executable: "git", args: ["-C", work, ...args] });

        const destroy = (requestId: string) =>
          boxes.act({ action: "destroy", peonId, requestId, landedHead });

        yield* boxes.create({
          peonId,
          template: fixture.template,
          requestId: "create",
        });

        const exported = yield* Schema.decodeUnknownEffect(Export)(
          yield* boxes.act({ action: "export", peonId })
        );

        yield* fixture.replicate(exported.exportReceipt.id);
        yield* git("update-index", "--assume-unchanged", "proof.txt");
        yield* fs.writeFileString(`${work}/proof.txt`, "other contents!\n");
        yield* fs.writeFileString(`${work}/.git/info/exclude`, "new.txt\n");
        yield* fs.writeFileString(`${work}/new.txt`, "unlanded\n");
        yield* fs.makeDirectory(`${work}/build`, { mode: 0o770 });
        yield* fs.writeFileString(`${work}/build/output.txt`, "ignored\n");
        const dirty = yield* Effect.flip(destroy("dirty"));
        expect(
          Predicate.isTagged(dirty, "WorkspaceUnlanded") && dirty.dirtyPaths
        ).toEqual(["new.txt", "proof.txt"]);
        yield* fs.writeFileString(`${work}/proof.txt`, "pinned contents\n");
        yield* fs.chmod(`${work}/proof.txt`, 0o760);
        const modeChange = yield* Effect.flip(destroy("mode"));
        expect(
          Predicate.isTagged(modeChange, "WorkspaceUnlanded") &&
            modeChange.dirtyPaths
        ).toEqual(["new.txt", "proof.txt"]);
        yield* fs.chmod(`${work}/proof.txt`, 0o660);
        yield* fs.remove(`${work}/new.txt`);
        yield* git(
          "-c",
          "user.name=fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "unlanded"
        );
        const abandoned = (yield* git("rev-parse", "HEAD")).trim();
        yield* git("branch", "unlanded", abandoned);
        yield* git("checkout", "--detach", landedHead);
        yield* git("pack-refs", "--all");
        const refs = yield* Effect.flip(destroy("ref"));
        expect(
          Predicate.isTagged(refs, "WorkspaceUnlanded") && refs.refs
        ).toEqual(["refs/heads/unlanded"]);
        yield* git("branch", "-D", "unlanded");

        for (const namespace of ["refs/notes/fixture", "refs/custom/fixture"]) {
          yield* git("update-ref", namespace, abandoned);
          const blocked = yield* Effect.flip(destroy(namespace));
          expect(
            Predicate.isTagged(blocked, "WorkspaceUnlanded") && blocked.refs
          ).toEqual([namespace]);
          yield* git("update-ref", "-d", namespace);
        }

        const linked = `${work}/.git/worktrees/fixture`;
        yield* fs.makeDirectory(linked, { mode: 0o770, recursive: true });
        yield* fs.writeFileString(`${linked}/HEAD`, `${abandoned}\n`);
        const linkedRefusal = yield* Effect.flip(destroy("linked"));
        expect(
          Predicate.isTagged(linkedRefusal, "WorkspaceUnlanded") &&
            linkedRefusal.refs
        ).toEqual(["worktrees/fixture/HEAD"]);
        yield* fs.writeFileString(`${linked}/HEAD`, `${landedHead}\n`);
        const stashLog = `${work}/.git/logs/refs/stash`;

        for (const fifo of [
          stashLog,
          `${work}/.git/objects/info/commit-graph`,
        ]) {
          yield* checked({ executable: "mkfifo", args: [fifo] });

          const blocked = yield* TestClock.withLive(
            destroy("git-fifo").pipe(Effect.timeout("2 seconds"), Effect.flip)
          );

          expect(Predicate.isTagged(blocked, "WorkspaceUnlanded")).toBe(true);
          yield* fs.remove(fifo);
        }

        yield* git("update-ref", "refs/stash", landedHead);
        yield* fs.writeFileString(
          stashLog,
          `${"0".repeat(40)} ${abandoned} Fixture <fixture@example.invalid> 1 +0000\tolder stash\n` +
            `${abandoned} ${landedHead} Fixture <fixture@example.invalid> 2 +0000\tcurrent stash\n`
        );
        const stashRefusal = yield* Effect.flip(destroy("all-stashes"));
        expect(
          Predicate.isTagged(stashRefusal, "WorkspaceUnlanded") &&
            stashRefusal.refs
        ).toEqual(["stash@{1}"]);
        yield* git("update-ref", "-d", "refs/stash");
        yield* git("config", "core.worktree", fixture.config.metadata);
        const final = yield* destroy("verified");
        expect(final).toMatchObject({
          abandoned: [abandoned],
          ignored: 1,
          state: "destroyed",
        });
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect(
  "resumed teardown archives snapshot-only history and uses only live work as the landed proof",
  () =>
    Effect.gen(function* supersededSnapshot() {
      const fixture = yield* custodyFixture;
      const fs = yield* FileSystem.FileSystem;
      const peonId = "snapshot-history";
      const base = `${fixture.root}/boxes/${peonId}`;
      const raw = "snapshot-only raw transcript\n";
      const logs = ".cache/claude-cli-nodejs/-work/mcp-logs-custom-tools";

      const histories = [
        ".pi/agent/sessions/only-in-snapshot.jsonl",
        `${logs}/only-in-snapshot.jsonl`,
      ];

      yield* Effect.gen(function* lifecycle() {
        const boxes = yield* Boxes;
        yield* boxes.create({
          peonId,
          requestId: "create",
          template: fixture.template,
        });
        yield* boxes.act({
          action: "prompt",
          peonId,
          requestId: "turn",
          text: "before snapshot",
        });
        yield* fs.makeDirectory(`${base}/home/${logs}`, { recursive: true });

        for (const history of histories) {
          yield* fs.writeFileString(`${base}/home/${history}`, raw);
        }

        const parked = yield* boxes.act({
          action: "hibernate",
          peonId,
          requestId: "hibernate",
          retained: true,
        });

        const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(
          parked.snapshot
        );

        expect(snapshot.retained).toBe(true);
        yield* boxes.act({ action: "resume", peonId, requestId: "resume" });

        for (const history of histories) {
          yield* fs.remove(`${base}/home/${history}`);
        }

        const exported = yield* Schema.decodeUnknownEffect(Export)(
          yield* boxes.act({ action: "export", peonId })
        );

        yield* fixture.replicate(exported.exportReceipt.id);

        const deletion: Parameters<typeof boxes.act>[0] = {
          action: "destroy",
          peonId,
          requestId: "same-request",
          landedHead: fixture.template.workspace.sha,
        };

        const refused = yield* Effect.flip(
          boxes.act({ ...deletion, landedHead: "1".repeat(40) })
        );

        expect(refused._tag).toBe("WorkspaceUnlanded");
        yield* fs.remove(`${base}/work/result.txt`);
        const result = yield* boxes.act(deletion);
        expect(result).toMatchObject({
          state: "destroyed",
          snapshotKept: false,
          snapshotWorkSuperseded: true,
          snapshotBytes: snapshot.bytes,
        });
        expect(yield* fs.exists(snapshot.path)).toBe(false);

        for (const root of Object.values(fixture.roots)) {
          const archive = `${root}/${exported.exportReceipt.id}`;

          const checksums = yield* fs.readFileString(
            `${archive}/MANIFEST.sha256`
          );

          for (const history of histories) {
            expect(
              yield* fs.readFileString(`${archive}/snapshot/${history}`)
            ).toBe(raw);
            expect(checksums).toContain(
              `${sha256(raw)}  snapshot/${history}\n`
            );
          }
        }
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect.each(["live", "snapshot"])(
  "derived JSONL from anywhere in the %s home is verified before destroy",
  (source) =>
    Effect.gen(function* derivedHomeCustody() {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* custodyFixture;
      yield* Effect.gen(function* lifecycle() {
        const boxes = yield* Boxes;
        const peonId = "derived-home";
        const home = `${fixture.root}/boxes/${peonId}/home`;
        const paths = [".cache/x/fixture.jsonl", "tmp/scratch.jsonl"];
        const raw = '{"message":"derived fixture"}\n';

        yield* boxes.create({
          peonId,
          template: fixture.template,
          requestId: "create",
        });
        yield* fs.makeDirectory(`${home}/.cache/x`, { recursive: true });
        yield* fs.makeDirectory(`${home}/tmp`);

        for (const relative of paths) {
          yield* fs.writeFileString(`${home}/${relative}`, raw);
        }

        if (source === "snapshot") {
          yield* boxes.act({
            action: "hibernate",
            peonId,
            requestId: "hibernate",
          });
          yield* boxes.act({ action: "resume", peonId, requestId: "resume" });

          for (const relative of paths) {
            yield* fs.remove(`${home}/${relative}`);
          }

          yield* fs.makeDirectory(`${home}/snapshot/tmp`, { recursive: true });
          yield* fs.writeFileString(
            `${home}/snapshot/tmp/scratch.jsonl`,
            "live bytes\n"
          );
        }

        const exported = yield* Schema.decodeUnknownEffect(Export)(
          yield* boxes.act({ action: "export", peonId })
        );

        yield* fixture.replicate(exported.exportReceipt.id);

        for (const root of Object.values(fixture.roots)) {
          const archive = `${root}/${exported.exportReceipt.id}`;

          const checksums = yield* fs.readFileString(
            `${archive}/MANIFEST.sha256`
          );

          for (const relative of paths) {
            const name =
              source === "snapshot" ? `snapshot/${relative}` : relative;

            expect(checksums).toContain(`${sha256(raw)}  ${name}\n`);
            expect(yield* fs.readFileString(`${archive}/${name}`)).toBe(raw);
          }

          if (source === "snapshot") {
            const live = `__escaped__${sha256("snapshot")}/tmp/scratch.jsonl`;
            expect(yield* fs.readFileString(`${archive}/${live}`)).toBe(
              "live bytes\n"
            );
          }
        }

        const result = yield* boxes.act({
          action: "destroy",
          peonId,
          requestId: "destroy",
          discardWorkspace: true,
        });

        expect(result.state).toBe("destroyed");
        expect(yield* fs.exists(home)).toBe(false);
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect(
  "destroy refuses skipped history and refreshes custody after repair and growth",
  () =>
    Effect.gen(function* reconcileDerived() {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* custodyFixture;
      yield* Effect.gen(function* derivedCustody() {
        const boxes = yield* Boxes;
        const peonId = "derived";
        const root = `${fixture.root}/boxes/${peonId}/home/.claude/projects`;
        yield* boxes.create({
          peonId,
          template: fixture.template,
          requestId: "create",
        });
        yield* fs.makeDirectory(
          `${fixture.root}/boxes/${peonId}/home/.claude`,
          { recursive: true, mode: 0o770 }
        );
        yield* fs.symlink(fixture.root, root);

        const suspend = (requestId: string) =>
          boxes.act({ action: "suspend", peonId, requestId });

        const exported = yield* suspend("initial");
        expect(exported).toMatchObject({
          state: "suspended",
          parkExport: "incomplete",
        });
        const initial = exported.exportReceipt?.id ?? "";

        const manifest = yield* fs.readFileString(
          `${fixture.roots.primary}/${initial}/manifest.json`
        );

        expect(manifest).toContain('"path":".claude/projects"');
        expect(yield* suspend("again")).toEqual({
          state: "suspended",
          parkExport: "unchanged",
        });
        expect(
          yield* fs.readDirectory(`${fixture.roots.primary}/${peonId}`)
        ).toHaveLength(1);

        const remove = (requestId: string) =>
          boxes.act({
            action: "destroy",
            peonId,
            requestId,
            discardWorkspace: true,
          });

        const refused = yield* Effect.flip(remove("skipped"));
        expect(refused._tag).toBe("CustodyIncomplete");
        yield* fs.remove(root);
        yield* fs.makeDirectory(root, { mode: 0o770 });
        yield* fs.writeFileString(`${root}/raw.jsonl`, "{}\n");
        const repaired = yield* Effect.flip(remove("repaired"));
        expect(repaired._tag).toBe("ReplicaPending");

        const repairedId = Predicate.isTagged(repaired, "ReplicaPending")
          ? repaired.archiveId
          : "";

        expect(repairedId).not.toBe(initial);
        yield* fixture.replicate(repairedId);

        yield* fs.writeFileString(
          `${root}/raw.jsonl`,
          "changed derived bytes\n",
          { flag: "a" }
        );
        const changed = yield* Effect.flip(remove("changed"));
        expect(changed._tag).toBe("ReplicaPending");

        const latestId = Predicate.isTagged(changed, "ReplicaPending")
          ? changed.archiveId
          : "";

        expect(latestId).not.toBe(repairedId);
        expect(
          yield* fs.readFileString(
            `${fixture.roots.primary}/${latestId}/.claude/projects/raw.jsonl`
          )
        ).toBe("{}\nchanged derived bytes\n");
        expect(yield* fs.exists(`${root}/raw.jsonl`)).toBe(true);
        yield* fixture.replicate(latestId);
        expect(yield* remove("verified")).toMatchObject({
          state: "destroyed",
          exportReceipt: {
            id: latestId,
            previousReceiptId: repairedId,
            replicaState: "verified",
          },
        });
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect(
  "custody preparation refuses unresolved or overlapping roots and the wrong host",
  () =>
    Effect.gen(function* unavailableCustody() {
      const fixture = yield* custodyFixture;

      const receipt = {
        box: "test-box",
        fingerprint: "a".repeat(64),
        peon: "test-peon",
        sha256: "a".repeat(64),
        stamp: "20260101T000000Z",
      };

      for (const { roots, reason } of [
        {
          roots: { ...fixture.roots, primary: `${fixture.root}/missing` },
          reason: "could not be read",
        },
        {
          roots: { ...fixture.roots, primary: fixture.roots.replica },
          reason: "disjoint",
        },
        { roots: fixture.roots, reason: "designated box host" },
      ]) {
        const disk = archiveDiskLayer({
          ...roots,
          checkerHost: "invalid-test-host.",
        });

        const result = yield* ArchivePort.use(({ open }) =>
          open.pipe(
            Effect.flatMap(({ readBack }) => readBack(receipt, "check"))
          )
        ).pipe(
          Effect.provide(disk),
          Effect.provideService(Runner, fixture.runner),
          Effect.catch((error) =>
            Effect.succeed(ReadBackResult.Mismatch({ reason: error.message }))
          )
        );

        expect(
          Predicate.isTagged(result, "Mismatch") && result.reason
        ).toContain(reason);
      }
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(Layer.provideMerge(NodeServices.layer))
      )
    )
);

it.effect(
  "a fake Docker executable preserves workspace and memory across sleep, clone from each sleeping state, snapshot restore and deletion",
  () =>
    Effect.gen(function* lifecycle() {
      yield* Effect.acquireRelease(
        Effect.sync(() => process.umask(0o0077)),
        (mask) => Effect.sync(() => process.umask(mask))
      );
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* harness;
      yield* Effect.gen(function* operations() {
        const boxes = yield* Boxes;

        const created = yield* boxes.create({
          peonId: "source",
          requestId: "create",
          template: fixture.template,
        });

        expect(
          yield* boxes.create({
            peonId: "source",
            requestId: "create",
            template: fixture.template,
          })
        ).toEqual(created);
        expect(
          yield* fs.readFileString(
            `${fixture.root}/boxes/source/home/warm/docs/guide.md`
          )
        ).toBe("Warm guide");
        expect(
          yield* fs.readFileString(
            `${fixture.root}/boxes/source/home/append-system.md`
          )
        ).toBe("Warm system\n\nWarm contract");

        const first = yield* boxes.act({
          action: "prompt",
          peonId: "source",
          requestId: "turn",
          text: "write then test",
        });

        expect(
          yield* Schema.decodeUnknownEffect(PromptResult)(first)
        ).toMatchObject({
          exit: 0,
          output: "verdict",
          resumeMs: 0,
          toolCalls: ["read"],
          usage: { total: 2 },
        });
        expect(
          yield* boxes.act({
            action: "prompt",
            peonId: "source",
            requestId: "turn",
            text: "different text must not execute",
          })
        ).toEqual(first);

        const session = yield* fs.readFileString(
          `${fixture.root}/boxes/source/home/session.jsonl`
        );

        expect(session).toBe(`${piHeader}\nMessage:\nwrite then test\n`);

        const partial = yield* fixture.runner.run({
          executable: "docker",
          args: [
            "run",
            "--user",
            "0:1000",
            "--mount",
            `type=bind,source=${fixture.root}/boxes/source,target=/box`,
            "--entrypoint",
            "/bin/sh",
            image,
            "-c",
            "chown -hR 0:1000 /box && chmod -R g+rwX /box && chown -hR 65534:1000 /box",
          ],
        });

        expect(partial.exit).toBe(1);
        expect(yield* fs.exists(`${fixture.root}/partial-root-owned`)).toBe(
          true
        );
        yield* fs.writeFileString(
          `${fixture.root}/recovery-error`,
          "chown: changing ownership of '/box/home': Permission denied\n"
        );
        expect((yield* Effect.flip(boxes.inspect("source"))).status).toBe(503);
        expect(yield* fs.exists(`${fixture.root}/partial-root-owned`)).toBe(
          true
        );
        yield* fs.writeFileString(
          `${fixture.root}/recovery-error`,
          "/usr/bin/find: '/outside': Permission denied\n"
        );
        expect((yield* Effect.flip(boxes.inspect("source"))).status).toBe(503);

        const allowed =
          "/usr/bin/find: '/box/home/.claude/projects': Permission denied\n";

        yield* fs.writeFileString(
          `${fixture.root}/recovery-error`,
          `${allowed.repeat(Math.floor(65_536 / allowed.length)).padEnd(65_536, " ")}unexpected diagnostic\n`
        );
        expect((yield* Effect.flip(boxes.inspect("source"))).status).toBe(503);
        yield* fs.remove(`${fixture.root}/recovery-error`);
        yield* boxes.inspect("source");
        yield* fs.writeFileString(`${fixture.root}/outside-box`, "unchanged", {
          mode: 0o600,
        });
        yield* fs.symlink(
          `${fixture.root}/outside-box`,
          `${fixture.root}/boxes/source/work/escape`
        );
        yield* fs.writeFileString(`${fixture.root}/manager-owned`, "source");
        yield* fs.chmod(`${fixture.root}/boxes/source`, 0o700);
        yield* fs.writeFileString(
          `${fixture.root}/manager-error`,
          "chmod: changing permissions of '/box/home': Operation not permitted\n"
        );
        expect((yield* Effect.flip(boxes.inspect("source"))).status).toBe(503);
        expect(yield* fs.exists(`${fixture.root}/manager-owned`)).toBe(true);
        yield* fs.remove(`${fixture.root}/manager-error`);
        yield* boxes.inspect("source");
        expect(yield* fs.exists(`${fixture.root}/manager-owned`)).toBe(false);
        expect(
          (yield* fs.stat(`${fixture.root}/outside-box`)).mode % 0o1000
        ).toBe(0o600);
        expect(
          (yield* fs.stat(`${fixture.root}/boxes/source`)).mode % 0o1000
        ).toBe(0o770);

        yield* fs.writeFileString(`${fixture.root}/stop-stuck`, "stuck");

        const failedSuspend = yield* Effect.flip(
          boxes.act({
            action: "suspend",
            peonId: "source",
            requestId: "stuck-suspend",
          })
        );

        expect(failedSuspend.status).toBe(503);
        expect(yield* boxes.inspect("source")).toMatchObject({
          processes: 1,
          state: "idle",
        });
        yield* fs.remove(`${fixture.root}/stop-stuck`);

        for (const directory of [
          "",
          "work",
          "home",
          "home/.pi",
          "home/.pi/agent",
          "home/warm",
          "home/warm/docs",
          "home/tool",
          "home/tool/nested",
        ]) {
          const info = yield* fs.stat(
            `${fixture.root}/boxes/source/${directory}`
          );

          expect(info.mode % 0o1000).toBe(0o770);
        }

        for (const file of ["home/session.jsonl", "work/result.txt"]) {
          expect(
            (yield* fs.stat(`${fixture.root}/boxes/source/${file}`)).mode %
              0o1000
          ).toBe(0o660);
        }

        expect(
          yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              Schema.Struct({ requestId: Schema.String, result: PromptResult })
            )
          )(
            yield* fs.readFileString(
              `${fixture.root}/boxes/source/home/.box/requests/${yield* receiptKey("turn")}.json`
            )
          )
        ).toEqual({ requestId: "turn", result: first });

        const tmp = `${fixture.root}/boxes/source/tmp`;
        yield* fs.makeDirectory(`${tmp}/private`, { mode: 0o700 });
        yield* fs.writeFileString(`${tmp}/private/canary`, "discard");
        yield* fs.symlink(`${fixture.root}/boxes/source/work`, `${tmp}/link`);

        for (const state of ["idle", "suspended", "hibernated"]) {
          yield* fs.chmod(
            `${fixture.root}/boxes/source/home/.claude/projects`,
            0o700
          );

          if (state === "suspended") {
            yield* boxes.act({
              action: "suspend",
              peonId: "source",
              requestId: "sleep",
            });
          }

          if (state === "suspended") {
            expect(yield* fs.readDirectory(tmp)).toEqual([]);
            yield* fs.writeFileString(`${tmp}/leftover`, "discard");
          }

          if (state === "hibernated") {
            yield* boxes.act({
              action: "hibernate",
              peonId: "source",
              requestId: "hibernate",
            });
          }

          const result = yield* boxes.act({
            action: "clone",
            newPeonId: `copy-${state}`,
            peonId: "source",
            requestId: `clone-${state}`,
          });

          expect(result).toEqual({
            peonId: `copy-${state}`,
            state: "suspended",
          });
          expect(
            yield* fs.readFileString(
              `${fixture.root}/boxes/copy-${state}/home/session.jsonl`
            )
          ).toBe(session);
          expect(
            yield* fs.readDirectory(`${fixture.root}/boxes/copy-${state}/tmp`)
          ).toEqual([]);
          expect(yield* boxes.inspect(`copy-${state}`)).toMatchObject({
            processes: 0,
            state: "suspended",
          });
        }

        expect(yield* fs.exists(`${fixture.root}/boxes/source`)).toBe(false);
        expect(
          yield* boxes.act({
            action: "resume",
            peonId: "source",
            requestId: "restore",
          })
        ).toEqual({ restored: true, state: "idle" });
        expect(yield* fs.readDirectory(tmp)).toEqual([]);
        yield* fs.writeFileString(`${tmp}/after-restore`, "ready");
        expect(
          yield* fs.readFileString(
            `${fixture.root}/boxes/source/home/session.jsonl`
          )
        ).toBe(session);
        expect(
          yield* fs.readFileString(
            `${fixture.root}/boxes/source/work/result.txt`
          )
        ).toBe("changed by tool\n");
        yield* boxes.act({
          action: "suspend",
          peonId: "source",
          requestId: "sleep-again",
        });
        expect(yield* boxes.inspect("source")).toMatchObject({
          processes: 0,
          state: "suspended",
        });

        const woke = yield* Schema.decodeUnknownEffect(PromptResult)(
          yield* boxes.act({
            action: "prompt",
            peonId: "source",
            requestId: "mail:../../wake/..",
            text: "continue from memory",
          })
        );

        expect(woke.resumeMs).toBeGreaterThanOrEqual(0);
        yield* fs.writeFileString(`${tmp}/after-wake`, "ready");

        const requestFiles = yield* fs.readDirectory(
          `${fixture.root}/metadata/source/requests`
        );

        const wokeKey = yield* receiptKey("mail:../../wake/..");
        expect(requestFiles).toContain(wokeKey);
        expect(requestFiles).toContain(`${wokeKey}.json`);
        expect(
          requestFiles.every((name) => /^[0-9a-f]{64}(?:\.json)?$/u.test(name))
        ).toBe(true);
        expect(yield* boxes.inspect("source")).toMatchObject({
          processes: 1,
          state: "idle",
        });
        yield* fs.chmod(
          `${fixture.root}/boxes/source/home/.claude/projects`,
          0o700
        );

        const finalSnapshot = yield* Schema.decodeUnknownEffect(Snapshot)(
          (yield* boxes.act({
            action: "hibernate",
            peonId: "source",
            requestId: "final-snapshot",
          })).snapshot
        );

        const exported = yield* boxes.act({
          action: "export",
          peonId: "source",
          requestId: "export-history",
        });

        expect(
          yield* boxes.act({
            action: "destroy",
            peonId: "source",
            discardWorkspace: true,
            requestId: "delete",
          })
        ).toMatchObject({
          bytesFreed: finalSnapshot.bytes,
          exportReceipt: exported.exportReceipt,
          snapshotKept: false,
          state: "destroyed",
        });
        expect(yield* fs.exists(finalSnapshot.path)).toBe(false);
        expect(yield* boxes.inspect("source")).toMatchObject({
          bytes: { home: 0, work: 0 },
          processes: 0,
          state: "destroyed",
        });
        expect(yield* fs.exists(`${fixture.root}/snapshots/source`)).toBe(true);
        const commands = yield* fs.readFileString(`${fixture.root}/commands`);

        const creates = commands
          .split("\n")
          .filter((line) => line.startsWith("create "));

        expect(creates.length).toBeGreaterThan(0);

        const helpers = commands
          .split("\n")
          .filter(
            (line) => line.startsWith("run ") && line.includes("--cap-drop")
          );

        expect(helpers.length).toBeGreaterThan(0);
        expect(helpers.some((line) => line.includes("--user 65534:1000"))).toBe(
          true
        );

        for (const command of helpers.filter((line) =>
          line.includes("--user 0:1000")
        )) {
          expect(command).toContain(
            "--network none --read-only --cap-drop ALL --cap-add CHOWN"
          );
          expect(command).toContain(
            "--security-opt no-new-privileges --user 0:1000"
          );
          expect(command).not.toMatch(/DAC_OVERRIDE|DAC_READ_SEARCH|FOWNER/u);
        }

        for (const command of creates) {
          expect(command).toContain("--network mischief-peon-boxes");
          expect(command).toContain(" --init ");
          expect(command.match(/(?:^| )--restart(?:=| )[^ ]+/gu)).toEqual([
            " --restart no",
          ]);
          expect(
            command.match(/--mount type=bind,source=[^ ]+,target=[^ ]+/gu)
          ).toEqual([
            expect.stringMatching(/,target=\/work$/u),
            expect.stringMatching(/,target=\/home\/peon$/u),
            expect.stringMatching(/\/tmp,target=\/var\/tmp$/u),
          ]);
          expect(command).toContain(
            "--read-only --tmpfs /tmp:rw,nosuid,nodev,size=384m"
          );

          for (const value of [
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
            "CLAUDE_CONFIG_DIR=/home/peon/.claude",
            "CLAUDE_CODE_NO_MODEL_FALLBACK=1",
            "CLAUDE_CODE_DISABLE_FILE_MENTIONS=1",
          ]) {
            expect(command).toContain(`--env ${value}`);
          }
        }

        const turns = commands
          .split("\n")
          .filter((line) => line.includes('exec pi "$@"'));

        expect(turns.length).toBeGreaterThan(0);

        for (const turn of turns) {
          expect(turn).toContain("--env CLAUDE_CODE_DISABLE_FILE_MENTIONS=1 ");
        }

        expect(commands).toContain(
          "--cap-drop ALL --security-opt no-new-privileges --user 65534:1000"
        );
        expect(commands).toContain("--env CODEX_HOME=/home/peon/.codex");
        expect(commands).toContain(
          "--cgroup-parent mischief-peon-boxes.slice --read-only --tmpfs /tmp:rw,nosuid,nodev,size=384m --dns 1.1.1.1 --dns 9.9.9.9"
        );
        expect(commands).not.toContain("--no-");
        expect(commands).not.toContain("write then test");
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(ArchivePort.memory))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect("ownership failures retain capped, redacted helper stderr", () =>
  Effect.gen(function* helperFailure() {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* harness;
    yield* fs.writeFileString(
      `${fixture.root}/helper-error`,
      `cannot read directory '/box': Permission denied\nBearer fake-bearer token=fake-token password=fake-password https://user:fake-password@example.invalid ${"x".repeat(1024)}`
    );
    yield* Effect.gen(function* operation() {
      const boxes = yield* Boxes;

      const failure = yield* Effect.flip(
        boxes.create({
          peonId: "source",
          requestId: "create",
          template: fixture.template,
        })
      );

      expect(failure.status).toBe(503);
      expect(failure.message).toContain(
        "cannot read directory '/box': Permission denied"
      );
      expect(failure.message).toContain("[redacted]");
      expect(failure.message).not.toMatch(
        /fake-bearer|fake-token|fake-password|example\.invalid/u
      );
      expect(failure.message.length).toBeLessThan(800);
    }).pipe(
      Effect.provide(
        Boxes.layer(fixture.config).pipe(Layer.provide(ArchivePort.memory))
      ),
      Effect.provideService(Runner, fixture.runner)
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      boxRunnerLayer().pipe(
        Layer.provideMerge(
          Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
        )
      )
    )
  )
);

it.effect("a changed snapshot fails its sha check before restoration", () =>
  Effect.gen(function* snapshotTamper() {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* harness;
    yield* Effect.gen(function* operations() {
      const boxes = yield* Boxes;
      yield* boxes.create({
        peonId: "source",
        requestId: "create",
        template: fixture.template,
      });

      const hibernated = yield* boxes.act({
        action: "hibernate",
        peonId: "source",
        requestId: "hibernate",
      });

      const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(
        hibernated.snapshot
      );

      yield* fs.writeFileString(snapshot.path, "tampered bytes");

      const failure = yield* Effect.flip(
        boxes.act({ action: "resume", peonId: "source", requestId: "restore" })
      );

      expect(failure).toMatchObject({ status: 409 });
      expect(failure.message).toContain("sha256");
      expect(yield* fs.exists(`${fixture.root}/boxes/source`)).toBe(false);
    }).pipe(
      Effect.provide(
        Boxes.layer(fixture.config).pipe(Layer.provide(ArchivePort.memory))
      ),
      Effect.provideService(Runner, fixture.runner)
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      boxRunnerLayer().pipe(
        Layer.provideMerge(
          Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
        )
      )
    )
  )
);

it.effect(
  "an active prompt rejects a second prompt and clone without copying a changing session",
  () =>
    Effect.gen(function* contention() {
      const fixture = yield* harness;
      const baseRunner = fixture.runner;
      const entered = yield* Deferred.make<boolean>();
      const release = yield* Deferred.make<boolean>();
      const calls = yield* Ref.make(0);

      const slowRunner = Runner.of({
        run: (command) =>
          command.args.includes("pi")
            ? Deferred.succeed(entered, true).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Ref.update(calls, (count) => count + 1)),
                Effect.andThen(baseRunner.run(command))
              )
            : baseRunner.run(command),
      });

      yield* Effect.gen(function* operations() {
        const boxes = yield* Boxes;
        yield* boxes.create({
          peonId: "source",
          requestId: "create",
          template: fixture.template,
        });

        const prompt = yield* Effect.forkChild(
          boxes.act({
            action: "prompt",
            peonId: "source",
            requestId: "turn",
            text: "work",
          })
        );

        yield* Deferred.await(entered);

        const exporting = yield* Effect.flip(
          boxes.act({ action: "export", peonId: "source" })
        );

        expect(exporting.message).toContain("not stopped");
        expect(
          (yield* Effect.flip(
            boxes.act({
              action: "prompt",
              peonId: "source",
              requestId: "other-turn",
              text: "overlap",
            })
          )).status
        ).toBe(409);
        expect(
          (yield* Effect.flip(
            boxes.act({
              action: "clone",
              newPeonId: "copy",
              peonId: "source",
              requestId: "clone",
            })
          )).status
        ).toBe(409);
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(prompt);
        expect(yield* Ref.get(calls)).toBe(1);
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(ArchivePort.memory))
        ),
        Effect.provideService(Runner, slowRunner)
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect.prop(
  "box histories refuse cloning and lifecycle mutations while running",
  {
    events: Arbitrary.array(
      Arbitrary.schema(
        Schema.Literals([
          "PROMPT",
          "CLONE",
          "SUSPEND",
          "RESUME",
          "HIBERNATE",
          "EXPORT",
          "DESTROY",
          "DONE",
        ])
      ),
      { maxLength: 60 }
    ),
    states: Arbitrary.schema(State),
  },
  ({ states, events }) =>
    Effect.gen(function* history() {
      let state = states;

      for (const event of events) {
        if (state === "running" && event !== "DONE") {
          expect((yield* Effect.flip(nextState(state, event))).status).toBe(
            409
          );
        } else {
          const previous = state;
          state = yield* nextState(state, event).pipe(
            Effect.orElseSucceed(() => previous)
          );
        }
      }
    })
);

it.effect("a 33 MiB tool event does not consume the reply budget", () =>
  Effect.gen(function* largeStream() {
    const fixture = yield* harness;
    const fs = yield* FileSystem.FileSystem;

    yield* Effect.gen(function* prompt() {
      const boxes = yield* Boxes;
      yield* boxes.create({
        peonId: "source",
        requestId: "create",
        template: fixture.template,
      });

      const result = yield* boxes.act({
        peonId: "source",
        requestId: "large-turn",
        action: "prompt",
        text: "large event stream",
      });

      expect(result).toMatchObject({
        output: "verdict",
        toolCalls: ["inspect", "read"],
        usage: { input: 4, output: 3, total: 7 },
      });

      const log = `${fixture.root}/metadata/source/requests/${yield* receiptKey("large-turn")}/events.jsonl`;
      const info = yield* fs.stat(log);

      expect(Number(info.size)).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect((yield* fs.readFileString(log)).endsWith(`${piOutput}\n`)).toBe(
        true
      );

      const oversized = yield* Effect.flip(
        boxes.act({
          peonId: "source",
          requestId: "large-reply",
          action: "prompt",
          text: "large reply",
        })
      );

      expect(oversized).toBeInstanceOf(PromptFailed);
      expect(oversized.message).toContain(
        "reply exceeds the box result budget"
      );
    }).pipe(
      Effect.provide(
        Boxes.layer(fixture.config).pipe(Layer.provide(ArchivePort.memory))
      ),
      Effect.provideService(Runner, fixture.runner)
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      boxRunnerLayer().pipe(
        Layer.provideMerge(
          Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
        )
      )
    )
  )
);

it.effect(
  "real Pi Responses SDK parks the box on both a streamed SpendCap and HTTP 429, preserving the source Docker mapping",
  () =>
    Effect.gen(function* spendCapPrompt() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const ledger = yield* SpendLedger;
      const upstreamCalls = yield* Ref.make(0);
      const capFailure = refusal(spendMessage("daily"), 429);

      const upstream = HttpClient.make((request) =>
        Ref.update(upstreamCalls, (count) => count + 1).pipe(
          Effect.as(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                `data: ${JSON.stringify({ type: "response.completed", response: { usage: { total_tokens: 1200 } } })}\n\n`,
                { headers: { "content-type": "text/event-stream" } }
              )
            )
          )
        )
      );

      yield* HttpRouter.serve(fullProxyRoutes, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(
          FullProxy.layer({
            key: Redacted.make("fixture-model-bearer"),
            models: ["gpt-6.1-sol"],
            upstream: "http://provider.example.invalid",
            spend: Effect.fnUntraced(
              function* testBoxAdmission(_peer, bytes, requested) {
                const permit = yield* ledger.admit(
                  { imageKey: "browser", peonId: "spend-test" },
                  Math.ceil(bytes / 4),
                  requested
                );

                if (permit.status !== "metered") {
                  return yield* capFailure;
                }

                return {
                  outputTokens: permit.outputTokens,
                  record: (tokens, settled) =>
                    ledger
                      .record(spendReading(permit.receipt, tokens, settled))
                      .pipe(
                        Effect.flatMap(({ allowed }) =>
                          allowed ? Effect.void : Effect.fail(capFailure)
                        )
                      ),
                };
              }
            ),
          }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, upstream)))
        ),
        Layer.build
      );
      const client = yield* HttpClient.HttpClient;
      const endpoint = yield* client.preprocess(HttpClientRequest.get("/v1"));

      const model: Model<"openai-responses"> = {
        api: "openai-responses",
        baseUrl: endpoint.url,
        contextWindow: 500_000,
        cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
        id: "gpt-6.1-sol",
        input: ["text"],
        maxTokens: 128,
        name: "Fixture Responses",
        provider: "peon",
        reasoning: false,
      };

      const pi = Runner.of({
        run: Effect.fnUntraced(function* runPrompt(command) {
          if (
            command.input !== promptInput("capped model turn") ||
            command.consumeStdout === undefined
          ) {
            return yield* fixture.runner.run(command);
          }

          const events = openAIResponsesApi().streamSimple(
            model,
            normalizeContext({
              messages: [
                { content: command.input, role: "user", timestamp: 0 },
              ],
            }),
            { apiKey: "proxy", maxRetries: 0, maxTokens: 128 }
          );

          const assistant = yield* Effect.promise(events.result.bind(events));
          expect(assistant.stopReason).toBe("error");
          expect(assistant.errorMessage).toContain("SpendCap");
          yield* command
            .consumeStdout(
              Stream.make(
                new TextEncoder().encode(
                  `${JSON.stringify({ type: "message_end", message: assistant })}\n`
                )
              )
            )
            .pipe(
              Effect.catchTag("PlatformError", () =>
                Effect.fail(refusal("Could not persist the fixture Pi event."))
              )
            );

          return { exit: 1, stdout: "" };
        }),
      });

      yield* Effect.gen(function* managedBox() {
        const boxes = yield* Boxes;
        yield* boxes.create({
          peonId: "spend-test",
          requestId: "create",
          template: fixture.template,
        });
        yield* fs.writeFileString(
          `${fixture.root}/network-inventory`,
          JSON.stringify({
            endpoint: {
              Name: "mischief-peon-box-spend-test",
              IPv4Address: "172.30.212.7/24",
            },
          })
        );
        expect(yield* boxes.ownerAt("172.30.212.7")).toEqual({
          peonId: "spend-test",
          imageKey: "full",
        });
        expect((yield* Effect.flip(boxes.ownerAt("172.30.212.8"))).status).toBe(
          403
        );

        for (const requestId of ["stream-overage", "before-headers"]) {
          const prompt = boxes.act({
            action: "prompt",
            peonId: "spend-test",
            requestId,
            text: "capped model turn",
          });

          const failure = yield* Effect.flip(prompt);
          expect(failure).toBeInstanceOf(PromptFailed);
          expect(failure).toMatchObject({ status: 429, state: "suspended" });
          expect(failure.message).toContain("SpendCap");
          expect(yield* Effect.flip(prompt)).toMatchObject({
            status: 429,
            state: "suspended",
          });
        }

        expect(yield* Ref.get(upstreamCalls)).toBe(1);
        expect(yield* boxes.inspect("spend-test")).toMatchObject({
          processes: 0,
          state: "suspended",
        });
        expect(
          yield* boxes.act({
            action: "prompt",
            peonId: "spend-test",
            requestId: "fresh",
            text: "continue",
          })
        ).toMatchObject({ output: "verdict" });
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(ArchivePort.memory))
        ),
        Effect.provideService(Runner, pi)
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          SpendLedger.layer(
            ":memory:",
            { browser: { dailyTokens: 1000, ratePerMin: 20 } },
            () => Effect.void
          ),
          NodeHttpServer.layerTest,
          boxRunnerLayer().pipe(
            Layer.provideMerge(
              Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
            )
          )
        )
      )
    )
);

it.live(
  "owner hits survive a Docker stall, but a manager destroy and launch cannot inherit them",
  () =>
    Effect.gen(function* ownerLifecycle() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const stalled = yield* Ref.make(false);

      const runner = Runner.of({
        run: (command) =>
          command.executable === "docker" && command.args[0] === "network"
            ? Ref.get(stalled).pipe(
                Effect.flatMap((blocked) =>
                  blocked ? Effect.never : fixture.runner.run(command)
                )
              )
            : fixture.runner.run(command),
      });

      const inventory = (containerId: string, peonId: string) =>
        fs.writeFileString(
          `${fixture.root}/browser-network-inventory`,
          JSON.stringify({
            [containerId]: {
              Name: `mischief-peon-box-${peonId}`,
              IPv4Address: "172.30.213.12/24",
            },
          })
        );

      yield* Effect.gen(function* rotateOwner() {
        const boxes = yield* Boxes;

        const launch = (peonId: string) =>
          boxes.create({
            peonId,
            requestId: "create",
            template: {
              ...fixture.template,
              browser: { hosts: ["qa.example.test"] },
              imageKey: "browser",
            },
          });

        yield* launch("old-owner");
        yield* inventory("container-before", "old-owner");
        expect(yield* boxes.ownerAt("172.30.213.12")).toEqual({
          imageKey: "browser",
          peonId: "old-owner",
        });

        for (const peer of [
          "172.30.213.1",
          "172.30.212.1",
          "172.30.211.12",
          "192.0.2.12",
        ]) {
          expect((yield* Effect.flip(boxes.ownerAt(peer))).status).toBe(403);
        }

        yield* Ref.set(stalled, true);
        expect(
          yield* boxes
            .ownerAt("::ffff:172.30.213.12")
            .pipe(Effect.timeout("1 second"))
        ).toMatchObject({ peonId: "old-owner" });
        yield* Ref.set(stalled, false);

        yield* boxes.act({ action: "export", peonId: "old-owner" });
        yield* boxes.act({
          action: "destroy",
          peonId: "old-owner",
          requestId: "destroy",
          discardWorkspace: true,
        });
        yield* launch("new-owner");
        yield* inventory("container-after", "new-owner");
        expect(yield* boxes.ownerAt("172.30.213.12")).toMatchObject({
          peonId: "new-owner",
        });
      }).pipe(
        Effect.provide(
          Boxes.layer({
            ...fixture.config,
            browserImage: `example/browser@sha256:${"b".repeat(64)}`,
          }).pipe(
            Layer.provide(
              Layer.merge(ArchivePort.memory, Layer.succeed(Runner, runner))
            )
          )
        )
      );
    }).pipe(
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

const boxServer = (
  fixture: { readonly config: BoxConfig },
  runner: typeof Runner.Service,
  signedLink: boolean,
  actSettled: Effect.Effect<unknown> = Effect.void,
  available?: Effect.Effect<number, string>
) =>
  startServer(
    HttpRouter.serve(boxRoutes(controlKey, signedLink), serverOptions).pipe(
      Layer.provide(
        Layer.effect(
          Boxes,
          Boxes.pipe(
            Effect.map((boxes) =>
              Boxes.of({
                ...boxes,
                act: (input) =>
                  boxes.act(input).pipe(Effect.ensuring(actSettled)),
              })
            )
          )
        ).pipe(
          Layer.provide(Boxes.layer(fixture.config, available)),
          Layer.provide(ArchivePort.memory)
        )
      ),
      Layer.provide(Layer.succeed(Runner, runner))
    )
  );

const liveBoxTest = Layer.mergeAll(
  boxRunnerLayer().pipe(
    Layer.provideMerge(Layer.merge(NodeServices.layer, Digest.layerWebCrypto))
  ),
  FetchHttpClient.layer
);

it.effect.each([
  "suspend",
  "prompt",
  "hibernate",
  "destroying",
  "removed",
] as const)(
  "an open bundle read yields to %s and checks the resulting state",
  (change) =>
    Effect.gen(function* bundleRace() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const readStarted = yield* Deferred.make<undefined>();
      const releaseRead = yield* Deferred.make<undefined>();
      const promptStarted = yield* Deferred.make<undefined, string>();
      const releasePrompt = yield* Deferred.make<undefined>();
      const peonId = "bundle-race";

      const slowRead = (directory: string) =>
        readPacketBundle(directory).pipe(
          Effect.tap(() => Deferred.succeed(readStarted, undefined)),
          Effect.tap(() => Deferred.await(releaseRead))
        );

      const runner = Runner.of({
        run: (command) =>
          command.args.includes("pi")
            ? Deferred.succeed(promptStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releasePrompt)),
                Effect.andThen(fixture.runner.run(command))
              )
            : fixture.runner.run(command),
      });

      const boxes = yield* Boxes.pipe(
        Effect.provide(
          Boxes.layer(fixture.config, undefined, slowRead).pipe(
            Layer.provide(ArchivePort.memory),
            Layer.provide(Layer.succeed(Runner, runner))
          )
        )
      );

      yield* boxes.create({
        peonId,
        requestId: "create",
        template: fixture.template,
      });
      yield* fs.writeFileString(
        `${fixture.config.root}/${peonId}/home/packet.bundle`,
        "done"
      );
      const metadata = `${fixture.config.metadata}/${peonId}/box.json`;
      const read = yield* Effect.forkChild(boxes.readBundle(peonId));
      yield* Deferred.await(readStarted);

      if (change === "suspend") {
        const suspended = yield* boxes.act({
          peonId,
          action: "suspend",
          requestId: "sleep",
        });

        expect(suspended.state).toBe("suspended");
        yield* Deferred.succeed(releaseRead, undefined);
        expect((yield* Fiber.join(read)).bytes).toBe("ZG9uZQ==");

        return;
      }

      if (change === "prompt") {
        const prompt = yield* Effect.forkChild(
          boxes
            .act({ peonId, action: "prompt", text: "work", requestId: "turn" })
            .pipe(
              Effect.tapError((failure) =>
                Deferred.fail(promptStarted, failure.message)
              )
            )
        );

        yield* Deferred.await(promptStarted);
        yield* Deferred.succeed(releaseRead, undefined);
        expect(yield* Effect.flip(Fiber.join(read))).toMatchObject({
          code: "BundleBoxRunning",
        });
        expect(yield* Effect.flip(boxes.readBundle(peonId))).toMatchObject({
          code: "BundleBoxRunning",
        });
        yield* Deferred.succeed(releasePrompt, undefined);
        yield* Fiber.join(prompt);
        expect((yield* boxes.inspect(peonId)).state).toBe("idle");

        return;
      }

      if (change === "removed") {
        yield* fs.remove(metadata);
      } else {
        const stored = yield* Schema.decodeEffect(
          Schema.fromJsonString(Metadata)
        )(yield* fs.readFileString(metadata));

        const transition =
          change === "hibernate"
            ? { state: "hibernated" }
            : {
                destroying: {
                  abandoned: [],
                  ignored: 0,
                  bytesFreed: 0,
                  disposition: "discard",
                  requestId: "destroy",
                  receiptId: "receipt",
                  retainSnapshot: false,
                  snapshotWorkSuperseded: false,
                  snapshotBytes: 0,
                },
              };

        yield* fs.writeFileString(
          metadata,
          JSON.stringify({ ...stored, ...transition })
        );
      }

      yield* Deferred.succeed(releaseRead, undefined);
      expect(yield* Effect.flip(Fiber.join(read))).toMatchObject({
        code:
          change === "hibernate"
            ? "BundleBoxHibernated"
            : "BundleBoxUnavailable",
      });
    }).pipe(Effect.scoped, Effect.provide(liveBoxTest))
);

it.live(
  "readPeonBundle carries exactly 5 MiB through workerd and signed ingress without changing bedtime",
  () =>
    Effect.gen(function* bundleRoundTrip() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const manager = yield* boxServer(fixture, fixture.runner, true);

      const { boot, control } = yield* linkFixture(
        manager,
        `${fixture.root}/link.sqlite`
      );

      const other = yield* freshCaller("another-owner");
      const inspector = yield* freshCaller("inspector");
      const ungranted = yield* freshCaller("ungranted");

      const world = yield* prepare(
        200,
        [other, inspector, ungranted],
        undefined,
        {
          signedBox: {
            port: yield* boot,
            url: control.link.url,
            signer: control.link.signer,
            reader: other.did,
          },
          peonReaders: [inspector.did],
        }
      );

      yield* startWorkerd(world);
      const peonId = "bundle-test";

      const spawn = yield* postPeon(world, "spawnPeon", {
        peonId,
        template: "full",
        overrides: { workspace: fixture.template.workspace },
      });

      expect(spawn.status, JSON.stringify(spawn.body)).toBe(200);
      const read = () => postPeon(world, "readPeonBundle", { peonId });

      for (const caller of [ungranted, inspector]) {
        expect(
          (yield* postPeon(world, "readPeonBundle", { peonId }, caller)).status
        ).toBe(403);
      }

      const foreign = yield* postPeon(
        world,
        "readPeonBundle",
        { peonId },
        other
      );

      expect(
        (yield* Schema.decodeUnknownEffect(PeonRefused)(foreign.body)).reason
      ).toContain("foreign");
      expect(
        (yield* postPeon(world, "readPeonBundle", { peonId: "../bad" })).status
      ).toBe(400);
      const packet = `${fixture.config.root}/${peonId}/home/packet.bundle`;
      const metadata = `${fixture.config.metadata}/${peonId}/box.json`;

      const report = () =>
        postPeon(world, "inspectPeon", { peonId }).pipe(
          Effect.flatMap(({ body }) =>
            Schema.decodeUnknownEffect(PeonReport)(body)
          )
        );

      const original = yield* fs.readFileString(metadata);
      const contents = "0123456789abcdef".repeat(327_680);
      yield* fs.writeFileString(packet, contents);
      const before = yield* report();

      const begin = yield* Clock.currentTimeMillis;
      const result = yield* read();
      const elapsed = (yield* Clock.currentTimeMillis) - begin;
      yield* Effect.log(`5 MiB signed bundle round trip: ${elapsed} ms`);
      expect(
        result.status,
        result.status === 200 ? "" : JSON.stringify(result.body)
      ).toBe(200);

      const receipt = yield* Schema.decodeUnknownEffect(PeonBundle)(
        result.body
      );

      expect(receipt.size).toBe(contents.length);
      expect(receipt.sha256).toBe(sha256(contents));
      expect(Buffer.from(receipt.bytes, "base64").toString() === contents).toBe(
        true
      );
      expect(yield* fs.readFileString(metadata)).toBe(original);
      expect(yield* report()).toMatchObject({
        state: before.state,
        updatedAt: before.updatedAt,
        pending: null,
      });

      const failure = () =>
        read().pipe(
          Effect.flatMap(({ body }) =>
            Schema.decodeUnknownEffect(PeonRefused)(body)
          )
        );

      yield* fs.writeFileString(packet, `${contents}!`);
      const oversized = yield* failure();
      expect(oversized.reason).toContain("5242881 bytes");
      expect(oversized.bundleSize).toBe(5_242_881);
      yield* fs.remove(packet);
      expect((yield* failure()).bundleCode).toBe("BundleMissing");

      const stored = yield* Schema.decodeEffect(
        Schema.fromJsonString(Metadata)
      )(original);

      for (const state of ["running", "hibernated"] as const) {
        const changed = JSON.stringify({ ...stored, state });
        yield* fs.writeFileString(metadata, changed);
        expect((yield* failure()).bundleCode).toBe(
          state === "running" ? "BundleBoxRunning" : "BundleBoxHibernated"
        );
        expect(yield* fs.readFileString(metadata)).toBe(changed);
      }

      yield* fs.writeFileString(metadata, original);
      yield* fs.writeFileString(packet, "done");
      expect((yield* postPeon(world, "suspendPeon", { peonId })).status).toBe(
        200
      );
      const suspended = yield* fs.readFileString(metadata);
      expect((yield* read()).body).toEqual({
        bytes: "ZG9uZQ==",
        sha256: sha256("done"),
        size: 4,
      });
      expect(yield* fs.readFileString(metadata)).toBe(suspended);
      yield* fs.remove(metadata);
      expect((yield* failure()).bundleCode).toBe("BundleBoxMissing");
    }).pipe(Effect.provide(liveBoxTest), Effect.scoped),
  30_000
);

it.effect(
  "a restarted signed ingress refuses nonce replay and cross-box ID reuse but returns the exact committed receipt",
  () =>
    Effect.gen(function* restartLedger() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const manager = yield* boxServer(fixture, fixture.runner, true);
      const file = `${fixture.root}/box-link.sqlite`;
      const { boot, control } = yield* linkFixture(manager, file);
      const target = "/v1/boxes";

      const input = {
        peonId: "restart-box",
        requestId: "restart-create",
        template: fixture.template,
      };

      const original = yield* signed(
        control.link,
        target,
        input,
        input.requestId
      );

      const receipt = yield* Effect.scoped(
        Effect.gen(function* firstIngress() {
          const committed = yield* send(yield* boot, original).pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk)
          );

          return yield* committed.text;
        })
      );

      const commands = yield* fs.readFileString(`${fixture.root}/commands`);

      const port = yield* boot;
      const replay = yield* send(port, original);
      expect(replay.status).toBe(409);
      expect(yield* replay.text).toContain("reused a nonce");

      const changed = yield* signed(
        control.link,
        target,
        { ...input, peonId: "different-box" },
        input.requestId
      );

      const conflict = yield* send(port, changed);
      expect(conflict.status).toBe(409);
      expect(yield* conflict.text).toContain(
        "already bound to different request bytes"
      );
      const retry = yield* signed(control.link, target, input, input.requestId);
      expect(retry.headers.authorization).not.toBe(
        original.headers.authorization
      );

      const redrive = yield* send(port, retry).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk)
      );

      expect(yield* redrive.text).toBe(receipt);
      expect(yield* fs.readFileString(`${fixture.root}/commands`)).toBe(
        commands
      );
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "real manager replays a signed prompt receipt after a lost reply without running or charging twice",
  () =>
    Effect.gen(function* lostReceipt() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const ledger = yield* SpendLedger;
      const owner = { imageKey: "full", peonId: "wan-box" } as const;
      const prompt = "lost-reply prompt";
      const calls = yield* Ref.make(0);

      const runner = Runner.of({
        run: Effect.fnUntraced(function* runWithMeter(command) {
          if (
            command.input === promptInput(prompt) &&
            command.consumeStdout !== undefined
          ) {
            yield* Ref.update(calls, (count) => count + 1);
            const permit = yield* ledger.admit(owner, 10, 30);

            if (permit.status !== "metered") {
              return yield* refusal(
                "Expected fixture admission on the real spend ledger.",
                429
              );
            }

            yield* ledger.record(spendReading(permit.receipt, 27, true));
          }

          return yield* fixture.runner.run(command);
        }),
      });

      const manager = yield* boxServer(fixture, runner, true);

      const { boot, control } = yield* linkFixture(
        manager,
        `${fixture.root}/link.sqlite`
      );

      const port = yield* boot;

      const create = yield* signed(
        control.link,
        "/v1/boxes",
        {
          peonId: owner.peonId,
          requestId: "create",
          template: fixture.template,
        },
        "create"
      );

      yield* send(port, create).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk)
      );
      const path = `/v1/boxes/${owner.peonId}/prompt`;
      const input = { requestId: "wan-prompt", text: prompt };
      const first = yield* signed(control.link, path, input, input.requestId);

      const firstReply = yield* Deferred.make<number>();

      const dropReply = loseReply(port, (status) => {
        Deferred.doneUnsafe(firstReply, Effect.succeed(status));
      });

      const noReply = yield* send(port, first).pipe(
        Effect.provideService(FetchHttpClient.Fetch, dropReply),
        Effect.flip
      );

      expect(noReply.message).toContain("Transport error");
      expect(yield* Deferred.isDone(firstReply)).toBe(true);
      expect(yield* Deferred.await(firstReply)).toBe(200);

      const fromDisk = yield* fs.readFileString(
        `${fixture.config.metadata}/${owner.peonId}/requests/${yield* receiptKey(input.requestId)}.json`
      );

      const stored = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({ result: PromptResult, requestId: Schema.String })
        )
      )(fromDisk);

      const retry = yield* signed(control.link, path, input, input.requestId);
      expect(retry.headers.authorization).not.toBe(first.headers.authorization);
      const reply = yield* send(port, retry);
      expect(reply.status).toBe(200);
      expect(yield* reply.json).toEqual(stored.result);
      expect(stored.result.output).toBe("verdict");
      expect(yield* Ref.get(calls)).toBe(1);
      expect(yield* ledger.admit(owner, 1, 13)).toEqual({
        status: "denied",
        reason: "daily",
      });
      expect(yield* ledger.admit(owner, 1, 12)).toMatchObject({
        status: "metered",
        outputTokens: 12,
      });

      const begun = { requestId: "begun", text: "reconcile" };
      yield* fs.writeFileString(
        `${fixture.config.metadata}/${owner.peonId}/requests/${yield* receiptKey(begun.requestId)}.json`,
        JSON.stringify({ requestId: begun.requestId })
      );

      const held = yield* send(
        port,
        yield* signed(control.link, path, begun, begun.requestId)
      );

      expect(held.status).toBe(409);
      expect(held.headers["x-mischief-box-operation-held"]).toBe("true");
      const legacy = yield* boxServer(fixture, runner, false);

      const legacyRequest = HttpClientRequest.post(path).pipe(
        HttpClientRequest.setHeader(
          "authorization",
          `Bearer ${Redacted.value(controlKey)}`
        ),
        HttpClientRequest.bodyText(JSON.stringify(begun), "application/json")
      );

      const unmarked = yield* send(legacy, legacyRequest, path);
      expect(unmarked.status).toBe(409);
      expect(unmarked.headers["x-mischief-box-operation-held"]).toBeUndefined();
      expect(yield* unmarked.text).toBe(yield* held.text);
      expect(yield* Ref.get(calls)).toBe(1);
    }).pipe(
      Effect.provide(
        Layer.merge(
          liveBoxTest,
          SpendLedger.layer(
            ":memory:",
            {
              browser: { dailyTokens: 40, ratePerMin: 10 },
              full: { dailyTokens: 40, ratePerMin: 10 },
            },
            () => Effect.void
          )
        )
      )
    )
);

for (const loseExportReply of [false, true]) {
  it.effect(
    `signed destroy exports to verified custody, then replays the same tombstone ${loseExportReply ? "after a lost export reply" : "without reply loss"}`,
    () =>
      Effect.gen(function* signedDestroy() {
        const fixture = yield* custodyFixture;
        const fs = yield* FileSystem.FileSystem;

        const manager = yield* startServer(
          HttpRouter.serve(boxRoutes(controlKey, true), serverOptions).pipe(
            Layer.provide(
              Boxes.layer(fixture.config).pipe(Layer.provide(fixture.disk))
            ),
            Layer.provide(Layer.succeed(Runner, fixture.runner))
          )
        );

        const { boot, control } = yield* linkFixture(
          manager,
          `${fixture.root}/box-link.sqlite`
        );

        const port = yield* boot;
        const peonId = "signed-custody";

        const input = {
          requestId: "destroy-intent",
          discardWorkspace: true,
        } as const;

        const target = `/v1/boxes/${peonId}`;
        const exportTarget = `${target}/export`;

        const exportId = yield* hashPeonText(
          JSON.stringify([peonId, "custody-export", input.requestId])
        );

        yield* send(
          port,
          yield* signed(
            control.link,
            "/v1/boxes",
            {
              peonId,
              requestId: "create",
              template: fixture.template,
            },
            "create"
          )
        ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
        yield* send(
          port,
          yield* signed(
            control.link,
            `${target}/prompt`,
            {
              requestId: "turn",
              text: "custody proof",
            },
            "turn"
          )
        ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));

        const exported = yield* Deferred.make<string>();
        let releaseReplica: (() => void) | undefined;

        // oxlint-disable promise/avoid-new -- The Fetch boundary needs a Promise gate.
        // @effect-diagnostics-next-line newPromise:off -- Gate the fake Fetch reply until the Effect test has copied the replica.
        const replicaReady = new Promise<undefined>((resolve) => {
          releaseReplica = () => {
            resolve(undefined);
          };
        });
        // oxlint-enable promise/avoid-new

        const traffic: {
          readonly method: string;
          readonly path: string;
          readonly id: string;
          readonly bytes: string;
          readonly status: number;
          readonly response: string;
        }[] = [];

        // @effect-diagnostics-next-line asyncFunction:off -- Observe actual signed requests and gate the reply at the Fetch boundary until the fixture replica is ready.
        const transport: typeof fetch = async (requestInput, init) => {
          const request = new Request(requestInput, init);
          const path = new URL(request.url).pathname;
          const bytes = await request.text();

          const id = new TextDecoder().decode(
            unbase64url(request.headers.get("x-mischief-box-operation") ?? "")
          );

          // @effect-diagnostics-next-line asyncFunction:off -- The loopback callback captures the real manager response before the Worker receives it.
          return await loopbackFetch(port, async (reply) => {
            const response = await reply.clone().text();
            traffic.push({
              method: request.method,
              path,
              id,
              bytes,
              status: reply.status,
              response,
            });

            if (path !== exportTarget || !reply.ok) {
              return reply;
            }

            Deferred.doneUnsafe(exported, Effect.succeed(response));

            if (loseExportReply) {
              await reply.body?.cancel();
              throw new TypeError("Fixture WAN lost the custody export reply");
            }

            await replicaReady;

            return reply;
          })(requestInput, init);
        };

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releaseReplica?.();
          })
        );

        const destroy = peonBox(control.link)
          .call(peonId, "destroy", input, Tombstone)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, transport));

        const replicate = (receiptJson: string) =>
          Effect.gen(function* replicateExport() {
            const { exportReceipt } = yield* Schema.decodeEffect(
              Schema.fromJsonString(Export)
            )(receiptJson);

            expect(exportReceipt.replicaState).toBe("pending");
            yield* fixture.replicate(exportReceipt.id);

            return exportReceipt.id;
          });

        const [tombstone, archiveId] = yield* Effect.gen(
          function* finishDestroy() {
            if (loseExportReply) {
              const lost = yield* destroy.pipe(Effect.flip);
              expect(lost).toMatchObject({ linkFailure: "lost" });
              const waiting = yield* destroy.pipe(Effect.flip);
              expect(waiting).toMatchObject({
                code: "ReplicaPending",
                httpStatus: 409,
              });
              expect(yield* fs.exists(`${fixture.config.root}/${peonId}`)).toBe(
                true
              );
              const id = yield* replicate(yield* Deferred.await(exported));

              return [yield* destroy, id] as const;
            }

            const finishing = yield* destroy.pipe(Effect.forkScoped);

            const receiptJson = yield* Effect.raceFirst(
              Deferred.await(exported),
              Fiber.join(finishing).pipe(
                Effect.andThen(
                  Effect.die(
                    "Destroy finished before returning a custody export"
                  )
                )
              )
            );

            const id = yield* replicate(receiptJson);
            releaseReplica?.();

            return [yield* Fiber.join(finishing), id] as const;
          }
        );

        expect(tombstone.exportReceipt).toMatchObject({
          id: archiveId,
          replicaState: "verified",
        });
        expect(yield* fs.exists(`${fixture.config.root}/${peonId}`)).toBe(
          false
        );

        const stored = yield* fs
          .readFileString(`${fixture.config.metadata}/${peonId}/box.json`)
          .pipe(
            Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Metadata)))
          );

        expect(tombstone).toEqual(stored.tombstone);
        const commands = yield* fs.readFileString(`${fixture.root}/commands`);
        expect(
          commands
            .split("\n")
            .filter((line) => line === `rm --force mischief-peon-box-${peonId}`)
        ).toHaveLength(1);
        expect(yield* destroy).toEqual(tombstone);
        expect(yield* fs.readFileString(`${fixture.root}/commands`)).toBe(
          commands
        );

        const deleteCall = {
          method: "DELETE",
          path: target,
          id: input.requestId,
          bytes: JSON.stringify(input),
        };

        const custodyCall = {
          method: "POST",
          path: exportTarget,
          id: exportId,
          bytes: JSON.stringify({ requestId: exportId }),
          status: 200,
        };

        expect(traffic.map(({ response: _response, ...call }) => call)).toEqual(
          [
            { ...deleteCall, status: 409 },
            custodyCall,
            ...(loseExportReply ? [{ ...deleteCall, status: 409 }] : []),
            { ...deleteCall, status: 200 },
            { ...deleteCall, status: 200 },
          ]
        );

        const RefusalCode = Schema.fromJsonString(
          Schema.Struct({ error: Schema.Struct({ code: Schema.String }) })
        );

        const refusalCodes = traffic.flatMap(({ status, response }) =>
          status === 409
            ? [Schema.decodeSync(RefusalCode)(response).error.code]
            : []
        );

        expect(refusalCodes).toEqual(
          loseExportReply
            ? ["ReceiptMismatch", "ReplicaPending"]
            : ["ReceiptMismatch"]
        );
      }).pipe(Effect.provide(liveBoxTest))
  );
}

const workerHost = Effect.fnUntraced(function* workerHost(
  link: Parameters<typeof peonBox>[0]
) {
  const store = yield* Ref.make<{
    readonly value?: PeonStoredValue;
    readonly alarm: number | null;
  }>({ alarm: null });

  const receipts = new Map<string, typeof PeonRequestReceipt.Type>();

  const host = () =>
    peonHost({
      storage: {
        load: Ref.get(store).pipe(Effect.map(({ value }) => value)),
        commit: (value, alarm, completed) =>
          Ref.set(store, { value, alarm }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (completed !== undefined) {
                  receipts.set(completed.requestId, completed.value);
                }
              })
            )
          ),
        receipt: (id) => Effect.sync(() => receipts.get(id)),
      },
      box: peonBox(link),
      guardMs: 1000,
      publish: () => Effect.void,
      reply: () => Effect.void,
      reserveClone: () => Effect.die("Unexpected clone reservation"),
      clone: () => Effect.die("Unexpected clone"),
    });

  return { host, stored: Ref.get(store) };
});

const PromptSignature = Schema.fromJsonString(Claims);

it.effect(
  "mail that starts with a slash reaches Pi in the box as text under a fixed first line",
  () =>
    Effect.gen(function* slashMail() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const peonId = "slash-mail-box";
      const owner = "did:web:owner.test.invalid";
      const body = "/config autoCompact=false";
      const manager = yield* boxServer(fixture, fixture.runner, true);

      const { boot, control } = yield* linkFixture(
        manager,
        `${fixture.root}/box-link.sqlite`
      );

      const port = yield* boot;
      const { host } = yield* workerHost(control.link);

      const entry = {
        owner,
        peonId,
        state: "spawned",
        template: { name: "full", version: 1 },
        updatedAt: 0,
      } as const;

      yield* Effect.gen(function* deliver() {
        yield* host().initialize(
          entry,
          { ...fullPeonTemplate, workspace: fixture.template.workspace },
          false
        );

        const address = yield* Effect.fromOption(
          resolvePeonAddress(`peon:${peonId}`, body)
        );

        yield* host().command("prompt", "slash-mail", "PROMPT", {
          defer: true,
          mail: true,
          sender: owner,
          text: address.text,
        });
        yield* host().idle("alarm");
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, loopbackFetch(port))
      );

      expect(
        yield* fs.readFileString(
          `${fixture.config.root}/${peonId}/home/session.jsonl`
        )
      ).toBe(`${piHeader}\nMessage:\n${body}\n`);
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "the Worker redrives an unacknowledged held reply once, then parks without another box effect",
  () =>
    Effect.gen(function* lostHeldReply() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const peonId = "held-wan-box";
      const requestId = "lost-held";
      const text = "prompt interrupted before commit";
      const effects = yield* Ref.make(0);

      const runner = Runner.of({
        run: (command) =>
          command.input === promptInput(text) &&
          command.consumeStdout !== undefined
            ? fixture.runner.run(command).pipe(
                Effect.tap(() => Ref.update(effects, (count) => count + 1)),
                Effect.andThen(
                  Effect.die(
                    "Fixture manager crash after prompt execution and before receipt commit"
                  )
                )
              )
            : fixture.runner.run(command),
      });

      const manager = yield* boxServer(fixture, runner, true);

      const { boot, control } = yield* linkFixture(
        manager,
        `${fixture.root}/box-link.sqlite`
      );

      const port = yield* boot;
      const { host, stored } = yield* workerHost(control.link);
      yield* host()
        .initialize(
          {
            owner: "did:web:owner.test.invalid",
            peonId,
            state: "spawned",
            template: { name: "full", version: 1 },
            updatedAt: 0,
          },
          { ...fullPeonTemplate, workspace: fixture.template.workspace },
          false
        )
        .pipe(
          Effect.provideService(FetchHttpClient.Fetch, loopbackFetch(port))
        );

      const prompt = (defer = false) =>
        host().command("prompt", requestId, "PROMPT", { text, defer });

      yield* prompt(true);
      const id = (yield* stored).value?.pending?.boxRequestId;

      if (id === undefined) {
        return yield* Effect.die(
          "Expected a persisted box request ID before dispatch"
        );
      }

      const target = `/v1/boxes/${peonId}/prompt`;

      const begun = yield* send(
        port,
        yield* signed(control.link, target, { requestId: id, text }, id)
      );

      expect(begun.status).toBe(500);
      yield* begun.text;
      const receiptFile = `${fixture.config.metadata}/${peonId}/requests/${yield* receiptKey(id)}.json`;
      expect(yield* fs.readFileString(receiptFile)).toBe(
        JSON.stringify({ requestId: id })
      );
      expect(yield* Ref.get(effects)).toBe(1);

      const requests: { readonly id: string | null; readonly token: string }[] =
        [];

      const answers: {
        readonly status: number;
        readonly held: string | null;
      }[] = [];

      // @effect-diagnostics-next-line asyncFunction:off -- Inspect and drop a reply at the fixture Fetch boundary.
      const transport: typeof fetch = async (input, init) => {
        const request = new Request(input, init);

        if (new URL(request.url).pathname !== target) {
          return await loopbackFetch(port)(input, init);
        }

        requests.push({
          id: request.headers.get("x-mischief-box-operation"),
          token: request.headers.get("authorization")?.split(".")[1] ?? "",
        });

        // @effect-diagnostics-next-line asyncFunction:off -- The first held response vanishes before the Worker can acknowledge it.
        return await loopbackFetch(port, async (reply) => {
          answers.push({
            status: reply.status,
            held: reply.headers.get("x-mischief-box-operation-held"),
          });

          if (answers.length === 1) {
            await reply.body?.cancel();
            throw new TypeError("Fixture WAN lost the held reply");
          }

          return reply;
        })(input, init);
      };

      yield* Effect.gen(function* driveHeld() {
        const lost = yield* prompt();
        expect(lost.pending?.requestId).toBe(requestId);
        expect((yield* stored).value?.pending?.linkWait?._tag).toBe("lost");
        expect((yield* stored).alarm).toBe(
          (yield* Clock.currentTimeMillis) + 1000
        );
        yield* TestClock.adjust("1 second");
        const held = yield* host().idle("alarm");
        expect(held.pending?.requestId).toBe(requestId);
        expect((yield* stored).value?.pending?.linkWait?._tag).toBe("held");
        expect((yield* stored).alarm).toBeNull();
        yield* TestClock.adjust("12 minutes");
        expect(yield* host().idle("alarm")).toEqual(held);
        expect(yield* prompt()).toEqual(held);
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, transport));
      expect(answers).toEqual([
        { status: 409, held: "true" },
        { status: 409, held: "true" },
      ]);
      const encodedId = base64url(new TextEncoder().encode(id));
      expect(requests.map((request) => request.id)).toEqual([
        encodedId,
        encodedId,
      ]);

      const nonces = yield* Effect.all(
        requests.map(({ token }) =>
          Schema.decodeEffect(PromptSignature)(
            new TextDecoder().decode(unbase64url(token))
          ).pipe(Effect.map(({ jti }) => jti))
        )
      );

      expect(new Set(nonces).size).toBe(2);
      expect(yield* Ref.get(effects)).toBe(1);
      expect(yield* fs.readFileString(receiptFile)).toBe(
        JSON.stringify({ requestId: id })
      );

      return yield* Effect.void;
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "a tail caller reconnects from its last acknowledged page past an oversized record",
  () =>
    Effect.gen(function* tailReconnect() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const manager = yield* boxServer(fixture, fixture.runner, true);

      const { boot, control } = yield* linkFixture(
        manager,
        `${fixture.root}/link.sqlite`
      );

      const port = yield* boot;
      const peonId = "wan-tail";

      const create = yield* signed(
        control.link,
        "/v1/boxes",
        {
          peonId,
          requestId: "create",
          template: fixture.template,
        },
        "create"
      );

      yield* send(port, create).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk)
      );
      const file = `${fixture.config.root}/${peonId}/home/session.jsonl`;
      const initial = `${piHeader}\n`;
      yield* fs.writeFileString(file, initial);

      const env = {
        MISCHIEF_BOX_LINK: "signed",
        MISCHIEF_BOX_URL: control.link.url,
        MISCHIEF_BOX_LINK_SIGNER: control.link.signer,
      };

      const readPage = (sinceId?: string, transport = loopbackFetch(port)) =>
        fetchPeonTail(
          env,
          sinceId === undefined
            ? { peonId, entries: 1 }
            : { peonId, entries: 1, sinceId }
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, transport));

      const offset = Buffer.byteLength(initial);
      const firstPage = yield* readPage();

      const acknowledged =
        firstPage.status === "tail" ? firstPage.entries[0]?.id : undefined;

      if (acknowledged === undefined) {
        return yield* Effect.die("Expected the signed caller's initial cursor");
      }

      expect(acknowledged).toMatch(new RegExp(`^b${offset}\\.`, "u"));
      const identity = acknowledged.slice(acknowledged.indexOf("."));
      expect(firstPage).toEqual({
        entries: [{ bytes: offset - 1, id: acknowledged, type: "session" }],
        status: "tail",
        truncated: false,
      });

      const huge = JSON.stringify({
        type: "message",
        message: { role: "assistant", content: "x".repeat(2 * 1024 * 1024) },
      });

      const after = JSON.stringify({
        type: "message",
        message: { role: "assistant", content: "after 🐀" },
      });

      yield* fs.writeFileString(file, `${initial}${huge}\n${after}\n`);
      const unacknowledged = yield* Deferred.make<number>();

      const disconnecting = loseReply(port, (status) => {
        Deferred.doneUnsafe(unacknowledged, Effect.succeed(status));
      });

      const inFlight = yield* readPage(acknowledged, disconnecting).pipe(
        Effect.forkScoped
      );

      expect(yield* Deferred.await(unacknowledged)).toBe(200);
      yield* Fiber.interrupt(inFlight);
      const hugeEnd = offset + Buffer.byteLength(huge) + 1;
      const next = `b${hugeEnd}${identity}`;
      expect(yield* readPage(acknowledged)).toEqual({
        entries: [{ bytes: Buffer.byteLength(huge), id: next, type: "blob" }],
        status: "tail",
        truncated: true,
      });
      const end = `b${hugeEnd + Buffer.byteLength(after) + 1}${identity}`;
      const last = yield* readPage(next);
      expect(last).toMatchObject({
        entries: [{ id: end, type: "assistant" }],
        status: "tail",
        truncated: false,
      });
      expect(yield* readPage(end)).toEqual({
        entries: [],
        status: "tail",
        truncated: false,
      });
      yield* fs.writeFileString(
        `${file}.replacement`,
        `${initial}${huge}\n${after}\n`
      );
      yield* fs.rename(`${file}.replacement`, file);
      const http = toHttpApi("Signed tail", [signedTailPeon]);

      const workerPort = yield* startServer(
        HttpRouter.serve(
          // @effect-diagnostics-next-line unstableApiUsage:off -- Exercise the same signed HTTP projection as the Worker.
          HttpApiBuilder.layer(http.api).pipe(
            Layer.provide(http.layer),
            Layer.provide(
              Layer.succeed(SignedTail, {
                read: (input) =>
                  fetchPeonTail(env, input).pipe(
                    Effect.provideService(
                      FetchHttpClient.Fetch,
                      loopbackFetch(port)
                    ),
                    Effect.map((page) => ({
                      ...page,
                      peonId,
                      lastTurn: null,
                      state: "idle",
                    }))
                  ),
              })
            )
          ),
          serverOptions
        )
      );

      const stale = yield* send(
        workerPort,
        HttpClientRequest.post("/tailPeon").pipe(
          HttpClientRequest.bodyJsonUnsafe({ peonId, sinceId: end })
        ),
        "/tailPeon"
      );

      expect(stale.status).toBe(409);

      const failure = yield* Schema.decodeUnknownEffect(BoxTailCursorStale)(
        yield* stale.json
      );

      expect(failure.code).toBe("BoxTailCursorStale");
      expect(failure.reason).toContain("without sinceId");

      return yield* Effect.void;
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "host receipts survive manager reconstruction, reject forged home results and stop failed turns",
  () =>
    Effect.gen(function* receipts() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const calls = yield* Ref.make(0);

      const failing = Runner.of({
        run: (command) =>
          command.args.includes("pi")
            ? Ref.update(calls, (value) => value + 1).pipe(
                Effect.as({ exit: 1, stdout: "" })
              )
            : fixture.runner.run(command),
      });

      yield* Effect.gen(function* firstManager() {
        const boxes = yield* Boxes;
        yield* boxes.create({
          peonId: "source",
          requestId: "create",
          template: fixture.template,
        });

        const failed = yield* Effect.flip(
          boxes.act({
            action: "prompt",
            peonId: "source",
            requestId: "failed-turn",
            text: "work",
          })
        );

        expect(failed).toBeInstanceOf(PromptFailed);
        expect(failed.status).toBe(502);
        expect(yield* boxes.inspect("source")).toMatchObject({
          processes: 0,
          state: "suspended",
        });
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(ArchivePort.memory))
        ),
        Effect.provideService(Runner, failing)
      );
      yield* fs.makeDirectory(
        `${fixture.root}/boxes/source/home/.box/requests`,
        { recursive: true }
      );
      yield* fs.writeFileString(
        `${fixture.root}/boxes/source/home/.box/requests/${yield* receiptKey("failed-turn")}.json`,
        JSON.stringify({ output: "forged" })
      );
      yield* Effect.gen(function* restartedManager() {
        const boxes = yield* Boxes;

        const failure = yield* Effect.flip(
          boxes.act({
            action: "prompt",
            peonId: "source",
            requestId: "failed-turn",
            text: "different text",
          })
        );

        expect(failure).toBeInstanceOf(PromptFailed);
        expect(failure.status).toBe(502);
        expect(yield* Ref.get(calls)).toBe(1);

        const oldFile = `${fixture.root}/metadata/source/requests/${yield* receiptKey("old-turn")}.json`;
        yield* fs.writeFileString(
          oldFile,
          JSON.stringify({
            requestId: "old-turn",
            error: new BridgeFailure({
              message: "Provider unavailable",
              status: 503,
            }),
          })
        );

        const oldTurn = boxes.act({
          action: "prompt",
          peonId: "source",
          requestId: "old-turn",
          text: "must not run",
        });

        const legacy = yield* Effect.flip(oldTurn);
        expect(legacy).toBeInstanceOf(PromptFailed);
        expect(legacy.message).toBe("Provider unavailable");
        expect(legacy.status).toBe(503);

        yield* fs.writeFileString(
          oldFile,
          JSON.stringify({ requestId: "old-turn" })
        );

        const unfinished = yield* Effect.flip(oldTurn);
        expect(unfinished).toBeInstanceOf(BridgeFailure);
        expect(unfinished.message).toContain(
          "began but has no committed result"
        );
        expect(unfinished.status).toBe(409);
        expect(
          yield* boxes.create({
            peonId: "source",
            requestId: "create",
            template: fixture.template,
          })
        ).toMatchObject({ peonId: "source", state: "idle" });

        const result = yield* boxes.act({
          action: "prompt",
          peonId: "source",
          requestId: "fresh-turn",
          text: "continue",
        });

        expect(result).toMatchObject({ output: "verdict" });
        yield* fs.writeFileString(
          `${fixture.root}/metadata/source/requests/${yield* receiptKey("fresh-turn")}.json`,
          JSON.stringify({ requestId: "different-raw-id" })
        );

        const collision = yield* Effect.flip(
          boxes.act({
            action: "prompt",
            peonId: "source",
            requestId: "fresh-turn",
            text: "must not run",
          })
        );

        expect(collision.status).toBe(409);
        expect(collision.message).toContain("different raw requestId");
      }).pipe(
        Effect.provide(
          Boxes.layer(fixture.config).pipe(Layer.provide(ArchivePort.memory))
        ),
        Effect.provideService(Runner, fixture.runner)
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        boxRunnerLayer().pipe(
          Layer.provideMerge(
            Layer.merge(NodeServices.layer, Digest.layerWebCrypto)
          )
        )
      )
    )
);

it.effect(
  "the longest turn, its archive and its container stop together end before the caller drops the request",
  () =>
    Effect.sync(() => {
      const callerDropsRequestAfter = Duration.seconds(1500);

      const longestRequest = Object.values(PROMPT_TIME_BUDGET).reduce(
        (total, part) => total + Duration.toSeconds(part),
        0
      );

      expect(longestRequest).toBeLessThan(
        Duration.toSeconds(callerDropsRequestAfter)
      );
    })
);

const endlessTurn = Effect.fnUntraced(function* endlessTurn(
  peonId: string,
  whileRunning: Effect.Effect<unknown>
) {
  const fixture = yield* harness;
  const fs = yield* FileSystem.FileSystem;
  const turns = yield* Ref.make(0);
  const started = yield* Deferred.make<undefined>();
  const settled = yield* Deferred.make<undefined>();
  const text = "never finishes";

  const runner = Runner.of({
    run: (command) =>
      command.input === promptInput(text) && command.consumeStdout !== undefined
        ? Ref.update(turns, (count) => count + 1).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(whileRunning),
            Effect.andThen(Effect.never)
          )
        : fixture.runner.run(command),
  });

  const config: BoxConfig = { ...fixture.config, promptTimeout: "10 minutes" };

  const port = yield* boxServer(
    { config },
    runner,
    false,
    Deferred.succeed(settled, undefined)
  );

  const post = (target: string, payload: Schema.Json) =>
    send(
      port,
      HttpClientRequest.post(target).pipe(
        HttpClientRequest.bearerToken(controlKey),
        HttpClientRequest.bodyJsonUnsafe(payload)
      ),
      target
    );

  yield* post("/v1/boxes", {
    peonId,
    requestId: "create",
    template: fixture.template,
  }).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));

  return {
    container: fs.readFileString(
      `${fixture.root}/fake/mischief-peon-box-${peonId}`
    ),
    failStops: fs.writeFileString(`${fixture.root}/stop-stuck`, ""),
    metadata: fs
      .readFileString(`${fixture.config.metadata}/${peonId}/box.json`)
      .pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Metadata)))
      ),
    prompt: (requestId: string, prompt = text) =>
      post(`/v1/boxes/${peonId}/prompt`, { requestId, text: prompt }),
    settled: Deferred.await(settled),
    started: Deferred.await(started),
    turns: Ref.get(turns),
  };
});

it.effect(
  "a caller that drops its connection mid-turn finds a coded failure under the same request ID",
  () =>
    Effect.gen(function* droppedTurn() {
      const box = yield* endlessTurn("dropped-turn", Effect.void);
      const connection = yield* box.prompt("dropped").pipe(Effect.forkScoped);
      yield* box.started;
      yield* Fiber.interrupt(connection);
      yield* box.settled;

      expect(yield* box.container).toBe("stopped");
      expect((yield* box.metadata).state).toBe("suspended");

      const replay = yield* box.prompt("dropped");
      expect(replay.status).toBe(504);
      expect(yield* replay.json).toMatchObject({
        error: { code: "PromptFailed", state: "suspended" },
      });
      expect(yield* replay.text).toContain("Files and the session are kept");
      expect(yield* box.turns).toBe(1);

      const next = yield* box.prompt("next", "continue");
      expect(next.status).toBe(200);
      expect(yield* next.json).toMatchObject({ output: "verdict" });
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect.each(["dropped connection", "turn limit"] as const)(
  "a %s whose container stop fails stays held, because the turn may still be running",
  (ending) =>
    Effect.gen(function* stuckContainer() {
      const box = yield* endlessTurn(
        "stuck-container",
        ending === "turn limit" ? TestClock.adjust("10 minutes") : Effect.void
      );

      yield* box.failStops;
      const connection = yield* box.prompt("stuck").pipe(Effect.forkScoped);
      yield* box.started;

      if (ending === "dropped connection") {
        yield* Fiber.interrupt(connection);
      }

      yield* box.settled;
      expect(yield* box.container).toBe("running");

      const replay = yield* box.prompt("stuck");
      expect(replay.status).toBe(409);
      const refused = yield* replay.text;
      expect(refused).toContain("Repeat the same request ID to try again");
      expect(refused).not.toContain('"code"');
      expect(yield* box.turns).toBe(1);
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect.each([
  { wake: 0, turn: 599, turns: 1, outcome: "finishes" },
  { wake: 0, turn: 601, turns: 1, outcome: "is stopped" },
  { wake: 240, turn: 359, turns: 1, outcome: "finishes" },
  { wake: 240, turn: 361, turns: 1, outcome: "is stopped" },
  { wake: 600, turn: 1, turns: 0, outcome: "is stopped" },
] as const)(
  "under a 600 second limit, a $wake second wake and a $turn second turn $outcome",
  ({ outcome, turn, turns, wake }) =>
    Effect.gen(function* limitedTurn() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const wakeSeconds = yield* Ref.make(0);
      const started = yield* Ref.make(0);
      const text = "timed turn";

      const runner = Runner.of({
        run: Effect.fnUntraced(function* runTimed(command) {
          const output = yield* fixture.runner.run(command);

          if (command.executable === "docker" && command.args[0] === "start") {
            yield* TestClock.adjust(
              Duration.seconds(yield* Ref.get(wakeSeconds))
            );
          }

          if (
            command.input === promptInput(text) &&
            command.consumeStdout !== undefined
          ) {
            yield* Ref.update(started, (count) => count + 1);
            yield* TestClock.adjust(Duration.seconds(turn));
          }

          return output;
        }),
      });

      yield* Effect.gen(function* timedBox() {
        const boxes = yield* Boxes;
        const peonId = "timed-turn";
        yield* boxes.create({
          peonId,
          requestId: "create",
          template: fixture.template,
        });

        if (wake > 0) {
          yield* boxes.act({ action: "suspend", peonId, requestId: "sleep" });
          yield* Ref.set(wakeSeconds, wake);
        }

        const prompt = boxes
          .act({ action: "prompt", peonId, requestId: "timed", text })
          .pipe(
            Effect.match({
              onFailure: (failure) => failure,
              onSuccess: (result) => result,
            })
          );

        const ended = yield* prompt;

        if (outcome === "finishes") {
          expect(ended).toMatchObject({ output: "verdict" });
          expect(yield* boxes.inspect(peonId)).toMatchObject({ state: "idle" });
        } else {
          expect(ended).toBeInstanceOf(PromptFailed);
          expect(ended).toMatchObject({ state: "suspended", status: 504 });
          expect(JSON.stringify(ended)).toMatch(
            /limit of 600 seconds.+Files and the session are kept/u
          );
          expect(yield* prompt).toEqual(ended);
          expect(yield* boxes.inspect(peonId)).toMatchObject({
            processes: 0,
            state: "suspended",
          });

          const parked = yield* fs
            .readFileString(`${fixture.config.metadata}/${peonId}/box.json`)
            .pipe(
              Effect.flatMap(
                Schema.decodeEffect(Schema.fromJsonString(Metadata))
              )
            );

          expect(parked.archive).toBeDefined();
        }

        expect(yield* Ref.get(started)).toBe(turns);
        yield* Ref.set(wakeSeconds, 0);
        expect(
          yield* boxes.act({
            action: "prompt",
            peonId,
            requestId: "next",
            text: "continue",
          })
        ).toMatchObject({ output: "verdict" });
      }).pipe(
        Effect.provide(
          Boxes.layer({
            ...fixture.config,
            promptTimeout: "600 seconds",
          }).pipe(Layer.provide(ArchivePort.memory))
        ),
        Effect.provideService(Runner, runner)
      );
    }).pipe(Effect.provide(liveBoxTest))
);

const holdOnce = Effect.fnUntraced(function* holdOnce() {
  const reached = yield* Deferred.make<undefined>();
  const release = yield* Deferred.make<undefined>();

  return {
    hold: Deferred.succeed(reached, undefined).pipe(
      Effect.flatMap((first) => (first ? Deferred.await(release) : Effect.void))
    ),
    reached: Deferred.await(reached),
    release: Deferred.succeed(release, undefined),
  };
});

const dropWhileHeld = Effect.fnUntraced(function* dropWhileHeld<A, E>(
  request: Effect.Effect<A, E>,
  held: Effect.Success<ReturnType<typeof holdOnce>>
) {
  const running = yield* Effect.forkChild(request);
  yield* held.reached;
  running.interruptUnsafe();
  yield* held.release;
  yield* Fiber.await(running);
});

type AfterTurn = "idle save" | "receipt write" | "copy into the container";

const finishedTurn = Effect.fnUntraced(function* finishedTurn(
  peonId: string,
  at: AfterTurn,
  step: Effect.Effect<unknown, BridgeFailure>
) {
  const fixture = yield* harness;
  const fs = yield* FileSystem.FileSystem;
  const turns = yield* Ref.make(0);
  const text = "finishes";
  const metadata = `${fixture.config.metadata}/${peonId}`;

  const files = {
    "copy into the container": undefined,
    "idle save": `${metadata}/box.json`,
    "receipt write": `${metadata}/requests/${yield* receiptKey("finished")}.json`,
  };

  const afterTurn = Ref.get(turns).pipe(
    Effect.flatMap((count) => (count === 0 ? Effect.void : step))
  );

  const runner = Runner.of({
    run: (command) => {
      if (
        command.input === promptInput(text) &&
        command.consumeStdout !== undefined
      ) {
        return fixture.runner
          .run(command)
          .pipe(Effect.tap(() => Ref.update(turns, (count) => count + 1)));
      }

      return at === "copy into the container" &&
        command.args[0] === "exec" &&
        command.args.includes("--input-type=module")
        ? afterTurn.pipe(Effect.andThen(fixture.runner.run(command)))
        : fixture.runner.run(command);
    },
  });

  const storage = FileSystem.FileSystem.of({
    ...fs,
    rename: (from, to) =>
      to === files[at]
        ? afterTurn.pipe(Effect.orDie, Effect.andThen(fs.rename(from, to)))
        : fs.rename(from, to),
  });

  return {
    manager: Boxes.layer(fixture.config).pipe(
      Layer.provide(ArchivePort.memory),
      Layer.provide(Layer.succeed(Runner, runner)),
      Layer.provide(Layer.succeed(FileSystem.FileSystem, storage))
    ),
    prompt: { action: "prompt", peonId, requestId: "finished", text },
    next: { action: "prompt", peonId, requestId: "next", text: "continue" },
    create: { peonId, requestId: "create", template: fixture.template },
    turns: Ref.get(turns),
  } as const;
});

it.effect.each([
  "idle save",
  "receipt write",
  "copy into the container",
] as const)(
  "a caller that drops a finished turn during its %s finds the result under the same request ID",
  (at) =>
    Effect.gen(function* droppedAfterTurn() {
      const held = yield* holdOnce();
      const turn = yield* finishedTurn("dropped-finish", at, held.hold);

      yield* Effect.gen(function* dropFinished() {
        const boxes = yield* Boxes;
        yield* boxes.create(turn.create);
        yield* dropWhileHeld(boxes.act(turn.prompt), held);

        expect(yield* boxes.inspect(turn.prompt.peonId)).toMatchObject({
          processes: 0,
          state: "suspended",
        });
        expect(yield* boxes.act(turn.prompt)).toMatchObject({
          exit: 0,
          output: "verdict",
        });
        expect(yield* turn.turns).toBe(1);
        expect(yield* boxes.act(turn.next)).toMatchObject({
          output: "verdict",
        });
      }).pipe(Effect.provide(turn.manager));
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "a manager that dies after recording a finished turn leaves its result and a box that takes the next prompt",
  () =>
    Effect.gen(function* diedAfterTurn() {
      const held = yield* holdOnce();

      const turn = yield* finishedTurn(
        "died-finish",
        "copy into the container",
        held.hold
      );

      yield* Effect.gen(function* dyingManager() {
        const boxes = yield* Boxes;
        yield* boxes.create(turn.create);
        yield* Effect.forkChild(boxes.act(turn.prompt));
        yield* held.reached;

        yield* Effect.gen(function* restartedManager() {
          const restarted = yield* Boxes;
          expect(yield* restarted.act(turn.prompt)).toMatchObject({
            output: "verdict",
          });
          expect(yield* turn.turns).toBe(1);
          expect(yield* restarted.act(turn.next)).toMatchObject({
            output: "verdict",
          });
        }).pipe(Effect.provide(turn.manager, { local: true }));
      }).pipe(Effect.provide(turn.manager));
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "a finished turn whose copy into the container fails is reported as failed, also on replay",
  () =>
    Effect.gen(function* failedCopy() {
      const turn = yield* finishedTurn(
        "failed-copy",
        "copy into the container",
        Effect.fail(refusal("Fixture copy failed", 503))
      );

      yield* Effect.gen(function* failCopy() {
        const boxes = yield* Boxes;
        yield* boxes.create(turn.create);

        for (const attempt of ["fresh", "replay"]) {
          const failure = yield* Effect.flip(boxes.act(turn.prompt));
          expect(failure, attempt).toBeInstanceOf(PromptFailed);
          expect(failure, attempt).toMatchObject({
            message: "Fixture copy failed",
            state: "suspended",
            status: 503,
          });
        }

        expect(yield* turn.turns).toBe(1);
      }).pipe(Effect.provide(turn.manager));
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect.each([
  { at: "container stop", ending: "failed by itself", status: 502 },
  { at: "archive", ending: "failed by itself", status: 502 },
  { at: "container stop", ending: "passed the limit", status: 504 },
  { at: "archive", ending: "passed the limit", status: 504 },
] as const)(
  "a turn that $ending and is cut off during its $at keeps its own failure under the same request ID",
  ({ at, ending, status }) =>
    Effect.gen(function* cutAfterFailure() {
      const fixture = yield* harness;
      const held = yield* holdOnce();

      const text =
        ending === "passed the limit"
          ? "outlasts the limit"
          : "fail after writing history";

      const memory = yield* ArchivePort.pipe(
        Effect.provide(ArchivePort.memory)
      );

      const archive = Layer.succeed(ArchivePort, {
        ...memory,
        open:
          at === "archive"
            ? held.hold.pipe(Effect.andThen(memory.open))
            : memory.open,
      });

      const runner = Runner.of({
        run: Effect.fnUntraced(function* runFailing(command) {
          if (at === "container stop" && command.args[0] === "stop") {
            yield* held.hold;
          }

          const output = yield* fixture.runner.run(command);

          if (
            ending === "passed the limit" &&
            command.input === promptInput(text) &&
            command.consumeStdout !== undefined
          ) {
            yield* TestClock.adjust("601 seconds");
          }

          return output;
        }),
      });

      yield* Effect.gen(function* cutFailure() {
        const boxes = yield* Boxes;
        const peonId = "cut-failure";
        yield* boxes.create({
          peonId,
          requestId: "create",
          template: fixture.template,
        });

        const prompt = boxes.act({
          action: "prompt",
          peonId,
          requestId: "failed",
          text,
        });

        yield* dropWhileHeld(prompt, held);

        const failure = yield* Effect.flip(prompt);
        expect(failure).toBeInstanceOf(PromptFailed);
        expect(failure).toMatchObject({ state: "suspended", status });
        expect(failure.message.includes("limit of 600 seconds")).toBe(
          ending === "passed the limit"
        );
      }).pipe(
        Effect.provide(
          Boxes.layer({
            ...fixture.config,
            promptTimeout: "600 seconds",
          }).pipe(
            Layer.provide(Layer.merge(archive, Layer.succeed(Runner, runner)))
          )
        )
      );
    }).pipe(Effect.provide(liveBoxTest))
);

const isStopOf = (command: Command, peonId: string) =>
  command.args[0] === "stop" &&
  command.args[1] === `mischief-peon-box-${peonId}`;

const workPrompt = (peonId: string, requestId: string) =>
  ({ action: "prompt", peonId, requestId, text: "work" }) as const;

const orphanFixture = Effect.gen(function* orphanFixture() {
  const fixture = yield* harness;
  const fs = yield* FileSystem.FileSystem;

  const boxFile = (peonId: string) =>
    `${fixture.config.metadata}/${peonId}/box.json`;

  const receiptFile = (peonId: string, requestId: string) =>
    receiptKey(requestId).pipe(
      Effect.map(
        (key) => `${fixture.config.metadata}/${peonId}/requests/${key}.json`
      )
    );

  const restart = (
    before: (command: Command) => Effect.Effect<void, BridgeFailure> = () =>
      Effect.void,
    storage = fs
  ) =>
    Boxes.layer({
      ...fixture.config,
      browserImage: `example/browser@sha256:${"b".repeat(64)}`,
    }).pipe(
      Layer.provide(ArchivePort.memory),
      Layer.provide(
        Layer.succeed(
          Runner,
          Runner.of({
            run: (command) =>
              before(command).pipe(Effect.andThen(fixture.runner.run(command))),
          })
        )
      ),
      Layer.provide(Layer.succeed(FileSystem.FileSystem, storage))
    );

  const create = (peonId: string) => ({
    peonId,
    requestId: "create",
    template: fixture.template,
  });

  const markRunning = Effect.fnUntraced(function* markRunning(peonId: string) {
    const box = yield* fs
      .readFileString(boxFile(peonId))
      .pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Metadata)))
      );

    yield* fs.writeFileString(
      boxFile(peonId),
      JSON.stringify({ ...box, state: "running" })
    );
    yield* fs.writeFileString(
      `${fixture.root}/fake/mischief-peon-box-${peonId}`,
      "running"
    );
  });

  const markIdle = Effect.fnUntraced(function* markIdle(peonId: string) {
    const record = yield* fs.readFileString(boxFile(peonId));

    yield* fs.writeFileString(
      boxFile(peonId),
      record.replace('"state":"running"', '"state":"idle"')
    );
  });

  const reopen = Effect.fnUntraced(function* reopen(
    peonId: string,
    requestId: string
  ) {
    yield* fs.writeFileString(
      yield* receiptFile(peonId, requestId),
      JSON.stringify({ requestId })
    );
  });

  const orphan = Effect.fnUntraced(function* orphan(
    ...peonIds: readonly string[]
  ) {
    yield* Effect.gen(function* finishTurns() {
      const boxes = yield* Boxes;

      for (const peonId of peonIds) {
        yield* boxes.create(create(peonId));
        yield* boxes.act(workPrompt(peonId, "orphaned"));
      }
    }).pipe(Effect.provide(restart()));

    for (const peonId of peonIds) {
      yield* markRunning(peonId);
      yield* reopen(peonId, "orphaned");
    }
  });

  return {
    ...fixture,
    boxFile,
    create,
    markIdle,
    markRunning,
    orphan,
    receiptFile,
    reopen,
    restart,
  };
});

const actOnceFree = Effect.fnUntraced(function* actOnceFree(
  action: Parameters<(typeof Boxes.Service)["act"]>[0]
) {
  const boxes = yield* Boxes;

  return yield* boxes
    .inspect(action.peonId)
    .pipe(
      Effect.ignore,
      Effect.andThen(boxes.act(action)),
      Effect.retry({ while: ({ message }) => message.includes("Box is busy") })
    );
});

const expectCutOff = Effect.fnUntraced(function* expectCutOff(
  action: Parameters<(typeof Boxes.Service)["act"]>[0],
  state: "idle" | "suspended" = "suspended"
) {
  const failure = yield* Effect.flip(actOnceFree(action));
  expect(failure).toBeInstanceOf(PromptFailed);
  expect(failure).toMatchObject({ state, status: 504 });
  expect(failure.message).toContain("This prompt turn was cut off");
});

it.effect.each(["full", "browser"] as const)(
  "a restarted manager stops the turn a dead manager left running in a %s box and records it as cut off",
  (imageKey) =>
    Effect.gen(function* deadManager() {
      const fixture = yield* orphanFixture;
      const peonId = "dead-manager";
      const started = yield* Deferred.make<undefined>();
      const turns = yield* Ref.make(0);

      const countTurns = (command: Command) =>
        command.consumeStdout === undefined
          ? Effect.void
          : Ref.update(turns, (count) => count + 1);

      const hangInTurn = (command: Command) =>
        command.consumeStdout === undefined
          ? Effect.void
          : countTurns(command).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Effect.never)
            );

      yield* Effect.gen(function* dyingManager() {
        const dying = yield* Boxes;
        yield* dying.create({
          ...fixture.create(peonId),
          template:
            imageKey === "full"
              ? fixture.template
              : {
                  ...fixture.template,
                  browser: { hosts: ["qa.example.test"] },
                  imageKey,
                },
        });
        const tmp = `${fixture.root}/boxes/${peonId}/tmp`;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${tmp}/orphan`, "discard");
        const prompt = workPrompt(peonId, "orphaned");
        yield* Effect.forkChild(dying.act(prompt));
        yield* Deferred.await(started);

        yield* Effect.gen(function* restartedManager() {
          const boxes = yield* Boxes;
          yield* expectCutOff(prompt);
          expect(yield* fs.readDirectory(tmp)).toEqual([]);
          expect(yield* Ref.get(turns)).toBe(1);
          expect(yield* boxes.inspect(peonId)).toMatchObject({
            processes: 0,
            state: "suspended",
          });
          expect(yield* boxes.act(workPrompt(peonId, "next"))).toMatchObject({
            output: "verdict",
          });
          yield* boxes.act({ action: "export", peonId });
          expect(
            yield* boxes.act({
              action: "destroy",
              discardWorkspace: true,
              peonId,
              requestId: "destroy",
            })
          ).toMatchObject({ state: "destroyed" });
        }).pipe(Effect.provide(fixture.restart(countTurns), { local: true }));
      }).pipe(Effect.provide(fixture.restart(hangInTurn)));
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "a box whose container won't stop refuses every request without recording it, and the same request works once it stops",
  () =>
    Effect.gen(function* stubbornContainer() {
      const fixture = yield* orphanFixture;
      const fs = yield* FileSystem.FileSystem;
      const stuck = yield* Ref.make(true);
      const refused = yield* Deferred.make<undefined>();
      yield* fixture.orphan("stubborn", "healthy");
      const prompt = workPrompt("stubborn", "orphaned");
      const fresh = workPrompt("stubborn", "fresh");

      yield* Effect.gen(function* stubborn() {
        const requests = `${fixture.config.metadata}/stubborn/requests`;
        const before = yield* fs.readDirectory(requests);

        for (const action of [
          prompt,
          fresh,
          { action: "suspend", peonId: "stubborn", requestId: "sleep" },
          { action: "export", peonId: "stubborn" },
          {
            action: "destroy",
            discardWorkspace: true,
            peonId: "stubborn",
            requestId: "destroy",
          },
        ] as const) {
          const refusedAction = yield* Effect.flip(actOnceFree(action));
          expect(refusedAction).toBeInstanceOf(BridgeFailure);
          expect(refusedAction).not.toBeInstanceOf(BoxRequestHeld);
          expect(refusedAction.status).toBe(409);
          expect(refusedAction.message).toContain(
            "Repeat the same request ID to try again"
          );
        }

        expect(yield* fs.readDirectory(requests)).toEqual(before);
        expect(
          yield* fs.readFileString(
            yield* fixture.receiptFile("stubborn", "orphaned")
          )
        ).toBe(JSON.stringify({ requestId: "orphaned" }));
        expect(yield* fs.readFileString(fixture.boxFile("stubborn"))).toContain(
          '"state":"running"'
        );

        const boxes = yield* Boxes;
        yield* boxes
          .inspect("healthy")
          .pipe(Effect.repeat({ until: ({ state }) => state === "suspended" }));
        yield* expectCutOff(workPrompt("healthy", "orphaned"));

        yield* Ref.set(stuck, false);
        expect(yield* actOnceFree(fresh)).toMatchObject({ output: "verdict" });
        yield* expectCutOff(prompt, "idle");
      }).pipe(
        Effect.provide(
          fixture.restart((command) => {
            if (isStopOf(command, "healthy")) {
              return Deferred.await(refused);
            }

            return Ref.get(stuck).pipe(
              Effect.flatMap((refuse) =>
                refuse && isStopOf(command, "stubborn")
                  ? Deferred.succeed(refused, undefined).pipe(
                      Effect.andThen(
                        Effect.fail(
                          refusal("Fixture container won't stop", 503)
                        )
                      )
                    )
                  : Effect.void
              )
            );
          })
        )
      );
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect.each([
  { requestId: "orphaned", result: { output: "finished" } },
  {
    error: new BridgeFailure({ message: "Known failure", status: 502 }),
    requestId: "orphaned",
  },
])("a repair leaves a committed receipt and older open ones alone", (receipt) =>
  Effect.gen(function* committedReceipt() {
    const fixture = yield* orphanFixture;
    const fs = yield* FileSystem.FileSystem;
    const peonId = "committed";
    const committed = JSON.stringify(receipt);

    yield* Effect.gen(function* twoTurns() {
      const boxes = yield* Boxes;
      yield* boxes.create(fixture.create(peonId));
      yield* boxes.act(workPrompt(peonId, "older"));
      yield* boxes.act(workPrompt(peonId, "orphaned"));
    }).pipe(Effect.provide(fixture.restart()));
    yield* fixture.markRunning(peonId);
    yield* fixture.reopen(peonId, "older");
    const file = yield* fixture.receiptFile(peonId, "orphaned");
    yield* fs.writeFileString(file, committed);

    yield* Effect.gen(function* repaired() {
      expect(yield* actOnceFree(workPrompt(peonId, "next"))).toMatchObject({
        output: "verdict",
      });
      expect(yield* fs.readFileString(file)).toBe(committed);
      expect(
        yield* fs.readFileString(yield* fixture.receiptFile(peonId, "older"))
      ).toBe(JSON.stringify({ requestId: "older" }));
    }).pipe(Effect.provide(fixture.restart()));
  }).pipe(Effect.provide(liveBoxTest))
);

it.effect("a container that is gone counts as stopped", () =>
  Effect.gen(function* missingContainer() {
    const fixture = yield* orphanFixture;
    const fs = yield* FileSystem.FileSystem;
    const peonId = "gone";
    yield* fixture.orphan(peonId);
    yield* fs.remove(`${fixture.root}/fake/mischief-peon-box-${peonId}`);

    yield* Effect.gen(function* withoutContainer() {
      yield* expectCutOff(workPrompt(peonId, "orphaned"));
      yield* actOnceFree({ action: "export", peonId });
      expect(
        yield* actOnceFree({
          action: "destroy",
          discardWorkspace: true,
          peonId,
          requestId: "destroy",
        })
      ).toMatchObject({ state: "destroyed" });
    }).pipe(
      Effect.provide(
        fixture.restart((command) =>
          isStopOf(command, peonId)
            ? Effect.fail(refusal("No such container", 503))
            : Effect.void
        )
      )
    );
  }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "broken and unreadable box records don't stop the others being repaired",
  () =>
    Effect.gen(function* brokenRecord() {
      const fixture = yield* orphanFixture;
      const fs = yield* FileSystem.FileSystem;
      yield* fixture.orphan("a-broken", "a-locked", "b-good");
      yield* fs.writeFileString(fixture.boxFile("a-broken"), "{broken");
      yield* fs.chmod(fixture.boxFile("a-locked"), 0o000);

      yield* Effect.gen(function* besideBroken() {
        yield* expectCutOff(workPrompt("b-good", "orphaned"));
        expect(
          yield* Effect.flip(actOnceFree(workPrompt("a-broken", "next")))
        ).toMatchObject({ status: 503 });
        expect(yield* fs.readFileString(fixture.boxFile("a-broken"))).toBe(
          "{broken"
        );
      }).pipe(Effect.provide(fixture.restart()));
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "an Astra box names the selected model on provider failure and replay",
  () =>
    Effect.gen(function* providerFailure() {
      const fixture = yield* orphanFixture;
      yield* Effect.gen(function* prompt() {
        const boxes = yield* Boxes;
        const create = fixture.create("astra");
        yield* boxes.create({
          ...create,
          template: { ...create.template, model: "gpt-6.3-astra" },
        });

        const turn = boxes.act({
          ...workPrompt("astra", "failed"),
          text: "provider unavailable",
        });

        const failure = yield* Effect.flip(turn);
        expect(failure).toMatchObject({ status: 503, state: "suspended" });
        expect(failure.message).toContain("peon/gpt-6.3-astra provider error");
        expect((yield* Effect.flip(turn)).message).toBe(failure.message);
      }).pipe(Effect.provide(fixture.restart()));
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "a stored container without a disk temp mount can sleep, wake, clone and restore",
  () =>
    Effect.gen(function* legacy() {
      const fixture = yield* orphanFixture;
      const fs = yield* FileSystem.FileSystem;
      const peonId = "legacy";
      const tmp = `${fixture.root}/boxes/legacy/tmp`;
      yield* Effect.gen(function* oldManager() {
        const boxes = yield* Boxes;
        yield* boxes.create(fixture.create(peonId));
        yield* fs.remove(tmp, { recursive: true });
        const args = `${fixture.root}/fake/mischief-peon-box-legacy.args`;
        const original = yield* fs.readFileString(args);
        yield* fs.writeFileString(
          args,
          original
            .replace("--init\n", "")
            .replace("TMPDIR=/var/tmp", "TMPDIR=/tmp")
            .replace(`--mount\ntype=bind,source=${tmp},target=/var/tmp\n`, "")
        );
        const legacyArgs = yield* fs.readFileString(args);
        expect(legacyArgs).not.toContain("--init");
        expect(legacyArgs).not.toContain("/var/tmp");
        expect(legacyArgs.split("\n")).toContain("TMPDIR=/tmp");
      }).pipe(Effect.provide(fixture.restart()));
      yield* Effect.gen(function* upgraded() {
        const boxes = yield* Boxes;
        yield* boxes.act({ action: "suspend", peonId, requestId: "sleep" });
        yield* boxes.act({
          action: "clone",
          peonId,
          requestId: "clone",
          newPeonId: "copied",
        });
        expect(
          yield* fs.readDirectory(`${fixture.root}/boxes/copied/tmp`)
        ).toEqual([]);
        expect(
          yield* boxes.act({ action: "resume", peonId, requestId: "wake" })
        ).toMatchObject({ restored: false });
        expect(yield* fs.exists(tmp)).toBe(false);
        yield* boxes.act({
          action: "hibernate",
          peonId,
          requestId: "hibernate",
        });
        expect(
          yield* boxes.act({ action: "resume", peonId, requestId: "restore" })
        ).toMatchObject({ restored: true });
        yield* fs.writeFileString(`${tmp}/test`, "ok");
      }).pipe(Effect.provide(fixture.restart()));
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "a hung temp helper is removed without delaying another box or losing the turn receipt",
  () =>
    Effect.gen(function* timeout() {
      const fixture = yield* orphanFixture;
      const fs = yield* FileSystem.FileSystem;
      const held = yield* holdOnce();
      const helper = yield* Ref.make("");
      const removed = yield* Ref.make("");
      const peonId = "slow";
      const prompt = workPrompt(peonId, "turn");
      yield* Effect.gen(function* suspend() {
        const boxes = yield* Boxes;
        yield* boxes.create(fixture.create(peonId));
        const verdict = yield* boxes.act(prompt);
        const tmp = `${fixture.root}/boxes/slow/tmp`;
        yield* fs.writeFileString(`${tmp}/file`, "discard");

        const sleeping = yield* Effect.forkChild(
          boxes.act({ action: "suspend", peonId, requestId: "stop" })
        );

        yield* held.reached;
        yield* boxes.create(fixture.create("other"));
        yield* TestClock.adjust("6 seconds");
        expect(yield* Fiber.join(sleeping)).toMatchObject({
          state: "suspended",
        });
        const firstHelper = yield* Ref.get(helper);
        expect(firstHelper).toMatch(/^mischief-peon-tmp-slow-/u);
        expect(yield* Ref.get(removed)).toBe(firstHelper);
        expect(yield* boxes.act(prompt)).toEqual(verdict);
        yield* boxes.act({ action: "suspend", peonId, requestId: "retry" });
        expect(yield* Ref.get(helper)).not.toBe(firstHelper);
        expect(yield* fs.readDirectory(tmp)).toEqual([]);
      }).pipe(
        Effect.provide(
          fixture.restart(({ args }) => {
            if (args[0] === "run" && args.includes("/usr/bin/timeout")) {
              expect(args).not.toContain("--label");

              return Ref.set(
                helper,
                args[args.indexOf("--name") + 1] ?? ""
              ).pipe(Effect.andThen(held.hold));
            }

            if (args[0] === "rm" && args[1] === "--force") {
              return Ref.set(removed, args[2] ?? "");
            }

            return Effect.void;
          })
        )
      );
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "a box under repair is busy, and a hanging container stop holds up neither other boxes nor that box for good",
  () =>
    Effect.gen(function* hangingStop() {
      const fixture = yield* orphanFixture;
      const held = yield* holdOnce();
      yield* fixture.orphan("a-hanging", "b-orphan");

      yield* Effect.gen(function* whileHanging() {
        const boxes = yield* Boxes;
        yield* held.reached;

        const busy = yield* Effect.flip(
          boxes.act(workPrompt("a-hanging", "during-repair"))
        );

        expect(busy.status).toBe(409);
        expect(busy.message).toContain("Box is busy");

        yield* expectCutOff(workPrompt("b-orphan", "orphaned"));
        yield* boxes.create(fixture.create("c-new"));
        expect(
          yield* boxes.act({
            action: "suspend",
            peonId: "c-new",
            requestId: "sleep",
          })
        ).toMatchObject({ state: "suspended" });

        yield* TestClock.adjust("30 seconds");
        yield* expectCutOff(workPrompt("a-hanging", "orphaned"));
        expect(
          yield* boxes.act(workPrompt("a-hanging", "during-repair"))
        ).toMatchObject({ output: "verdict" });
      }).pipe(
        Effect.provide(
          fixture.restart((command) =>
            isStopOf(command, "a-hanging") ? held.hold : Effect.void
          )
        )
      );
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect.each(["receipt", "box record"] as const)(
  "a manager that dies while writing the %s of a repair leaves work the next one finishes",
  (at) =>
    Effect.gen(function* halfRepaired() {
      const fixture = yield* orphanFixture;
      const fs = yield* FileSystem.FileSystem;
      const held = yield* holdOnce();
      const peonId = "half-repaired";
      yield* fixture.orphan(peonId);

      const file =
        at === "receipt"
          ? yield* fixture.receiptFile(peonId, "orphaned")
          : fixture.boxFile(peonId);

      const storage = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          (to === file ? held.hold : Effect.void).pipe(
            Effect.andThen(fs.rename(from, to))
          ),
      });

      yield* Effect.gen(function* dyingRepair() {
        yield* Boxes;
        yield* held.reached;
        yield* expectCutOff(workPrompt(peonId, "orphaned")).pipe(
          Effect.andThen(actOnceFree(workPrompt(peonId, "next"))),
          Effect.provide(fixture.restart(), { local: true })
        );
      }).pipe(Effect.provide(fixture.restart(undefined, storage)));
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect.each(["local", "signed"] as const)(
  "over the %s link, the Worker never stores a peon as running for good when its box can't be repaired yet",
  (mode) =>
    Effect.gen(function* workerKeepsAccess() {
      const fixture = yield* orphanFixture;
      const stuck = yield* Ref.make(false);
      const peonId = "worker-stubborn";

      const runner = Runner.of({
        run: (command) =>
          Ref.get(stuck).pipe(
            Effect.flatMap((refuse) =>
              refuse && isStopOf(command, peonId)
                ? Effect.fail(refusal("Fixture container won't stop", 503))
                : fixture.runner.run(command)
            )
          ),
      });

      const manager = yield* boxServer(fixture, runner, mode === "signed");

      const { boot, control } = yield* linkFixture(
        manager,
        `${fixture.root}/box-link.sqlite`
      );

      const port = mode === "signed" ? yield* boot : manager;

      const { host, stored } = yield* workerHost(
        mode === "signed"
          ? control.link
          : {
              key: Redacted.value(controlKey),
              mode,
              url: "http://boxes.test.invalid",
            }
      );

      const prompt = (requestId: string) =>
        host().command("prompt", requestId, "PROMPT", { text: "work" });

      yield* Effect.gen(function* driveWorker() {
        yield* host().initialize(
          {
            owner: "did:web:owner.test.invalid",
            peonId,
            state: "spawned",
            template: { name: "full", version: 1 },
            updatedAt: 0,
          },
          { ...fullPeonTemplate, workspace: fixture.template.workspace },
          false
        );
        yield* prompt("first");
        yield* fixture.markRunning(peonId);
        yield* Ref.set(stuck, true);

        const refused = yield* Effect.flip(prompt("next"));
        expect(refused.code).toBeUndefined();
        expect((yield* stored).value).toMatchObject({
          pending: { requestId: "next" },
          report: { state: "suspended" },
        });
        expect((yield* stored).alarm).not.toBeNull();

        while ((yield* stored).value?.pending !== null) {
          yield* TestClock.adjust("10 seconds");
          yield* host().idle("alarm");
        }

        expect((yield* stored).value?.report).toMatchObject({
          state: "suspended",
          terminalFault: { code: "RetryExhausted", requestId: "next" },
        });

        yield* Ref.set(stuck, false);
        expect(yield* prompt("next")).toMatchObject({
          lastTurn: { output: "verdict" },
          state: "idle",
        });
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, loopbackFetch(port))
      );
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect("four boxes are repaired at once, and the rest after them", () =>
  Effect.gen(function* manyOrphans() {
    const fixture = yield* orphanFixture;
    const peonIds = ["one", "two", "three", "four", "five", "six"];
    const stops = yield* Ref.make(0);
    const four = yield* Deferred.make<undefined>();
    const release = yield* Deferred.make<undefined>();

    yield* Effect.gen(function* createAll() {
      const boxes = yield* Boxes;

      for (const peonId of peonIds) {
        yield* boxes.create(fixture.create(peonId));
      }
    }).pipe(Effect.provide(fixture.restart()));
    yield* Effect.forEach(peonIds, fixture.markRunning, { discard: true });

    yield* Effect.gen(function* repairAll() {
      const boxes = yield* Boxes;
      yield* Deferred.await(four);
      yield* boxes.inspect("one");
      expect(yield* Ref.get(stops)).toBe(4);
      yield* Deferred.succeed(release, undefined);

      for (const peonId of peonIds) {
        yield* boxes
          .inspect(peonId)
          .pipe(Effect.repeat({ until: ({ state }) => state === "suspended" }));
      }
    }).pipe(
      Effect.provide(
        fixture.restart((command) =>
          command.args[0] === "stop"
            ? Ref.updateAndGet(stops, (count) => count + 1).pipe(
                Effect.tap((count) =>
                  count === 4 ? Deferred.succeed(four, undefined) : Effect.void
                ),
                Effect.andThen(Deferred.await(release))
              )
            : Effect.void
        )
      )
    );
  }).pipe(Effect.provide(liveBoxTest))
);

const startingManager = Effect.fnUntraced(function* startingManager(
  fixture: Effect.Success<typeof orphanFixture>,
  options: {
    readonly before: Parameters<(typeof fixture)["restart"]>[0];
    readonly port?: number;
    readonly signedLink?: boolean;
  }
) {
  const server = yield* observedServer(createStartingServer);
  const boxes = fixture.restart(options.before);

  const layer = serveBoxManager({
    controlKey,
    makeServer: server.makeServer,
    port: options.port ?? 0,
    services: SpendLedger.layer(
      `${fixture.root}/spend.sqlite`,
      {
        browser: { dailyTokens: 1000, ratePerMin: 20 },
        full: { dailyTokens: 1000, ratePerMin: 20 },
      },
      () => Effect.void
    ).pipe(Layer.provideMerge(boxes)),
    signedLink: options.signedLink ?? false,
    spendKey,
  });

  return { layer, port: server.port };
});

const heldStart = Effect.gen(function* heldStart() {
  const held = yield* Deferred.make<undefined>();
  const release = yield* Deferred.make<undefined>();

  return {
    hold: (command: Command) =>
      command.args[0] === "network"
        ? Deferred.succeed(held, undefined).pipe(
            Effect.andThen(Deferred.await(release))
          )
        : Effect.void,
    held: Deferred.await(held),
    release: Deferred.succeed(release, undefined),
    released: Deferred.await(release),
  };
});

const inspectRequest = (peonId: string) =>
  HttpClientRequest.get(`http://boxes.test.invalid/v1/boxes/${peonId}`).pipe(
    HttpClientRequest.bearerToken(Redacted.value(controlKey))
  );

const Refused = Schema.fromJsonString(
  Schema.Struct({ error: Schema.Record(Schema.String, Schema.String) })
);

it.effect(
  "disk pressure denies only fresh allocations before receipts and alarms once per episode",
  () =>
    Effect.gen(function* diskPressure() {
      const fixture = yield* harness;
      const fs = yield* FileSystem.FileSystem;
      const free = yield* Ref.make(20_000_000_000);
      const errors: string[] = [];

      const logger = Logger.make(({ message, logLevel }) => {
        if (logLevel === "Error") {
          errors.push(JSON.stringify(message));
        }
      });

      const available = Ref.get(free).pipe(
        Effect.flatMap((bytes) =>
          bytes < 0 ? Effect.fail("statfs") : Effect.succeed(bytes)
        )
      );

      const port = yield* boxServer(
        fixture,
        fixture.runner,
        false,
        Effect.void,
        available
      ).pipe(Effect.provide(Logger.layer([logger])));

      const post = (target: string, payload: Schema.Json) =>
        send(
          port,
          HttpClientRequest.post(target).pipe(
            HttpClientRequest.bearerToken(controlKey),
            HttpClientRequest.bodyJsonUnsafe(payload)
          ),
          target
        );

      const source = "/v1/boxes/source";

      const create = (peonId: string) =>
        post("/v1/boxes", {
          peonId,
          requestId: "create",
          template: fixture.template,
        });

      const turn = (requestId: string) =>
        post(`${source}/prompt`, { requestId, text: "write then test" });

      const clone = post(`${source}/clone`, {
        requestId: "clone",
        newPeonId: "copy",
      });

      const restore = post(`${source}/resume`, { requestId: "restore" });
      const ok = HttpClientResponse.filterStatusOk;
      yield* create("source").pipe(Effect.flatMap(ok));
      const first = yield* (yield* turn("one").pipe(Effect.flatMap(ok))).text;
      yield* Ref.set(free, 19_999_999_999);
      expect(yield* (yield* turn("one")).text).toBe(first);
      yield* create("source").pipe(Effect.flatMap(ok));
      yield* post(`${source}/suspend`, { requestId: "sleep" }).pipe(
        Effect.flatMap(ok)
      );
      yield* send(port, inspectRequest("source")).pipe(Effect.flatMap(ok));
      yield* post(`${source}/hibernate`, { requestId: "park" }).pipe(
        Effect.flatMap(ok)
      );
      const requests = `${fixture.config.metadata}/source/requests`;
      const before = yield* fs.readDirectory(requests);

      for (const request of [create("second"), turn("two"), clone, restore]) {
        const response = yield* request;
        expect(response.status).toBe(503);
        expect(response.headers["retry-after"]).toMatch(/^[1-9]\d*$/u);

        const { error } = yield* Schema.decodeEffect(Refused)(
          yield* response.text
        );

        expect(error).not.toHaveProperty("code");
        expect(error.message).toContain("19999999999");
        expect(error.message).toContain("20 GB");
        expect(error.message).toContain("suspended");
      }

      expect(yield* fs.readDirectory(requests)).toEqual(before);
      expect(
        yield* fs.exists(`${fixture.config.metadata}/second/requests`)
      ).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("19999999999");
      yield* Ref.set(free, 20_000_000_000);

      for (const request of [restore, turn("two"), clone, create("second")]) {
        yield* request.pipe(Effect.flatMap(ok));
      }

      yield* Ref.set(free, 0);
      expect((yield* turn("three")).status).toBe(503);
      expect(errors).toHaveLength(2);
      yield* Ref.set(free, -1);
      yield* turn("three").pipe(Effect.flatMap(ok));
      expect(errors.at(-1)).toContain("statfs");
    }).pipe(Effect.scoped, Effect.provide(liveBoxTest)),
  30_000
);

const expectStarting = Effect.fnUntraced(function* expectStarting(
  status: number,
  retryAfter: string | undefined,
  body: string
) {
  expect(status).toBe(503);
  expect(retryAfter).toMatch(/^[1-9]\d*$/u);
  const { error } = yield* Schema.decodeEffect(Refused)(body);
  expect(error.message).toContain("is starting");
  expect(error.message).toContain("same requestId");
  expect(error).not.toHaveProperty("code");
});

it.effect.each(["local", "signed"] as const)(
  "over the %s link, requests during start-up are refused at once and the same prompt then runs once",
  (mode) =>
    Effect.gen(function* earlyRequests() {
      const fixture = yield* orphanFixture;
      const fs = yield* FileSystem.FileSystem;
      const peonId = "early-prompt";
      const start = yield* heldStart;
      const turns = yield* Ref.make(0);
      const signedLink = mode === "signed";
      const ledgerFile = `${fixture.root}/box-link.sqlite`;
      const { control, pins } = yield* linkFixture(0, ledgerFile);

      const { host, stored } = yield* workerHost(
        signedLink
          ? control.link
          : {
              key: Redacted.value(controlKey),
              mode: "local",
              url: "http://boxes.test.invalid",
            }
      );

      yield* Effect.gen(function* spawnThroughFirstManager() {
        const first = yield* boxServer(fixture, fixture.runner, signedLink);

        const port = signedLink
          ? yield* startServer(
              HttpRouter.serve(
                boxLinkRoutes({
                  controlKey,
                  managerPort: first,
                  pins,
                  spendKey,
                }),
                serverOptions
              ).pipe(Layer.provide(BoxLinkLedger.layer(ledgerFile)))
            )
          : first;

        yield* host()
          .initialize(
            {
              owner: "did:web:owner.test.invalid",
              peonId,
              state: "spawned",
              template: { name: "full", version: 1 },
              updatedAt: 0,
            },
            { ...fullPeonTemplate, workspace: fixture.template.workspace },
            false
          )
          .pipe(
            Effect.provideService(FetchHttpClient.Fetch, loopbackFetch(port))
          );
      }).pipe(Effect.scoped);

      const manager = yield* startingManager(fixture, {
        before: (command) =>
          (command.consumeStdout === undefined
            ? Effect.void
            : Ref.update(turns, (count) => count + 1)
          ).pipe(Effect.andThen(start.hold(command))),
        signedLink,
      });

      const booting = yield* Layer.build(manager.layer).pipe(Effect.forkScoped);
      const managerPort = yield* manager.port;
      const ingress = yield* observedServer(createStartingServer);

      const ingressBooting = yield* Layer.build(
        serveBoxLink({
          controlKey,
          ledger: Layer.unwrap(
            start.released.pipe(Effect.as(BoxLinkLedger.layer(ledgerFile)))
          ),
          makeServer: ingress.makeServer,
          managerPort,
          pins,
          port: 0,
          spendKey,
        })
      ).pipe(Effect.forkScoped);

      const port = signedLink ? yield* ingress.port : managerPort;
      yield* start.held;

      const prompt = host().command("prompt", "early", "PROMPT", {
        text: "work",
      });

      yield* Effect.gen(function* driveWorker() {
        const requests = `${fixture.config.metadata}/${peonId}/requests`;
        const before = yield* fs.readDirectory(requests);

        for (const request of [
          inspectRequest(peonId),
          HttpClientRequest.post(`http://boxes.test.invalid${ADMIT_PATH}`).pipe(
            HttpClientRequest.bearerToken(Redacted.value(spendKey)),
            HttpClientRequest.bodyJsonUnsafe({
              peer: "172.30.212.9",
              tokens: 1,
            })
          ),
        ]) {
          const response = yield* send(port, request);
          yield* expectStarting(
            response.status,
            response.headers["retry-after"],
            yield* response.text
          );
        }

        const fault = yield* prompt.pipe(
          Effect.match({
            onFailure: ({ code, reason }) => ({ code, reason }),
            onSuccess: (report) => ({ code: undefined, reason: report.fault }),
          })
        );

        expect(fault.code).toBeUndefined();
        expect(fault.reason).toContain("HTTP 503");
        expect((yield* stored).value?.pending?.requestId).toBe("early");
        expect((yield* stored).alarm).not.toBeNull();
        expect(yield* fs.readDirectory(requests)).toEqual(before);
        expect(yield* Ref.get(turns)).toBe(0);

        yield* start.release;
        yield* Fiber.join(booting);
        yield* Fiber.join(ingressBooting);

        while ((yield* stored).value?.pending !== null) {
          yield* TestClock.adjust("10 seconds");
          yield* host().idle("alarm");
        }

        expect(yield* prompt).toMatchObject({
          lastTurn: { output: "verdict" },
          state: "idle",
        });
        expect(yield* Ref.get(turns)).toBe(1);
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, loopbackFetch(port))
      );
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "requests sent without a pause while the manager becomes ready all get one answer",
  () =>
    Effect.gen(function* changeover() {
      const fixture = yield* orphanFixture;
      const peonId = "changeover";
      const start = yield* heldStart;
      yield* fixture.orphan(peonId);
      yield* fixture.markIdle(peonId);
      const manager = yield* startingManager(fixture, { before: start.hold });
      const booting = yield* Layer.build(manager.layer).pipe(Effect.forkScoped);
      const port = yield* manager.port;
      yield* start.held;

      const refusedOnce = yield* Effect.forEach([1, 2, 3, 4], () =>
        Deferred.make<undefined>()
      );

      const callers = yield* Effect.forEach(
        refusedOnce,
        Effect.fnUntraced(function* keepAsking(asked) {
          const statuses: number[] = [];

          while (statuses.filter((status) => status !== 503).length < 2) {
            const response = yield* send(port, inspectRequest(peonId));
            yield* response.text;
            statuses.push(response.status);
            yield* Deferred.succeed(asked, undefined);
          }

          return statuses;
        }),
        { concurrency: "unbounded" }
      ).pipe(Effect.forkScoped);

      yield* Effect.forEach(refusedOnce, Deferred.await, { discard: true });
      yield* start.release;
      yield* Fiber.join(booting);

      for (const statuses of yield* Fiber.join(callers)) {
        const ready = statuses.indexOf(200);
        expect(ready).toBeGreaterThan(0);
        expect(new Set(statuses.slice(0, ready))).toEqual(new Set([503]));
        expect(new Set(statuses.slice(ready))).toEqual(new Set([200]));
      }
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "a second manager on the same port and folders fails before it runs any docker command",
  () =>
    Effect.gen(function* secondManager() {
      const fixture = yield* orphanFixture;
      const fs = yield* FileSystem.FileSystem;
      const peonId = "in-use";
      yield* fixture.orphan(peonId);
      yield* fixture.markIdle(peonId);

      const live = yield* startingManager(fixture, {
        before: () => Effect.void,
      });

      yield* Layer.build(live.layer);
      const port = yield* live.port;
      yield* fixture.markRunning(peonId);
      const commands = yield* Ref.make<readonly (readonly string[])[]>([]);

      const second = yield* startingManager(fixture, {
        before: ({ args }) => Ref.update(commands, (seen) => [...seen, args]),
        port,
      });

      const failure = yield* Effect.flip(Layer.launch(second.layer));
      expect(Predicate.isTagged(failure, "ServeError")).toBe(true);
      expect(failure).toMatchObject({ cause: { code: "EADDRINUSE" } });
      expect(yield* Ref.get(commands)).toEqual([]);
      expect(yield* fs.readFileString(fixture.boxFile(peonId))).toContain(
        '"state":"running"'
      );
      expect(
        yield* fs.readFileString(
          `${fixture.root}/fake/mischief-peon-box-${peonId}`
        )
      ).toBe("running");
      expect((yield* send(port, inspectRequest(peonId))).status).toBe(200);
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "a manager whose boxes can't be loaded closes its port and fails instead of staying in start-up",
  () =>
    Effect.gen(function* failedStart() {
      const fixture = yield* orphanFixture;
      const fs = yield* FileSystem.FileSystem;
      const start = yield* heldStart;
      const manager = yield* startingManager(fixture, { before: start.hold });

      const running = yield* Layer.launch(manager.layer).pipe(
        Effect.forkScoped
      );

      const port = yield* manager.port;
      yield* start.held;

      const ask = send(port, inspectRequest("none")).pipe(
        Effect.tap((response) => response.text)
      );

      expect((yield* ask).status).toBe(503);
      yield* fs.remove(fixture.config.metadata, { recursive: true });

      const asking = yield* ask.pipe(
        Effect.forever,
        Effect.flip,
        Effect.forkScoped
      );

      yield* start.release;
      expect(yield* Effect.flip(Fiber.join(running))).toBeInstanceOf(
        BridgeFailure
      );

      for (const { reason } of [
        yield* Fiber.join(asking),
        yield* Effect.flip(ask),
      ]) {
        expect(Predicate.isTagged(reason, "TransportError")).toBe(true);
      }
    }).pipe(Effect.provide(liveBoxTest))
);

const localLink = (key: Redacted.Redacted) =>
  ({
    key: Redacted.value(key),
    mode: "local",
    url: "http://boxes.test.invalid",
  }) as const;

const stoppingManager = Effect.fnUntraced(function* stoppingManager(
  before: (command: Command) => Effect.Effect<void, BridgeFailure>,
  mode: "local" | "signed" = "local"
) {
  const fixture = yield* orphanFixture;
  const fs = yield* FileSystem.FileSystem;
  const signedLink = mode === "signed";
  const manager = yield* startingManager(fixture, { before, signedLink });
  const process = yield* Scope.make("parallel");
  yield* Effect.addFinalizer(() => Scope.close(process, Exit.void));

  yield* Layer.buildWithScope(manager.layer, yield* Scope.fork(process));
  const managerPort = yield* manager.port;
  const ledgerFile = `${fixture.root}/box-link.sqlite`;
  const links = yield* linkFixture(managerPort, ledgerFile);
  const ingress = yield* observedServer(createStartingServer);

  if (signedLink) {
    yield* Layer.buildWithScope(
      serveBoxLink({
        controlKey,
        ledger: BoxLinkLedger.layer(ledgerFile),
        makeServer: ingress.makeServer,
        managerPort,
        pins: links.pins,
        port: 0,
        spendKey,
      }),
      yield* Scope.fork(process)
    );
  }

  const port = signedLink ? yield* ingress.port : managerPort;

  const ask = Effect.fnUntraced(function* ask(
    target: string,
    payload?: Schema.Json,
    operationId?: string
  ) {
    const response = yield* send(
      port,
      yield* signed(
        signedLink ? links.control.link : localLink(controlKey),
        target,
        payload,
        operationId
      )
    );

    return { body: yield* response.text, status: response.status };
  });

  const prompt = (peonId: string, requestId: string) =>
    ask(
      `/v1/boxes/${peonId}/prompt`,
      { requestId, text: requestId },
      requestId
    );

  const spend = Effect.fnUntraced(function* spend(
    path: typeof ADMIT_PATH | typeof RECORD_PATH,
    payload: Schema.Json,
    operationId: string
  ) {
    const response = yield* send(
      port,
      yield* signed(
        signedLink ? links.spend.link : localLink(spendKey),
        path,
        payload,
        operationId
      )
    );

    return { body: yield* response.text, status: response.status };
  });

  return {
    ...fixture,
    ask,
    port: manager.port,
    container: (peonId: string) =>
      fs.readFileString(`${fixture.root}/fake/mischief-peon-box-${peonId}`),
    prompt,
    spend,
    receipt: (peonId: string, requestId: string) =>
      fixture
        .receiptFile(peonId, requestId)
        .pipe(Effect.flatMap((file) => fs.readFileString(file))),
    spawn: (peonId: string) =>
      ask(
        "/v1/boxes",
        { ...fixture.create(peonId), requestId: `create-${peonId}` },
        `create-${peonId}`
      ).pipe(
        Effect.tap(({ status }) =>
          Effect.sync(() => {
            expect(status).toBe(200);
          })
        )
      ),
    state: (peonId: string) =>
      fs.readFileString(fixture.boxFile(peonId)).pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Metadata))),
        Effect.map(({ state }) => state)
      ),
    stop: Effect.gen(function* stopServing() {
      const stopping = yield* Scope.close(process, Exit.void).pipe(
        Effect.forkScoped({ startImmediately: true })
      );

      yield* ask("/v1/boxes/none").pipe(
        Effect.flip,
        Effect.eventually,
        Effect.provide(Layer.fresh(NodeHttpClient.layerUndici))
      );

      return stopping;
    }),
  };
});

const boxOf = ({ args }: Command) =>
  args
    .find((arg) => arg.startsWith("mischief-peon-box-"))
    ?.slice("mischief-peon-box-".length) ?? "";

const eightBoxes = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `box-${n}`);

const eightTurns = Effect.fnUntraced(function* eightTurns(
  onStop: (peonId: string) => Effect.Effect<void, BridgeFailure>
) {
  const started = yield* Ref.make(0);
  const all = yield* Deferred.make<undefined>();

  const manager = yield* stoppingManager((command) => {
    if (command.consumeStdout !== undefined) {
      return Ref.updateAndGet(started, (count) => count + 1).pipe(
        Effect.tap((count) =>
          count === eightBoxes.length
            ? Deferred.succeed(all, undefined)
            : Effect.void
        ),
        Effect.andThen(Effect.never)
      );
    }

    return command.args[0] === "stop" ? onStop(boxOf(command)) : Effect.void;
  });

  yield* Effect.forEach(eightBoxes, manager.spawn, { discard: true });

  const callers = yield* Effect.forEach(
    eightBoxes,
    (peonId) => manager.prompt(peonId, "turn"),
    { concurrency: "unbounded" }
  ).pipe(Effect.forkScoped);

  yield* Deferred.await(all);

  return { ...manager, callers };
});

it.effect(
  "eight running turns are stopped side by side at shutdown, then parked and recorded as cut off",
  () =>
    Effect.gen(function* eightStops() {
      const stops = yield* Ref.make(0);
      const allStopping = yield* Deferred.make<undefined>();
      const release = yield* Deferred.make<undefined>();

      const manager = yield* eightTurns(() =>
        Ref.updateAndGet(stops, (count) => count + 1).pipe(
          Effect.tap((count) =>
            count === eightBoxes.length
              ? Deferred.succeed(allStopping, undefined)
              : Effect.void
          ),
          Effect.andThen(Deferred.await(release))
        )
      );

      const stopping = yield* manager.stop;
      yield* TestClock.adjust("19 seconds");
      expect(yield* Ref.get(stops)).toBe(0);
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(allStopping);

      for (const peonId of eightBoxes) {
        expect(yield* manager.state(peonId)).toBe("running");
        expect(yield* manager.receipt(peonId, "turn")).not.toContain("error");
      }

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(stopping);

      for (const peonId of eightBoxes) {
        expect(yield* manager.container(peonId)).toBe("stopped");
        expect(yield* manager.state(peonId)).toBe("suspended");
        expect(yield* manager.receipt(peonId, "turn")).toContain(
          '"status":504'
        );
      }

      for (const { body, status } of yield* Fiber.join(manager.callers)) {
        expect(status).toBe(503);
        expect(body).not.toContain('"code"');
      }
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect.each(["hangs", "is refused"] as const)(
  "at shutdown, a container stop that %s leaves that turn open for the next start and the other seven recorded",
  (ending) =>
    Effect.gen(function* oneStuckStop() {
      const stuck = "box-3";
      const release = yield* Deferred.make<undefined>();

      const manager = yield* eightTurns((peonId) => {
        if (peonId !== stuck) {
          return Effect.void;
        }

        return ending === "hangs"
          ? Deferred.await(release)
          : Effect.fail(refusal("Docker refused to stop it.", 503));
      });

      const stopping = yield* manager.stop;
      yield* TestClock.adjust("20 seconds");

      for (const peonId of eightBoxes) {
        if (peonId !== stuck) {
          yield* manager
            .state(peonId)
            .pipe(Effect.repeat({ until: (state) => state === "suspended" }));
          yield* manager
            .receipt(peonId, "turn")
            .pipe(
              Effect.repeat({ until: (text) => text.includes('"status":504') })
            );
        }
      }

      if (ending === "is refused") {
        yield* Fiber.join(stopping);
      }

      expect(yield* manager.state(stuck)).toBe("running");
      expect(yield* manager.receipt(stuck, "turn")).toBe(
        JSON.stringify({ requestId: "turn" })
      );
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect("a turn that finishes while the manager waits keeps its result", () =>
  Effect.gen(function* finishedInTime() {
    const started = yield* Deferred.make<undefined>();
    const finish = yield* Deferred.make<undefined>();

    const manager = yield* stoppingManager(({ consumeStdout }) =>
      consumeStdout === undefined
        ? Effect.void
        : Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(finish))
          )
    );

    yield* manager.spawn("in-time");

    const caller = yield* manager
      .prompt("in-time", "turn")
      .pipe(Effect.forkScoped);

    yield* Deferred.await(started);
    const stopping = yield* manager.stop;
    yield* TestClock.adjust("19 seconds");
    yield* Deferred.succeed(finish, undefined);
    const { body, status } = yield* Fiber.join(caller);
    expect(status).toBe(200);
    expect(body).toContain("verdict");
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(stopping);
    expect(yield* manager.state("in-time")).toBe("idle");
    expect(yield* manager.receipt("in-time", "turn")).toContain("verdict");
  }).pipe(Effect.provide(liveBoxTest))
);

it.effect.each(["export", "destroy"] as const)(
  "at shutdown, a running %s is finished and answered",
  (action) =>
    Effect.gen(function* finishedAction() {
      const armed = yield* Ref.make(false);
      const held = yield* Deferred.make<undefined>();
      const finish = yield* Deferred.make<undefined>();
      const last = action === "destroy" ? "rm" : "stop";

      const manager = yield* stoppingManager(({ args }) =>
        Ref.get(armed).pipe(
          Effect.flatMap((hold) =>
            hold && args[0] === last
              ? Deferred.succeed(held, undefined).pipe(
                  Effect.andThen(Deferred.await(finish))
                )
              : Effect.void
          )
        )
      );

      const peonId = "leaving";
      yield* manager.spawn(peonId);
      yield* manager.prompt(peonId, "turn");
      const exporting = manager.ask(`/v1/boxes/${peonId}/export`, {});

      if (action === "destroy") {
        expect((yield* exporting).status).toBe(200);
      }

      yield* Ref.set(armed, true);

      const caller = yield* (
        action === "export"
          ? exporting
          : send(
              yield* manager.port,
              HttpClientRequest.delete(
                `http://boxes.test.invalid/v1/boxes/${peonId}`
              ).pipe(
                HttpClientRequest.bearerToken(controlKey),
                HttpClientRequest.bodyJsonUnsafe({
                  discardWorkspace: true,
                  requestId: "destroy",
                })
              )
            ).pipe(
              Effect.flatMap((response) =>
                response.text.pipe(
                  Effect.map((body) => ({ body, status: response.status }))
                )
              )
            )
      ).pipe(Effect.forkScoped);

      yield* Deferred.await(held);
      const stopping = yield* manager.stop;
      yield* TestClock.adjust("19 seconds");
      yield* Deferred.succeed(finish, undefined);
      const { body, status } = yield* Fiber.join(caller);
      expect(status).toBe(200);
      expect(body).toContain("exportReceipt");
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(stopping);
      expect(yield* manager.state(peonId)).toBe(
        action === "destroy" ? "destroyed" : "suspended"
      );
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect.each(["local", "signed"] as const)(
  "over the %s link, a request on an open connection is refused at once during shutdown, while running turns can still book model use",
  (mode) =>
    Effect.gen(function* lateRequests() {
      const inspecting = yield* Ref.make(0);
      const allInspecting = yield* Deferred.make<undefined>();
      const answer = yield* Deferred.make<undefined>();
      const running = yield* Deferred.make<undefined>();
      const stopHeld = yield* Deferred.make<undefined>();
      const release = yield* Deferred.make<undefined>();
      const turns = yield* Ref.make(0);
      const fs = yield* FileSystem.FileSystem;

      const manager = yield* stoppingManager((command) => {
        if (command.consumeStdout !== undefined) {
          return Ref.update(turns, (count) => count + 1).pipe(
            Effect.andThen(Deferred.succeed(running, undefined)),
            Effect.andThen(Effect.never)
          );
        }

        if (command.args[0] === "inspect" && boxOf(command) === "asked") {
          return Ref.updateAndGet(inspecting, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 3
                ? Deferred.succeed(allInspecting, undefined)
                : Effect.void
            ),
            Effect.andThen(Deferred.await(answer))
          );
        }

        return command.args[0] === "stop"
          ? Deferred.succeed(stopHeld, undefined).pipe(
              Effect.andThen(Deferred.await(release))
            )
          : Effect.void;
      }, mode);

      yield* manager.spawn("asked");
      yield* manager.spawn("busy");
      yield* fs.writeFileString(
        `${manager.root}/network-inventory`,
        JSON.stringify({
          "container-busy": {
            IPv4Address: "172.30.212.9/24",
            Name: "mischief-peon-box-busy",
          },
        })
      );
      yield* manager.prompt("busy", "turn").pipe(Effect.forkScoped);
      yield* Deferred.await(running);

      const connections = yield* Effect.forEach([1, 2, 3], () =>
        Layer.build(
          Layer.fresh(NodeHttpClient.layerUndiciOptions({ connections: 1 }))
        )
      );

      const inspections = yield* Effect.forEach(
        connections,
        (connection) =>
          manager.ask("/v1/boxes/asked").pipe(Effect.provide(connection)),
        { concurrency: "unbounded" }
      ).pipe(Effect.forkScoped);

      yield* Deferred.await(allInspecting);
      const stopping = yield* manager.stop;
      yield* Deferred.succeed(answer, undefined);

      for (const { status } of yield* Fiber.join(inspections)) {
        expect(status).toBe(200);
      }

      const [waiting, spending, late] = connections;

      if (
        waiting === undefined ||
        spending === undefined ||
        late === undefined
      ) {
        return yield* Effect.die("Expected three open connections");
      }

      const refused = manager.prompt("asked", "late");
      const first = yield* refused.pipe(Effect.provide(waiting));
      expect(first.status).toBe(503);
      expect(first.body).toContain("is stopping");
      expect(first.body).toContain("same requestId");
      expect(first.body).not.toContain('"code"');

      const receipt = "9e4c0c2c-7d53-4c0e-9d4b-0d3a4c1b2a10";

      const permit = yield* manager
        .spend(
          ADMIT_PATH,
          {
            outputTokens: 10,
            peer: "172.30.212.9",
            requestId: receipt,
            tokens: 1,
          },
          receipt
        )
        .pipe(Effect.provide(spending));

      expect(permit.status).toBe(200);
      expect(permit.body).toContain(receipt);

      const booked = yield* manager
        .spend(RECORD_PATH, { receipt, settled: true, tokens: 7 }, "record")
        .pipe(Effect.provide(spending));

      expect(booked).toEqual({ body: '{"allowed":true}', status: 200 });

      yield* TestClock.adjust("20 seconds");
      yield* Deferred.await(stopHeld);
      const second = yield* refused.pipe(Effect.provide(late));
      expect(second).toEqual(first);
      expect(yield* Ref.get(turns)).toBe(1);
      expect(
        yield* fs.exists(yield* manager.receiptFile("asked", "late"))
      ).toBe(false);
      yield* Deferred.succeed(release, undefined);

      return yield* Fiber.join(stopping);
    }).pipe(Effect.provide(liveBoxTest))
);

it.effect(
  "a model call waits until every container change is done, then looks its box up again",
  () =>
    Effect.gen(function* sharedAddress() {
      const fixture = yield* orphanFixture;
      const fs = yield* FileSystem.FileSystem;
      const stops = yield* Ref.make(0);
      const both = yield* Deferred.make<undefined>();

      const releases = {
        first: yield* Deferred.make<undefined>(),
        second: yield* Deferred.make<undefined>(),
      };

      const inventory = (peonId: string) =>
        fs.writeFileString(
          `${fixture.root}/network-inventory`,
          JSON.stringify({
            [`container-${peonId}`]: {
              IPv4Address: "172.30.212.9/24",
              Name: `mischief-peon-box-${peonId}`,
            },
          })
        );

      yield* Effect.gen(function* twoStops() {
        const boxes = yield* Boxes;

        for (const peonId of ["first", "second", "third"]) {
          yield* boxes.create(fixture.create(peonId));
        }

        const suspend = (peonId: string) =>
          boxes
            .act({ action: "suspend", peonId, requestId: "suspend" })
            .pipe(Effect.forkScoped);

        yield* inventory("first");
        expect(yield* boxes.ownerAt("172.30.212.9")).toMatchObject({
          peonId: "first",
        });

        const first = yield* suspend("first");
        const second = yield* suspend("second");
        yield* Deferred.await(both);

        const owner = yield* boxes
          .ownerAt("172.30.212.9")
          .pipe(Effect.forkScoped({ startImmediately: true }));

        yield* Deferred.succeed(releases.first, undefined);
        yield* Fiber.join(first);
        yield* boxes.inspect("third");
        expect(owner.pollUnsafe()).toBeUndefined();
        yield* inventory("third");
        yield* Deferred.succeed(releases.second, undefined);
        yield* Fiber.join(second);
        expect(yield* Fiber.join(owner)).toMatchObject({ peonId: "third" });
      }).pipe(
        Effect.provide(
          fixture.restart((command) => {
            const peonId = boxOf(command);

            return command.args[0] === "stop" &&
              (peonId === "first" || peonId === "second")
              ? Ref.updateAndGet(stops, (count) => count + 1).pipe(
                  Effect.tap((count) =>
                    count === 2
                      ? Deferred.succeed(both, undefined)
                      : Effect.void
                  ),
                  Effect.andThen(Deferred.await(releases[peonId]))
                )
              : Effect.void;
          })
        )
      );
    }).pipe(Effect.provide(liveBoxTest))
);
