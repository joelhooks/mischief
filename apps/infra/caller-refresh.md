# Refresh the celld caller file

Run from the Mischief checkout with the existing celld settings loaded. `MISCHIEF_STATE_DIR` must point to the existing external Alchemy state. Use absolute paths for every input file and directory.

**Do not run `ratking snapshot` from a refresh or on a schedule until the rats-nest desk confirms the guard has landed.** The command is not lease-free: `identity.listRetired` validates each retired row against its mailbox cell (Rat King `apps/mailbox/src/issuer-object.ts:117–121`). Use the bundle handed over by the rats-nest desk instead.

- `CALLER_ARCHIVE`: an existing, private, durable directory outside the repo. Do not use `/tmp`.
- `PREVIOUS_CALLERS_FILE`: the trusted file used in the current deployment. Copy it into the archive before planning so rollback does not depend on a mutable path.
- `LEGACY_CALLERS_FILE`: the original trusted seed with existing grants. Do not use a previous generated file as the seed.
- `SNAPSHOT_DIR`: the rats-nest desk's snapshot bundle directory, handed over by path with its original `manifest.json` receipt.
- `RESERVED_PUBLIC_FILE`: the rats-nest desk's fleet-only public `DID_DOCUMENTS` array, handed over separately by path.
- `EXTRA_PUBLIC_FILE`: public `[{"name":"…","document":{…}}]` entries for callers missing from the directory. This is a stopgap until Rat King backfills the old rows and includes reserved names in snapshots. `switchboard` and `pennywise-owner` are bare reserved DIDs from `DID_DOCUMENTS`, not extras. The generator refuses the bare form in extras.

## Pre-deploy dry run on real inputs

Use the snapshot and reserved documents handed over by the rats-nest desk, the real nine-document extras file, and the real legacy seed. Archive the bundle and reserved file byte for byte. Keep their SHA-256 hashes in `$RUN_DIR/input-sha256.txt` alongside the original manifest. The generator checks that the seed passes and prints the caller counts. The `jq` checks below verify that the seed and its grants are unchanged, all nine distinct extra DIDs are present, the extras account for exactly the DIDs absent from the other inputs, and both bare reserved DIDs are present in the reserved input and the output. If a check fails, stop and reconcile against the pinned inputs. Never lower the count to make the check pass.

Keep `$RUN_DIR/dry-run-receipt.md` in the private archive. Record one provenance line per extra and reserved document: name, DID, public key fingerprint, operator `ratking resolve` result as the source, and resolution date. Where possible, compare the resolved public key with the key the agent signs with today and record the result. If you cannot verify the current signing key, say so. Never record private key material.

