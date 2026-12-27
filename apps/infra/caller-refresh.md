# Refresh the celld caller file

Run from the Mischief checkout with the existing celld settings loaded. `MISCHIEF_STATE_DIR` must point to the existing external Alchemy state. Use absolute paths for every input file and directory.

Use the bundle handed over by the rats-nest desk. Rat King's [`identity.listRetired`](https://github.com/joelhooks/rat-king/commit/63caca438c7b059769e84f1f42180972b0153d73) now reads the issuer's retirement table rather than checking each entry's mailbox cell.

- `CALLER_ARCHIVE`: an existing, private, durable directory outside the repo. Do not use `/tmp`.
- `PREVIOUS_CALLERS_FILE`: the trusted file used in the current deployment. Copy it into the archive before planning so rollback does not depend on a mutable path.
- `LEGACY_CALLERS_FILE`: the original trusted seed with existing grants. Do not use a previous generated file as the seed.
- `SNAPSHOT_DIR`: the rats-nest desk's snapshot bundle directory, handed over by path with its original `manifest.json` receipt.
- `RESERVED_PUBLIC_FILE`: the rats-nest desk's fleet-only public `DID_DOCUMENTS` array, handed over separately by path.
- `EXTRA_PUBLIC_FILE`: public `[{"name":"…","document":{…}}]` entries for callers missing from the directory. This is a stopgap until Rat King backfills the old rows and includes reserved names in snapshots. `switchboard` and `pennywise-owner` are bare reserved DIDs from `DID_DOCUMENTS`, not extras. The generator refuses the bare form in extras.

## Scoped static callers

Put `mischief.lxms` in the trusted seed entry, not a snapshot, reserved, or extras file. Generated additions do not carry authority metadata. Omitting `lxms` allows all static routes, subject to each route's own policy checks. At build time the config decoder rejects empty lists and names outside the Worker's static route table. At runtime the Worker ignores names it does not recognize so a rollback does not lock out other callers. An explicit list that is empty or contains only unknown names grants no routes, including `openApi`. Malformed JSON, invalid caller documents and `lxms` values other than arrays of strings still invalidate the entire caller configuration.

The Rat King wake operator's public document must carry `"mischief":{"lxms":["sh.mschf.mischief.inspectDeskWake"]}`. The config decoder deliberately refuses a missing or broader grant for the privileged operator DID: it must never enter the static caller set unscoped. Keep the public key provenance with the private caller review inputs, and verify the current signing key before deployment. Lookup-evidence mode remains mutually exclusive with listing the operator as a desk-wake caller.

Install and verify a Worker that enforces `lxms` with the old caller file first. Only then plan the caller-file change separately: the offline plan should differ only in the Worker config. Older Workers ignore `lxms` and would give the operator ordinary caller access. Before reverting to a Worker that ignores `lxms`, remove every static caller row that carries `lxms`, not just the operator row. Verify each removed caller is refused for its previously blocked methods before downgrading, and repeat the checks after the downgrade. Never strip only `lxms` from a row to roll back: that would widen the caller's access.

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

`MISCHIEF_FLEET_ADMISSION=off` is the default. On a separately approved rollout, set `MISCHIEF_FLEET_ADMISSION=on` only against a Rat King endpoint that enforces registration: its directory cutover is on, in degraded or projected mode, not bootstrap. The projected `listNames` and `listRetired` views are not required; admission only uses the registration check on `getPeerDocument`. The Worker uses its existing `MISCHIEF_IDENTITY`, `MISCHIEF_MAILBOX_DID`, and `MISCHIEF_MAILBOX_URL` bindings. If Rat King reverts to bootstrap lookup, turn Mischief admission off first: the no-wake guarantee for unregistered DIDs requires the directory registration check that runs after cutover. Leave `MISCHIEF_FLEET_DEFAULTS` empty to use the shipped matrix, or set this JSON explicitly:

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