```sh
set -eu
for input in "$CALLER_ARCHIVE" "$MISCHIEF_STATE_DIR" "$PREVIOUS_CALLERS_FILE" \
  "$LEGACY_CALLERS_FILE" "$SNAPSHOT_DIR" "$RESERVED_PUBLIC_FILE" "$EXTRA_PUBLIC_FILE"; do
  case "$input" in
    /*) ;;
    *) printf 'Expected an absolute input path: %s\n' "$input" >&2; exit 1 ;;
  esac
done
umask 077
RUN_DIR=$(mktemp -d "$CALLER_ARCHIVE/refresh.XXXXXXXX")
install -m 600 "$PREVIOUS_CALLERS_FILE" "$RUN_DIR/previous-callers.json"
mkdir -m 700 "$RUN_DIR/snapshot"
for file in manifest.json names.json retired.json issuers.json; do
  install -m 600 "$SNAPSHOT_DIR/$file" "$RUN_DIR/snapshot/$file"
  cmp "$SNAPSHOT_DIR/$file" "$RUN_DIR/snapshot/$file"
done
install -m 600 "$RESERVED_PUBLIC_FILE" "$RUN_DIR/reserved.json"
cmp "$RESERVED_PUBLIC_FILE" "$RUN_DIR/reserved.json"
(cd "$RUN_DIR" && sha256sum snapshot/manifest.json snapshot/names.json \
  snapshot/retired.json snapshot/issuers.json reserved.json > input-sha256.txt)
install -m 600 "$EXTRA_PUBLIC_FILE" "$RUN_DIR/extras.json"
mise exec pnpm@11.3.0 -- pnpm --filter @mischief/infra generate-callers \
  "$RUN_DIR/snapshot" "$LEGACY_CALLERS_FILE" "$RUN_DIR/callers.json" \
  "$RUN_DIR/reserved.json" "$RUN_DIR/extras.json"
jq -en --slurpfile seed "$LEGACY_CALLERS_FILE" --slurpfile generated "$RUN_DIR/callers.json" \
  '$generated[0][0:($seed[0] | length)] == $seed[0]'
jq -en --slurpfile extras "$RUN_DIR/extras.json" --slurpfile generated "$RUN_DIR/callers.json" \
  '($extras[0] | map(.document.id) | unique) as $expected |
   ($generated[0] | map(.id)) as $actual |
   ($expected | length) == 9 and (($expected - $actual) | length) == 0'
jq -en --slurpfile seed "$LEGACY_CALLERS_FILE" --slurpfile reserved "$RUN_DIR/reserved.json" \
  --slurpfile directory "$RUN_DIR/snapshot/names.json" --slurpfile extras "$RUN_DIR/extras.json" \
  --slurpfile generated "$RUN_DIR/callers.json" \
  '((($seed[0] + $reserved[0]) | map(.id)) + ($directory[0].names | map(.did)) | unique) as $other |
   (($generated[0] | map(.id) | unique) - $other) == ($extras[0] | map(.document.id) | unique)'
jq -en --slurpfile reserved "$RUN_DIR/reserved.json" --slurpfile generated "$RUN_DIR/callers.json" \
  '(["switchboard", "pennywise-owner"] | map("did:web:\(.).ratking-fleet.invalid")) as $required |
   ($required - ($reserved[0] | map(.id))) == [] and ($required - ($generated[0] | map(.id))) == []'
export MISCHIEF_TARGET=celld ALCHEMY_TELEMETRY_DISABLED=1 MISCHIEF_ONLINE_PLAN=false
export MISCHIEF_CALLERS_FILE="$RUN_DIR/callers.json"
export MISCHIEF_PLAN_OUT="$RUN_DIR/plan.json"
mise exec pnpm@11.3.0 -- pnpm --filter @mischief/infra plan
```

Read the skipped ephemeral caller list on stderr during the dry run. Stop if any listed name belongs to a real desk or worker.

Inspect `$RUN_DIR/plan.json`. It must show only the caller allowlist update. Stop before deploy if it shows any unrelated change, deletion, or replacement. This is the real-bytes check; the repository tests use synthetic data.