Before serving any unlisted caller, the singleton `FleetDirectory` confirms that Rat King enforces registration (degraded or projected mode; the code's name `probeProjectedDirectory` predates that distinction). It signs a `getPeerDocument` for a fresh random probe DID. Only a 404 with the typed `NotRegistered` error confirms that Rat King checks registration before touching candidate mailboxes. A templated document, another 404, a signer failure, an outage, or a timeout returns 503 `FleetDirectoryUnconfirmed` to unlisted callers without looking up their DIDs. The object shares one probe. It holds a confirmation or a definitive non-projected response for 60 seconds, and keeps admission closed for 10 seconds after a transport error, upstream 5xx, or timeout. `Retry-After` gives the remaining hold in whole seconds. Listed callers do not use the probe. In bootstrap, the probe itself can wake one random mailbox per period on a running object. A restart checks again; a mode change can take up to a minute to register. Keep the turn-off-first rollback rule. If Rat King adds a typed directory-mode field, replace `probeProjectedDirectory` in `apps/worker/src/fleet-peer.ts` with that check.

The directory shares lookups per DID. At most four sequences run at once, and the bucket starts at eight tokens and refills at two per second. Cold lookups can use at most three slots and must leave two tokens for verified DIDs. A reject-triggered refresh of a verified key must leave one token for a verified DID whose cached key expired. All lookups still share the slot cap. Each DID can start two lookups per minute; exhausted slots or tokens return 503 with `Retry-After: 1`. A spread of previously unknown DIDs can still exhaust the cold share. The celld ingress does not give this Worker a trusted client address, so it does not key limits on request headers.

The object stores verified and unproved public documents in separate 1,024-entry caches for ten minutes. A successful signature and replay check promotes an entry; unproved documents cannot evict other DIDs' verified keys. A proved key can refresh on rejection. An unproved key waits at least one minute after fetch. Refreshes that return the same authentication keys double the wait up to ten minutes. Only a changed signing key resets the backoff. A successful login with the same key and a transient provider failure both leave the cooldown alone. A signature rejection during that wait returns 503 `FleetKeyRefreshCoolingDown` with `Retry-After` set to the remaining wait in seconds. A caller with the wrong key may see that 503 until the next successful lookup confirms the rejection. Rotation that changes the key ID, rather than the signing key under the same ID, still waits for cache expiry. Rat King is still authoritative: Mischief requires a direct name route to the same DID, uses a changed key on refresh, and drops cached keys on definitive standing or registration denial. A hot entry can outlive retirement by up to ten minutes. The probe result, caches and budgets reset on restart.

Even an off rollout adds the `FleetDirectory` class and binding, migration `v8-fleet-directory`, and the fleet config vars. Flag-off requests do not use the fleet directory or create a fleet mail-policy table. Existing admitted runs and schedules still read and enforce their stored restriction. A custom celld entry must export `FleetDirectory` from `planRunWorker` alongside its other classes. To roll back admission, set `MISCHIEF_FLEET_ADMISSION=off` on the next approved config rollout. This restores static request authentication without removing the class, binding, migration, or vars.

Turning admission off does not cancel existing schedules or watches. Before rollback, have each affected owner with explicit watch-management grants send authenticated `listWatches` with `{}` and `cancelWatch` with `{"watchId":"<id>","requestId":"<unique-id>"}` for each watch to stop. There is no schedule-list capability: recover `scheduleId` from the owner's create receipts, use `inspectSchedule` with `{"scheduleId":"<id>"}`, then send `completeSchedule` with the same body. If admission is already off, the owner needs an explicit caller entry to reach its schedules, and an explicit watch grant to manage its watches; a listed Switchboard with the watch grant can manage other owners' watches. Durable wakes do not go back through Worker authentication. Fleet-created runs and schedules retain their self-only caller mail policy after rollback.

With admission on, newly registered desks and workers no longer need routine caller-file refreshes for default access. Keep explicit entries for exceptions, pinned keys, and wider grants: they always win, even when Rat King is unavailable. The refresh procedure above still applies when changing explicit callers or running with the flag off.

## Credential scan for listed callers

Directory callers are refused when a submission looks like it carries a credential. Listed callers never are. `MISCHIEF_LISTED_SCAN` decides whether their submissions are scanned at all:

- `off` is the default. Nothing is scanned.
- `log` scans `submitPlan`, `createSchedule` and `reviseRun` after the response is ready, and writes one `Listed submission scan` line for each submission, clean ones included. Every request gets the same answer as with `off`. It needs an end time in `MISCHIEF_LISTED_SCAN_UNTIL`.

`MISCHIEF_LISTED_SCAN_UNTIL` is a UTC time like `2027-01-09T04:00:00Z`. From that moment the Worker behaves as with `off`, without a new rollout. With `log`, the build fails if the time is missing, unreadable or more than 21 days away. A time in the past is allowed and means off. With `off` the setting is ignored.

The first submission after the end leaves one line, `The listed scan window ended at` and the time, once each time the Worker starts. To scan for longer, set a new time and roll out again.

Any other value of `MISCHIEF_LISTED_SCAN` fails the build. To turn it on or off, set the variables and roll out the config like any other setting. No class, binding or migration changes. Read the lines in the celld journal; `apps/worker/PROVENANCE.md` explains each field.

## Document-only caller access

Set build-time `MISCHIEF_ADMISSION_RESERVED_NAMES` to a comma-separated list of any additional reserved names and aliases. Before rollout, reconcile `runtime.RAT_KING_ISSUER_RESERVED` in `rat-king-infra` (`state/fleet/stage.json`) with the `reserved` map in the Rat King client configuration (`~/.config/rat-king/pi.json`). Admission has no alias enumeration. It always refuses the built-in list (including `ship`, the `operator` alias), `mischief/worker`, and configured hold-alarm targets unless the caller is listed explicitly.

Reconciled with the rats-nest desk on 2026-12-01: the live issuer reserves `claude-bridge-owner`, `cliproxy-owner`, `ernestine`, `joel`, `joel-iphone`, `joel-phone`, `mailbox`, `operator`, `pennywise-owner`, `servo`, `ship` and `switchboard`. The client maps `joel-phone` to `joel-iphone`, `ship` to `operator`, `servo` to `pennywise-owner` and `ernestine` to `switchboard`. So set `MISCHIEF_ADMISSION_RESERVED_NAMES=ernestine,joel,joel-phone` for the rollout. Keep the built-in `rubicon-fitness-owner` and `titan` even though Rat King no longer reserves them: an extra refusal costs nothing. Bare names are already refused by the scoped-DID check, so this list is a second guard.

Request-time callers must have a scoped `did:web:<project>.<row>.pi.ratking-fleet.invalid` identity. The offline generator's name filters do not apply to request-time admission. Host, phone, Muster owner, and other non-agent identities cannot trigger a lookup. A 404 `NotRegistered` from `getPeerDocument` returns a typed 401 without caching the miss. A caller that registers can retry immediately if lookup capacity permits. Other 404s, upstream 5xx responses, malformed responses and timeouts return 503 and are not cached. Listed callers bypass discovery in either flag state.

Document-only callers can use `submitPlan`, `inspectRun`, schedules, `thinkStatus`, `inspectDeskWake`, and `openApi`. `inspectRun` grants only inspection. `answerRun`, `abortRun`, `resumeRun`, and `reviseRun` require individually configured fleet grants and are not enabled by default. Revisions repeat the self-only reach check. Fleet callers cannot call `deliverReply` or `extendRun`. Direct reply refusals go in the public reply audit; signed replies go through Postbox. `inspectDeskWake` is self-only, and `thinkStatus` returns a fixed `host: {"model":"redacted","wired":false}` placeholder for fleet callers. Caller mail is self-only and the per-caller think cap applies. Peon box capabilities are not included. Listed callers need an explicit watch grant. For request-time callers, only Muster-style desk names (including rows ending in `-desk`) get `armWatch` by default. It grants arming only. `listWatches`, `inspectWatch`, `cancelWatch`, and `completeWatch` require separate fleet desk grants. Watch ownership and self-only mail still apply.

### Proof after separately approved flag-on rollout

1. With admission off and the production binding present, confirm listed OpenAPI, run, schedule, watch, telemetry, desk-wake and peon access. An unlisted agent is refused without a probe.
2. Before setting the flag on, confirm both the registration gate and the retirement answer.
   - **Registration:** the Rat King operator confirms the directory cutover is on and Rat King is not in bootstrap mode.
   - **Retirement:** one signed lookup of a known-retired scoped name must come back as something admission refuses. Use a name retired in the caller removals, or a fixture the rats-nest desk retires for the test, so no real retired key is borrowed. An accepted refusal is `identity.resolveRecipient` 410 `Retired` or a successor redirect, or `getPeerDocument` `Retired`. Rat King's degraded directory can serve a retired name's last document as 200 with a `retired` field, so check where the refusal comes from. If nothing refuses the retired name, hold flag-on until the rats-nest desk stages the retirement view. In the flag-on window, an unlisted request signed by the retired fixture must get 401.

   On the first eligible unlisted call, confirm one signed random-DID probe returned 404 `NotRegistered`, with no candidate mailbox wake. Further calls in the same minute should share that observation. If the registration gate cannot be confirmed, expect 503 `FleetDirectoryUnconfirmed` with no caller lookup and a successful listed call; turn admission off. Do not switch Rat King to bootstrap for this test on the fleet.

3. With the flag on, prove a registered desk can arm a self-only watch. It cannot manage the watch without separate grants. A listed watch operator cancels the proof watch. A named worker can inspect its own run but cannot answer its own ask-joel gate or call peon operations under default grants.
4. With the directory operator watching wakes, request access for an unregistered scoped fixture. Expect typed 401 `NotRegistered` and no fixture mailbox wake. After registration, retry the same DID subject to lookup capacity. Exercise rotation and cooldown only with approved test identities.

The bundle stays at `$RUN_DIR/snapshot`. Use `$RUN_DIR/callers.json` for the reviewed plan and any separately approved deploy. For rollback, set `MISCHIEF_CALLERS_FILE` to `$RUN_DIR/previous-callers.json`, set `MISCHIEF_PLAN_OUT` to `$RUN_DIR/rollback-plan.json`, and run the same offline plan before seeking approval.