The plan driver reads `MISCHIEF_ONLINE_PLAN` in [`plan.ts:37`](./plan.ts#L37) and `MISCHIEF_PLAN_OUT` in [`plan-runtime.ts:109`](./plan-runtime.ts#L109). The caller config reads `MISCHIEF_CALLERS_FILE` in [`callers.ts:130`](./callers.ts#L130).

Keep the desk's original manifest unchanged. It verifies file integrity, not origin, and cannot tell you whether an issuer is missing. If either desk-produced input or the manifest is missing, stop and ask the rats-nest desk for the handoff. Do not recapture the snapshot yourself.

## Request-time admission on celld

`MISCHIEF_FLEET_ADMISSION=off` is the default. On a separately approved rollout, set `MISCHIEF_FLEET_ADMISSION=on` only against a Rat King endpoint with directory views cut over. The Worker uses its existing `MISCHIEF_IDENTITY`, `MISCHIEF_MAILBOX_DID`, and `MISCHIEF_MAILBOX_URL` bindings. If Rat King reverts to bootstrap lookup, turn Mischief admission off first: the no-wake guarantee for unregistered DIDs requires the directory registration check that runs after cutover. Leave `MISCHIEF_FLEET_DEFAULTS` empty to use the shipped matrix, or set this JSON explicitly:

```json
{
  "everyone": [
    "submitPlan",
    "inspectRun",
    "createSchedule",
    "inspectSchedule",
    "completeSchedule",
    "thinkStatus",
    "inspectDeskWake",
    "openApi"
  ],
  "desks": ["armWatch"]
}
```

The singleton fleet-directory object shares work per DID and caps provider lookup sequences at four in flight per deployment. A shared token bucket starts with eight lookups and refills at two per second. Each DID can start two lookups in a one-minute window; exhausted slots or tokens return 503 with `Retry-After: 1`. The 1,024-entry cache remembers only validated public documents from Rat King for ten minutes, even if the first signature fails. Authentication still checks every request's signature and replay claim. A rejected cached key can refresh once per minute, subject to both budgets; a key that no caller has verified waits one minute from its fetch before it can trigger another lookup. The provider is still authoritative. Mischief requires a direct Rat King name route to the same DID and invalidates a cached document on a definitive standing or registration denial. A hot entry can outlive retirement by up to ten minutes. The cache and budgets reset after restart.

Even an off rollout adds the `FleetDirectory` class and binding, migration `v8-fleet-directory`, and the three fleet config vars. Flag-off requests do not use the fleet directory or create a fleet mail-policy table. Existing admitted runs and schedules still read and enforce their stored restriction. A custom celld entry must export `FleetDirectory` from `planRunWorker` alongside its other classes. To roll back admission, set `MISCHIEF_FLEET_ADMISSION=off` on the next approved config rollout. This restores static request authentication without removing the class, binding, migration, or vars.

Turning admission off does not cancel existing schedules or watches. Before rollback, have each affected owner with explicit watch-management grants send authenticated `listWatches` with `{}` and `cancelWatch` with `{"watchId":"<id>","requestId":"<unique-id>"}` for each watch to stop. There is no schedule-list capability: recover `scheduleId` from the owner's create receipts, use `inspectSchedule` with `{"scheduleId":"<id>"}`, then send `completeSchedule` with the same body. If admission is already off, the owner needs an explicit caller entry to reach its schedules, and an explicit watch grant to manage its watches; a listed Switchboard with the watch grant can manage other owners' watches. Durable wakes do not go back through Worker authentication. Fleet-created runs and schedules retain their self-only caller mail policy after rollback.

With admission on, new non-ephemeral desks and workers no longer need routine caller-file refreshes for default access. Keep explicit entries for exceptions, pinned keys, and wider grants: they always win, even when Rat King is unavailable. The refresh procedure above still applies when changing explicit callers or running with the flag off.

## Document-only caller access

Set build-time `MISCHIEF_ADMISSION_RESERVED_NAMES` to a comma-separated list of any additional reserved names and aliases. Before rollout, reconcile `runtime.RAT_KING_ISSUER_RESERVED` in `rat-king-infra` (`state/fleet/stage.json`) with the `reserved` map in the Rat King client configuration (`~/.config/rat-king/pi.json`). Admission has no alias enumeration. It always refuses the built-in list (including `ship`, the `operator` alias), `mischief/worker`, and configured hold-alarm targets unless the caller is listed explicitly.

Request-time callers must have a scoped `did:web:<project>.<row>.pi.ratking-fleet.invalid` identity and pass the same probe, canary and auto-named Pi exclusions as the offline generator. Host, phone, Muster owner, and other non-agent identities cannot trigger a lookup. A 404 `NotRegistered` from `getPeerDocument` returns a typed 401 without caching the miss. A caller that registers can retry immediately if lookup capacity permits. Other 404s, upstream 5xx responses, malformed responses and timeouts return 503 and are not cached. Listed callers bypass discovery in either flag state.

Document-only callers can use `submitPlan`, `inspectRun`, schedules, `thinkStatus`, `inspectDeskWake`, and `openApi`. `inspectRun` grants only inspection. `answerRun`, `abortRun`, `resumeRun`, and `reviseRun` require individually configured fleet grants and are not enabled by default. Revisions repeat the self-only reach check. Fleet callers cannot call `deliverReply` or `extendRun`. Direct reply refusals go in the public reply audit; signed replies go through Postbox. `inspectDeskWake` is self-only, and `thinkStatus` returns a fixed `host: {"model":"redacted","wired":false}` placeholder for fleet callers. Caller mail is self-only and the per-caller think cap applies. Peon box capabilities are not included. Listed callers need an explicit watch grant. For request-time callers, only Muster-style desk names (including rows ending in `-desk`) get `armWatch` by default. It grants arming only. `listWatches`, `inspectWatch`, `cancelWatch`, and `completeWatch` require separate fleet desk grants. Watch ownership and self-only mail still apply.

The bundle stays at `$RUN_DIR/snapshot`. Use `$RUN_DIR/callers.json` for the reviewed plan and any separately approved deploy. For rollback, set `MISCHIEF_CALLERS_FILE` to `$RUN_DIR/previous-callers.json`, set `MISCHIEF_PLAN_OUT` to `$RUN_DIR/rollback-plan.json`, and run the same offline plan before seeking approval.
