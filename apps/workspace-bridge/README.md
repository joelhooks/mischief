# Workspace bridge

A read-only checkout adapter for workspace thinks. The bridge accepts the model-bridge Responses contract plus `workspace: { repo, sha }` and `tools`, then returns the same Responses SSE events.

## Desk restore host

Desk wakes are off by default. The `mischief-desk-host.service` user unit runs on the same machine as the celld Worker and listens only on `127.0.0.1:28015`. It does not run the restored Pi. Its configured Muster command reaches the catalog owner, which restores the desk on the configured restore machine.

With the feature enabled, `POST /v1/desks/{encoded-name}/wake` accepts `{ "messageId": "…" }`, and `GET /v1/desks/{encoded-name}/lease` runs a read-only Muster probe. Both require the same `MISCHIEF_DESK_WAKE_KEY` as the Worker. Use one URL-encoded path segment for the name, such as `example%2Fdesk`. Keep the key in the private Worker bindings and host environment file, not in argv. Set `MISCHIEF_DESK_RESTORE_CMD` to a JSON argv prefix for `muster-restore` (or its approved noninteractive SSH invocation). The host supplies the desk name, triggering message ID and `MISCHIEF_DESK_EXIT_WHEN_DRAINED`. The probe passes `--dry-run --name` without a message ID. Keep `MISCHIEF_DESK_WAKE_RECEIPTS` in a private persistent directory. Completed and lost wakes replay the local receipt. Before a first restore, the host marks the attempt so a retry can ask Muster for the same ID's result without mistaking its reader for an unrelated lease. Only Muster caches row-tied refusals; the host does not cache refusals. A `wake in progress` receipt retries in five minutes without spending a failure. The Worker exposes Muster's `ready` field in inspection without gating the wake on it. Muster owns the final lease check and command idempotency. The lease route returns `{ "live": true }` or `{ "live": false }` for a known lease state. A fresh trigger while the waker is reading schedules an immediate lease probe. If that probe is unavailable, the waker retains the latest trigger until the next lease alarm.

### Muster refusals

The lease route returns `{ "permanent": true | false, "reason": "…" }` for a refusal. The wake route returns `result: "failed"` and includes the Boolean `permanent` only for a refusal. Ordinary failures omit it. Legacy clients still receive `permanent: true` for every refusal. Both preserve Muster's reason with the existing redaction and length limit and append the reported permanence. Only an explicit Muster `permanent: false` makes a valid refusal retryable. This replaces the original rule that treated even a machine opt-in refusal as terminal. A valid refusal with missing or null permanence stays terminal. A complete but invalid receipt (malformed JSON, unknown result, or a desk, message ID or exit mismatch) is not a Muster refusal. It records a diagnostic and allows bounded retry for the same pending message: Muster may have started the reader and can return its result on retry. Extra receipt fields are tolerated. A `failed` result is not a refusal: Muster sets `permanent` only on `refused` and uses `null` for failures (`pi-muster` `8a13d47`, `src/wake-restore.ts:117`). Muster replays stored receipts only for `restored` and permanent `refused`; failures and non-permanent refusals run again for the same ID (`src/wake-restore.ts:167`).

Muster writes `JSON.stringify(receipt)` followed by LF (`pi-muster/bin/muster-restore-args.mjs:7`, `receiptLine`); the command fixture writes those same bytes. The bridge accepts a single complete receipt with or without a final LF, including CRLF and trailing whitespace. The receipt must still match the desk, message ID and exit code. A malformed line ending in LF is a bad receipt, not proof of a refusal; a legacy lease client gets retryable HTTP 502 even if truncated output ended at that line boundary. Empty stdout, undecodable stdout without a final LF, a non-Muster exit code, a signal or a timeout is a transport failure, not a refusal: the lease route returns 502 and keeps pending mail; the wake route returns a retryable failure. The 512 UTF-16 code unit reason limit includes the permanence suffix and never splits a Unicode code point. Diagnostics never echo raw stderr.

The Worker retries the same pending message ID after 5, 20 and 60 minutes. Lease and restore backoff both use those exact delays without jitter; only routine lease checks use jitter. A retryable refusal or invalid receipt at the lease probe counts as the first failure for that ID; the retry goes through the wake route. Without a started marker it checks eligibility in a dry run first. With a started marker it calls Muster directly with the original message ID; Muster still owns the final eligibility and lease checks, and Mischief rejects receipts for a different desk or ID. Readiness from the previous reader does not carry over to the new wake.

Every refusal replaces `inspectDeskWake.lastRefusal` with the desk name, message ID (null when idle), permanence, redacted reason and observation time (`at`, epoch milliseconds). Receipts written before `at` was added still load. That receipt survives ordinary live checks, recovery and restart until another refusal replaces it. Permanent refusals also write one structured INFO log with event `desk-wake-refusal`. The log does not send mail or wake anyone. Pending failure notices still emit their existing warning line. With nothing pending, a permanent refusal stops lease checks until fresh mail arrives and does not send a wake-failure notice for the prior, successful message. An idle retryable refusal backs off read-only probes by 5, 20 and then at most 60 minutes between probes. Fresh mail pulls that alarm forward for an immediate probe. If the host is unavailable, the same pending ID is checked again at the routine cadence, not the idle backoff. An invalid receipt keeps the normal lease-check cadence. `inspectDeskWake` records the latest reason and separate counts for consecutive bad receipts (`consecutiveInvalidLeaseChecks`) and retryable refusals (`consecutiveRetryableLeaseRefusals`). A healthy lease check clears both counts and the stale reason. A pending wake carries its lease count through failed restores; its latest restore diagnostic replaces the lease reason. A successful restore records its own result and resets the counts. An idle refusal does not send failure mail because there is no pending wake to fail. New mail still enters the bounded retry path and can raise a wake-failure notice. If mail arrives during an idle probe, admission waits for that probe to settle. A permanent idle refusal stops the old lease check, then the queued admission starts a fresh wake for the new ID. A refusal of that wake sends one notice naming the new message, not the previous one.

An opted-out machine that keeps refusing holds its wake open for 85 minutes of backoff, plus probe and command time. New mail joins that wake and does not start its own attempt. An exhausted wake raises one notice per cycle: if new mail starts another cycle after `wake-failed`, continued refusals can raise another notice after the next 85-minute backoff. Re-delivering the original or joined mail does not start a wake.

Roll out the Worker before the bridge. The new Worker accepts the old bridge's `permanent: true` and sends `x-desk-wake-protocol: 2` on both routes. The bridge accepts integer versions 2 or higher. HTTP outer whitespace is accepted; a combined repeated header is ambiguous and uses legacy behavior. Direct service calls without an explicit opt-in also use legacy behavior. Missing or invalid versions retain legacy responses: explicit refusals stay terminal, bad lease receipts return 502, and the wake route keeps retryable and `wake in progress` outcomes. A bridge-first rollout does not widen an old Worker's lease response schema.

Rows from `695a200` require no migration; `lastRefusal` is absent until a refusal is observed. Old reading rows resume their stored lease schedule with no invalid-receipt count yet. A row already marked `wake-failed` stays stopped, including an opted-out wake the old version marked permanent. It will not replay that ID: fresh mail can queue a new wake.

Operators can sign `POST /inspectDeskWake` with `sh.mschf.mischief.inspectDeskWake` and the configured operator DID, then send `{ "name": "example/desk" }`. The Worker accepts only the typed `sh.mschf.ratking.desk.wake` record from `MISCHIEF_DESK_WAKE_SENDER`. The worker's local mail schema is a compatibility copy until the Rat King pin includes `packages/lexicon/src/desk.wake.ts` from Rat King `567a1c7`. The recorded sequence is diagnostic only; the Postbox cursor belongs to a different mailbox.

## Box prompt receipts

The box manager records each prompt result or error under its request ID in host-owned metadata. A committed error returns `PromptFailed` with the original message and the current box state when readable, including on replay of receipts written before that code existed. The worker clears the pending turn, records the fault, and adopts the box state. If Pi ran and the manager parked the box after a failure, it attempts the same change-only, deadline-bound archive as an explicit park. Inspect the peon, then use a new request ID for the next turn. A receipt that only says the request began still returns an uncoded 409: reconcile it before attempting new work, because the old prompt may have run tools.

If the caller drops the request mid-turn, the manager stops the container, parks the box, then records a `PromptFailed` 504. If the container doesn't stop, it records nothing, because the turn may still be running, and the box stays saved as running. A turn that Pi has finished keeps its result: the manager saves the box as idle and records the result in one uninterruptible step, so a caller that drops after that gets the result under the same request ID. The box is idle first because a restarted manager treats a box still saved as running as cut off.

If the manager dies mid-turn, the box is still saved as running. The next manager stops the container, records the open prompt receipt as cut off (`PromptFailed` 504), then parks the box. It does this in the background, four boxes at a time; until a box is done, requests for it get the "busy" 409. If the container won't stop within 30 seconds, nothing is recorded and the error is logged.

Every request for a box still saved as running tries that repair first, whatever its action or request ID. If the repair fails again, the request ends there with an uncoded 409 and leaves no receipt, so repeating the same request ID tries again. It must stay uncoded: the worker takes a coded `PromptFailed` as final and adopts its box state, and from `running` it refuses every later request without asking the manager.

The manager opens its port before it loads the boxes, so a second manager on the same host fails on the port before it can touch a running box. Until the boxes are loaded, both ports answer every request with an uncoded 503 and `retry-after`; nothing is started or recorded, and the same request ID can be repeated. If loading fails, the manager closes the port and exits.

A clean stop (SIGTERM) first waits up to 20 seconds for running requests, then cuts turns off and stops their containers side by side, up to 16 at once. New containers use Docker `--init` to forward SIGTERM to `sleep`. Legacy containers can take about 10 seconds per batch. The unit's `KillMode=mixed` leaves the `docker` commands alone meanwhile, and `TimeoutStopSec=60` covers 48 running turns. The next manager repairs any left over.

From the first moment of a stop both ports take no new connections. On a connection that is already open they answer an uncoded 503 with `retry-after`, and nothing is started or recorded. During the 20 seconds the spend routes stay open there, because running turns book their model use on them.

Creating, starting, stopping and removing containers share one lock with the lookup of the box behind a model call. Up to 16 changes run side by side. A lookup waits for the changes before it, runs alone and reads the network again, because an address can change hands in between. Changes that come after a waiting lookup wait for it. The repair after a start stops its containers without the lock: a stop only frees an address, and another box can get it only through a create or start, which takes the lock.

The manager also ends long turns itself, with the same 504. The caller drops a request after 1,500 seconds (`CELLD_FETCH_TIMEOUT_S` in `apps/infra/celld.ts`), so the turn, the archive and the stop together must stay below that: 1,080 seconds for the turn, counted from the start of the request and including any wake, up to 300 for the archive after a failed turn, and 60 for stopping and recording, 1,440 in all. The stop budget includes containers created before `--init`: their `sleep infinity` runs as PID 1 and ignores SIGTERM until Docker forces a stop. A suspend and wake keep those arguments. A clone or hibernation restore creates a container with init. The numbers live in `PROMPT_TIME_BUDGET` in `src/box/manager.ts`.

Pi's raw event stream goes to the private host file `metadata/<peon>/requests/<request hash>/events.jsonl`, not the box home. It is a bounded debug window: the manager truncates and restarts it when the next write would cross 32 MiB, so it can begin mid-record. The manager parses live events, never reads the file back to recover a turn, and uses the request receipt as the authority on replay. The returned reply and tool names still share a 16 MiB budget.

`readPeonBundle` assumes the box volume is mounted with `nodev` because opening a device file could stall the manager. It also assumes `noatime` so reading a bundle does not write an access timestamp to the volume.

## Signed box control link

`MISCHIEF_BOX_LINK` defaults to `off`. In `signed` mode the Worker signs lifecycle and tail calls with its dedicated `MISCHIEF_BOX_LINK_SIGNER`. The box host pins the corresponding public key in `MISCHIEF_BOX_LINK_PINS`. Spend routes only accept a separately pinned spend signer. Signed requests use an HTTPS `MISCHIEF_BOX_URL`; the local bearer remains on the box host and is added only on the loopback hop to the manager.

The signed ingress listens on `127.0.0.1:28017`; the legacy manager stays on `127.0.0.1:28014`. Terminate TLS in front of the signed listener. For TCP Serve, the TLS terminator must present the certificate for the service name and pass the original method, request target, headers and body without rewriting them. Point the service at the TLS terminator, never at the legacy manager. Verify the certificate and route in scratch before changing the Worker binding. This code does not provision Serve, certificates or a host unit.

Back up `metadata/box-link.sqlite` with the manager receipts. The link database rejects reused nonces and binds each mutation ID globally to the original method, target and body, across boxes and signer scopes. The manager is still the authority on the result. Read-only tail requests still consume nonces, but the ingress does not bind their operation IDs to the cursor. Retrying an unacknowledged page reuses the same `sinceId`; a fresh `sinceId` is a new read, not a changed mutation. A transport outage retains the same pending request ID and retries with a fresh nonce. The retry delay caps at one minute. An outage that lasts roughly ten minutes logs `peon_box_link_unavailable` once without changing the delay or clearing the pending command. A receipt that only proves the operation began holds the operation until reconciled. Neither an alarm nor a caller retry sends it again. Tail callers keep the last acknowledged `sinceId` and supply it unchanged on reconnect. Signed cursors carry the byte offset and the identity of the open session file. After replacement, signed `tailPeon` returns HTTP 409 with `code: "BoxTailCursorStale"`; call `tailPeon` without `sinceId` to get a fresh page. Only the signed adapter accepts file-bound cursors. Flag-off tail ignores the resume header and accepts only the original offset-only cursor format. If the next record spans a 1 MiB read window, the manager scans to its newline in bounded chunks and returns a byte count and cursor as a `blob`, without loading its contents into memory.

## Workspace deployment

These definitions do not create a Docker network, slice, firewall rule or unit, and the units are not registered with the infrastructure stack. Local image builds do not prove peon-network execution or live provider behavior; those proofs remain rollout work.

Deploy the box manager and both model proxies together before admitting browser boxes. Set `MISCHIEF_BOX_SPEND_KEY` in `peon-boxes.env`, `peon-full-proxy.env` and `peon-proxy.env`. Remove `MISCHIEF_BOX_KEY` from both proxy files. See [Full peon boxes](image/full/README.md#opt-in-host-units) for the unit configuration.

## Processes

- `dist/main.js`: authenticated Responses bridge on loopback, port 28011.
- `dist/proxy-main.js`: keyless cell-facing Responses/Messages proxy on the peon network gateway, port 28012.

Sol uses **OpenAI Responses** through the Codex pool, unchanged. Only `POST /v1/responses` without a query string reaches that route. The proxy replaces the bearer with its host-only key, preserves Pi's identity and session headers, adds `X-Cliproxy-Client: mischief/peons`, and preserves successful stream bytes. It refuses unknown top-level fields, hosted tools, `previous_response_id` and `background` (even false). Tools must be Pi function definitions for read, grep, find, ls and bash; custom/grammar tools and deferred tool loading are refused on this route.

Opus uses **Anthropic Messages** through `claude-bridge`, the fleet's standard Pi provider backed by Claude Code's Agent SDK. Pi supplies the tools through in-process MCP; Claude Code's own tools stay off. The earlier Anthropic 400 came from the wrong provider configuration, not a reason to disguise prompts or identity headers. Only `POST /v1/messages`, with no query or exactly `?beta=true`, reaches this route. The proxy replaces authorization with the host-only bearer and forwards the other captured headers and successful stream bytes unchanged. On both routes it sends the JSON it checked, not the text it received, so a repeated key cannot carry an unchecked value. For the pinned Pi and Claude Code the two are the same bytes. It does not add the Responses client header. Messages uses Node HTTP rather than Fetch, and disables outbound trace propagation, so the transport does not add Fetch metadata or trace headers. On success it forwards upstream status, content type, content encoding, unchanged content length, request-id and anthropic-ratelimit diagnostics with the raw bytes. [Provider errors](#provider-errors) get the proxy's own body. Hop-by-hop headers are dropped. Sol keeps its existing Fetch transport. The two routes share admission, retries and error bounds.

Eight proxy calls may remain open at once. A ninth receives 503. Before returning bytes, the proxy retries 429, 529, 503 and `overloaded_error` responses after 2, 4 and 8 seconds, then answers with the fourth response's status. It bounds buffered error bodies to 64 KiB. After a successful stream starts, errors pass through without replaying the request.

## Host configuration

Declare values in the private environment files referenced by the unit definitions. `.env.schema` contains declarations, not credentials.

| Variable | Meaning |
| --- | --- |
| `MISCHIEF_WORKSPACE_BRIDGE_KEY` | Shared bridge/worker bearer, separate from provider credentials |
| `MISCHIEF_WORKSPACE_MIRRORS` | JSON map from `owner/repo` to read-only HTTPS walgit URL; its keys are this bridge's allowlist |
| `MISCHIEF_WORKSPACE_WALGIT_HOST` | Exact allowed mirror host, including a port if required |
| `MISCHIEF_WORKSPACE_EXPORTS_ROOT` | Dedicated absolute cache directory owned by the bridge, without symlinks |
| `MISCHIEF_WORKSPACE_IMAGE` | Image reference with a lowercase SHA-256 digest, never a tag alone |
| `MISCHIEF_PEON_CLIPROXY_URL` | Dedicated provider base URL, without `/v1/responses` or `/v1/messages` |
| `MISCHIEF_PEON_CLIPROXY_KEY` | Provider key; proxy process only |
| `MISCHIEF_PEON_MODELS` | Legacy `["gpt-6.1-sol","claude-opus-5-5"]`, optionally extended with `claude-opus-5-6`, in any order, with no duplicates |
| `MISCHIEF_BOX_KEY` | Box-control bearer: `peon-boxes.env` and worker bindings only |
| `MISCHIEF_BOX_SPEND_KEY` | Distinct spend-only bearer: `peon-boxes.env`, `peon-full-proxy.env` and `peon-proxy.env` when `MISCHIEF_PEON_BOXES=on`; never in worker bindings |

The worker's comma-separated `MISCHIEF_WORKSPACE_REPOS` is separate. A worker/bridge allowlist mismatch fails closed. Mirror URLs must use HTTPS on the configured walgit host, without credentials, query strings or fragments. Read-only Git credentials belong in the host's system Git configuration; the runner does not inherit the operator's environment or HOME. Neither mirrors nor Git configuration enter a cell.

The bridge binds its exclusive loopback listener before constructing the export service or sweeping containers. A second bridge cannot sweep the first bridge's live calls. Run one bridge owner for this cache and Docker label.

Until the services are ready, the listener answers every request with 503 and `retry-after`, without starting anything. A plan's think is held on that, the same as on a refused connection, and the run resumes by itself.

A stop (SIGTERM) doesn't wait for running calls. A think takes minutes, and systemd ends the `docker run` clients at the same moment anyway (`KillMode=control-group`). The bridge cuts every call off with a 503, starts no container for one that was still preparing, and removes the containers: well under a second if they obey SIGTERM, about two seconds if they don't, so `TimeoutStopSec=10` is enough. Until the process is gone, a request on an open connection gets the same 503 as at start-up. The plan holds these thinks too, and runs them again.

Each Docker command of the orphan sweep has 10 seconds. A container that cannot be removed, or whose check hangs, is logged and left. One whose `docker inspect` exits with an error is skipped without a log line, because it is usually gone already. In every case the sweep runs again right after start-up and then every hour. Nothing waits for it: names are random and exports expire by age. Until it is gone it still uses its share of the slice and can still call the model. If `docker ps` does not answer in time, the bridge starts without clearing anything. If `docker ps` fails, the bridge does not start.

## Cache and receipts

The remote Git repository owns source history. The bridge is the only writer of the derived mirror, SHA-addressed export and last-use metadata. Removing the dedicated cache and fetching the approved commit rebuilds these copies. Callers never choose a remote URL or host path.

Preparation is serialized. A mirror fetch verifies `<sha>^{commit}` even for a cached export. A new export comes from `git archive`, with a SHA-256 digest of that archive. Git symlinks and submodules are refused before extraction. Every exported path is checked for symlink traversal; files become world-readable and read-only, directories traversable and read-only. Metadata opens reject symlinks too. Each running call holds an export lease.

At boot, before calls, and hourly, GC deletes exports unused for 24 hours, but never an active lease. It also removes old interrupted export/mirror staging directories. Orphan containers are found by the fixed label and removed only when not owned by a live call. The cache checks its combined mirror/export/staging usage against 50 GB (50000000000 bytes) before admission and after growth. This is an application watermark, not a filesystem quota: a single Git transfer can cross it before the next check. Provisioned host storage remains a rollout concern.

Watch the workspace bridge’s `/healthz` for `prepareFailures > 0`. This counts configured repos whose latest preparation failure has not cleared since process startup. The journal records `box_prepare_started` before cache work and a single-line `box_prepare_failed` with repo and step (`mirror_clone`, `fetch`, `missing_commit`, `export`, or `start`), never argv or output. A later job on that repo clears the alarm as soon as it passes that step. Missing commits are logged but do not set or replace a host alarm. Oversized prompts are rejected before checkout. Cancellation before the call deadline does not alarm; interruption at or after the 15-minute deadline does. Docker stdout or a completed container command confirms startup. A restart resets the count; check the journal before declaring recovery.

Mirror clone and fetch run quietly. A nonzero exit returns 503 so a temporary Git outage can recover. The runners drain stderr and keep the first 64 KiB; checks requiring complete diagnostics refuse truncated lists. Buffered stdout over 16 MiB returns 400 rather than retrying the same oversized request. Provider streams have separate limits.

`workspace_receipt` structured logs go to the service journal. They contain repo, SHA, export digest, container name, observed tool-call count, wall time, collected exit code (null if interrupted before collection), actual peon model, requested thinking, Sol's applied thinking and the output-token ceiling. For Claude, the proxy logs `peon_provider_receipt` with the provider model and the observed `output_config.effort` (null if absent). The sandbox does not claim that the requested Claude thinking level was applied. They contain neither prompts, file contents, remote URLs nor keys. Accounting sums all assistant turns, including tool-use turns, before the shared final-answer decoder emits Responses events.

The call machine has `running` and `settled` states. Its 15-minute deadline covers export preparation, startup priming, Docker execution and output collection. Scope finalizers force-remove the generated container name on completion, refusal, timeout or client cancellation. Failed teardown logs an alarm; the next orphan sweep retries it.

Eight calls are admitted; a ninth gets 503 with `retry-after`, never an unbounded queue. `/healthz` reports admitted calls as `running` and zero external `queued` calls. Admitted calls can still be preparing an export or waiting for startup cache priming. During the configured maintenance interval, calls receive 503 without starting work.

## Servo argv review

The exact argv is checked in at `test/__snapshots__/sandbox.test.ts.snap`. The runner interface has a fake; tests do not invoke Docker.

The reviewed command retains the fixed internal network, slice parent, read-only mount/root, 256 MiB tmpfs, dropped capabilities, no-new-privileges, UID/GID 65534, 2 GiB memory/swap, one CPU and 256 PIDs. No input can add a Docker flag, network or mount.

Approved additions to the original fixed template:

| Part | Reason |
| --- | --- |
| SHA | Selects the immutable export below the configured root |
| Generated `--name mischief-peon-<uuid>` | Validated bridge-generated identity for exact-name force-removal; never supplied by the caller |
| Fixed `--label mischief.peon=1` | Finds orphans after a bridge crash |
| Fixed `--interactive`, no TTY | Carries the capped prompt over stdin rather than argv |
| Fixed `--init` | Reaps shell children and forwards termination signals |
| Fixed `--log-driver none` | Keeps attached stdout streaming without retaining repository text in daemon logs |
| `--thinking` | Closed Responses enum mapped to supported Pi levels; none/minimal become low (Sol disables off), and low/medium/high/xhigh/max pass through using the explicit Sol thinking map; requested and applied levels are recorded |

Sol's reviewed argv remains byte-identical. The second Servo snapshot adds only `-e /opt/claude-bridge/src/index.ts` after `--no-extensions` and selects the requested exact Opus ID under `claude-bridge`. Sandbox flags, tools, skills, templates and system prompt stay unchanged.

The gateway contract is exercised through the real `gatewayThinkerOptions` workspace path in `test/gateway-contract.test.ts`, for every planner thinking level. At `off`, the worker sends effort `none`; omitted reasoning also defaults to `none`. Both become Pi `--thinking low`, Sol's minimum wire effort. The planner's `minimal` level arrives as effort `minimal` and also becomes `low`. The worker's existing Sol metadata clamps xhigh/max to high before sending; direct bridge requests can use xhigh/max because the image declares them. Unknown fields remain errors, and the ordinary Opus bridge request schema is unchanged.

V1 requires exactly the five shell tools in the request. A subset or duplicate set is refused rather than silently granting more tools. The bridge accepts `max_output_tokens` from 16 through 128000, including the worker's current Sol ceiling of 32000. Pi 1.11.0's CLI has no per-call output-token flag, so the peon still runs at the baked model ceiling of 128000, potentially context-clamped by Pi. Receipts record both `requestedOutputTokens` and `outputTokenCap`; this is not enforcement of the caller's smaller cap. Changing ordinary Sol gateway metadata is outside this packet.

The system prompt, tool list, cwd and agent-directory paths are fixed across leaves. The first admitted leaf becomes the cache leader once per bridge process start; there is no re-election. Followers wait for its first successful assistant `message_end` on stdout, which follows the first model response, or for that leaf's cleanup if it fails. Split stdout chunks are supported. No timer guesses cache readiness.

The gateway resolves planner alias `sol` to model ID `gpt-6.1-sol` before building the workspace request. The bridge accepts these two aliases and records `peon/gpt-6.1-sol`. The previous Worker sends workspace `opus` as exact 5.5 and refuses workspace 5.6. After the proxies, images and bridge are ready, the new Worker sends workspace `opus` as 5.6 and preserves both exact Opus IDs. Opus effort never exceeds xhigh. Other models fail before export or Docker work, including other Claude IDs. Provider errors name the provider and observed HTTP status and include a credential-redacted diagnostic capped at 512 characters; a provider 4xx is not labelled a model refusal.

Pi 1.11.0 lists both Opus IDs without a custom-model fallback. Verify the observed effort at the proxy before rollout.

Pi is not patched. Its Responses provider sends `store: false`, full transcript input, native function tools, a prompt cache key and session affinity headers. A real provider cache hit still needs rollout proof.

## Provider feature boundary

The source audit reads `dist/api/openai-responses.js` and `openai-responses-shared.js` from pi-ai in stock Pi 1.11.0. `createClient` uses OpenAI's SDK with `baseURL: model.baseUrl`; `client.responses.create` appends `/responses`, so the baked base URL ends in `/v1`. `buildParams` sends model, input, stream, store, optional max_output_tokens, temperature, service_tier, prompt_cache_key, prompt_cache_retention, reasoning, include, tool_choice and tools. Neither previous_response_id nor background is needed. Explicit prompt-cache mode and additional/tool-search/grammar compat features are not enabled in this image and are not admitted by the proxy.

Headers are closed to HTTP transport headers, bearer, Node fetch transport metadata (`accept-language`, `sec-fetch-mode`), Pi User-Agent, `session_id` or `session-id`, `x-client-request-id`, and the OpenAI SDK's `x-stainless-{lang,package-version,os,arch,runtime,runtime-version,retry-count,timeout}` metadata. Feature headers, including OpenAI and Anthropic betas, are refused before upstream access. The proxy does not forward client transport routing or credentials.

`test/responses-provider.test.ts` drives the repository's real vendored pi-ai provider through the HTTP proxy and fake upstream for every applied thinking level, using the baked model configuration. The repository provider differs from stock Pi. Repeat the capture with each built image.

### Inline content only

A sealed checkout sends its content in the request. On both routes the proxy refuses anything the provider would have to fetch or look up, before it takes a slot, books spend or contacts the provider: addresses, file IDs, `source.type` `url` or `file`, an `image_url` that is not a data URL, and an image or document without inline data. The check covers `input`, `messages` and `system` at any depth, tool results included. The answer is a 403 that names the field and repeats no content. A field or header name the proxy does not know appears as `*`. A body nested deeper than 256 levels gets a 403 too. `cache_control` takes only `type: ephemeral` and an optional `ttl` of `5m` or `1h`. Claude Code sends no `ttl` by default; for `1h` it also adds a beta header that this proxy refuses. A `__proto__` key is refused everywhere except in tool arguments.

Tools come only from the top-level `tools`. A `tools`, `mcp_servers` or `tool_choice` field, or an object of type `tool_definition`, `tool_addition` or `tool_removal`, is refused anywhere in `input`, `messages` or `system`.

Tool arguments are not content. The proxy does not look inside `input` of a `tool_use` block that sits directly in an assistant message. The same key anywhere else is checked. Responses `arguments` is a string.

Both routes close the block types to those the pinned clients send. On Messages these are text, image, document, thinking, redacted_thinking, tool_use and tool_result, in `system`, in every turn and in tool results.

A Messages turn has only `role` (user, assistant or system) and `content`. A system turn may also set `output_config.effort`, which is all the `per-turn-control` beta adds. `context_management` takes only the edit `clear_thinking_20251015` with `keep: all`. `thinking` takes only `type` (adaptive or disabled) and `display`.

The `mid-conversation-tool-changes` beta is in the client's header, but the proxy refuses its blocks. Claude Code 2.1.358 sent neither `tool_addition` nor `tool_removal` in any recorded run with the bridge's five tools, including runs where the tool list came late, grew or shrank. Check this again at every Claude Code upgrade.

### Provider errors

Both model proxies answer provider errors the same way; only the closing advice differs ("resume the think" for a checkout, "retry the peon prompt" for a full box). The provider's own error text stays on the host. The client gets the provider's status, the error type if it is on the list in `src/provider-errors.ts`, and a fixed text. On Messages it also gets the `anthropic-ratelimit-*` headers; no other provider header passes. The service journal gets one `peon_provider_error` event with the model, status and listed type, or `unlisted`.

The clients act on the wording of some errors. For those the proxy sends a sentence of its own that the client still recognises. It reads only the parsed error. For the 400 and 413 rows that is `error.type`, which must be `invalid_request_error` (or `request_too_large` for an overflow), and `error.message`, and only under the status shown.

| Route | Provider error | Status | What the client does |
| --- | --- | --- | --- |
| Responses | input over the context window | 400, 413 | Pi reports a context overflow |
| Messages | `prompt is too long` | 400, 413 | Claude Code stops without a retry; Pi reports a context overflow |
| Messages | input plus `max_tokens` over the limit | 400 | Claude Code retries with a smaller `max_tokens` |
| Messages | image too large, over the pixel limit, wrong media type or unreadable | 400 | Claude Code drops the image and retries |
| Messages | thinking signature or redacted data invalid, missing or changed | 400 | Claude Code drops the thinking blocks and retries |
| both | spent quota: `insufficient_quota` as type or code, or a quota or billing text | 429 | Pi does not retry |
| both | overloaded: any 529, or type `overloaded_error` | any | Pi retries; the fixed text then says `(overloaded)` |

Only the `max_tokens` row carries anything from the provider: its three numbers, digits only, at most nine each. Otherwise the fixed text applies. Every image wording gets the same sentence. The 100-image limit gets the fixed text, because Claude Code does not drop images for it.

A compressed error that is empty, cut off or larger than 64 KiB counts as one without a type or text: the status decides about the retry and the checkout gets the fixed text.

In a full box Pi compacts the history after a context overflow and carries on, and it retries a 429 or 503 three times. In a checkout both are off, and the proxy itself retries a 429, 503 and 529. The full proxy never retries.

`src/pi-output.ts` reads the status from the text a client reports, so every sentence for a 429 contains `HTTP 429`. The `SpendCap:` answers do not come from here. They start with that word because `src/model-spend.ts` recognises them by it.

The Messages rows were recorded with Claude Code 2.1.358 and Pi 1.11.0, both run against this proxy and a stand-in provider. `test/claude-code-recoveries.json` holds each provider text, the sentence sent and the recorded reaction. Its `failures` hold the text each client reports for a 429, 503, 529 and `usage_limit_reached`, and the status the workspace bridge reads from it. The test fails when an image pin moves away from those versions. Record the reactions again before changing the file. Errors inside a stream that started with 200 pass through as they came.

### Declined requests and the answering model

A checkout and a full box start Claude Code with `CLAUDE_CODE_NO_MODEL_FALLBACK=1`. Without it, Claude Code answers a decline by asking `claude-opus-4-8`. Both proxies refuse that model, so no other model answers, but the caller then sees a 403 about a beta header or the model list instead of the decline.

Both also get `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1`, because Claude Code otherwise attaches a local file by itself when a prompt holds an at sign directly followed by its path. With it, Claude Code 2.1.358 sends only a note that names the paths and tells the model to read them with its tools, and the model can read only what its container holds.

`src/pi-output.ts` turns a decline into a final 400 with a fixed text. For a checkout the text says to submit reworded work anew. A full box keeps its session, and with it the declined text, so harmless prompts that follow will probably be declined too. The text for a box therefore says to save the work and start a new box. A clone does not help, because it takes the session along.

`src/pi-output.ts` also refuses an answer when Pi names another model than the requested one. The images pin extension `fb26fe8`, the first that reports the answering model for Opus. Pi names none for the Responses models. A container from an older image does not report it either, and then only the closed model lists of the proxies apply, which cover the requested model.

A box can change its own Pi and Claude Code settings, and a repository can bring a `.pi/claude-bridge.json` into its checkout. Either can turn the model switch or file mentions back on. The proxies still refuse the other model, so that request ends in their 403. In a box the answering model is what its own Pi reports: the check catches a wrong route at the provider, not a box that lies about itself.

### Effort on Opus

Both proxies send Opus at most `xhigh`. They lower `max` in the top-level `output_config` and in `output_config` on a turn in `messages`. The only other place the Messages API takes an effort is an entry in `fallbacks`, and both proxies refuse that field. The provider ignores case and surrounding spaces, so the proxies do too. A body without `max` goes out byte for byte. Sol and Astra keep the effort they ask for.

### Closed Claude Messages route

The original capture used bridge commit `743aaba5b85a3a788258fd1d1998b6dacc6e790c`, Claude Code 2.1.321 and SDK 0.3.321. The 2.1.358 workspace captures retained the same tool shapes. `src/skills.ts` at that bridge revision defines MCP server `custom-tools`. The Claude Code binary defines `DeferredToolPlaceholder` with description `Reserved placeholder that keeps deferred tool loading active; never call this tool.`, `input_schema: {"type":"object","properties":{}}` and `defer_loading: true`. The proxy accepts that exact placeholder or the five `mcp__custom-tools__{read,grep,find,ls,bash}` definitions, with exactly name, description and input_schema. Every typed tool, unknown tool, extra tool key and connector is refused.

Header names and the exact beta string are closed to the captured Claude Code request. `anthropic-version` must be `2023-06-01`. Body keys are context_management, max_tokens, messages, metadata, model, output_config, stream, system, thinking and tools. The pinned Claude Code request builder can also send tool_choice and temperature: choice is auto/any/none or a named approved MCP tool, with optional disable_parallel_tool_use; temperature is finite and between 0 and 1. Metadata allows only user_id. Output config allows only effort (low/medium/high/xhigh/max). Speed and other feature switches are refused.

`test/messages.test.ts` feeds an independently authored capture-shaped fixture through the real HTTP router and proxy into a fake upstream. It checks exact headers, the client's own body bytes, compressed and uncompressed stream bytes, SDK-like gzip decoding, both admitted targets, and extra beta/header/body/tool refusals. A separate loopback-upstream test uses the production Node HTTP transport and proves it adds neither Fetch metadata nor trace headers. It uses Web HTTP requests so the test client's Node Fetch metadata cannot silently widen the captured header set. Real Claude traffic still needs the desk's post-build capture.

## Image and rollout

Build context is this directory. Both `PI_IMAGE` and `CLAUDE_BRIDGE_IMAGE` must be **pinned by SHA-256 digest**. The Pi base must already contain Node, Pi, bash, rg, fd and find. Its binary gate also requires sh, env, mkdir, cp, chmod and which on the same fixed PATH the cell uses. The Dockerfile installs no packages and works with the legacy builder (`DOCKER_BUILDKIT=0`): a named bridge stage supplies `/opt/claude-bridge` through `COPY --from=bridge`.

See [the build, verification and rollback instructions](image/rollout.md). Install compatible proxies before changing images, even for Sol.

The entrypoint copies baked models, settings and `claude-bridge.json` to `/tmp/peon`, then executes Pi under `env -i`. The bridge config places `plan: max` and `pathToClaudeCodeExecutable` under `provider`, pointing at `/usr/local/bin/claude`. For every model the clean environment contains the cell-facing Anthropic proxy URL, `ANTHROPIC_AUTH_TOKEN=proxy` (not a secret), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_AUTOUPDATER=1`, `DISABLE_TELEMETRY=1` and `CLAUDE_CODE_MAX_RETRIES=1`. The host proxy owns the outer retry schedule. HOME and the agent directory are `/tmp/peon`; no host HOME or provider secret is inherited. Only the private tmpfs copies of these three configuration files are changed to mode 0600, so Pi can update settings; the baked `/opt/peon` assets remain 0444. The baked model uses `openai-responses`, provider `peon`, model `gpt-6.1-sol`, and the literal placeholder `proxy`; its 500000-token context and 128000 output maximum match the fleet Sol entry. The explicit thinking map enables xhigh/max and disables off; pinned Pi clamps an off request to minimal, whose wire effort is low. Grammar/additional/tool-search compat switches are deliberately not copied from the fleet entry. The host proxy replaces that placeholder. Both root and `/work` remain read-only. Writable configuration and scratch disappear with the tmpfs.

The table below records the original 0.86.1 audit under `node_modules/@earendil-works/pi-coding-agent/dist/`. The build now requires 1.11.0; see the linked rollout for the new trace and required image checks.

| Tool | Fixed binary dependency | Source evidence relative to that directory |
| --- | --- | --- |
| read | Node filesystem APIs; no external command | `core/tools/read.js` lines 1–2 and 20; image handling calls Photon through `utils/image-convert.js` and `utils/image-resize-core.js`, not a CLI |
| ls | Node filesystem APIs; no external command | `core/tools/ls.js` lines 1 and 19–20 |
| grep | rg | `core/tools/grep.js` lines 52 and 101 |
| find | fd | `core/tools/find.js` lines 119 and 161; `utils/tools-manager.js` also recognizes fdfind, but this image check requires fd |
| bash | bash; which for PATH fallback | `core/tools/bash.js` lines 50 and 120; `utils/shell.js` lines 38 and 94–101; Linux process-tree cleanup uses Node signals at lines 203–208, not an external kill command |

Commands a model chooses inside bash are not a finite dependency list. The image check covers the fixed tool infrastructure and the entrypoint commands, not arbitrary utilities.

`config.js` lines 421–426 and 436–449 root agent files below `PI_CODING_AGENT_DIR`. `core/settings-manager.js` lines 60–61 and 108 place and write settings there. `main.js` lines 284–285 select in-memory sessions for `--no-session`. There is one additional writable area: output spills use the OS temporary directory, including `/tmp/pi-bash-*.log` in `core/tools/output-accumulator.js` lines 6–8 and `core/bash-executor.js` lines 34–35. The existing whole `/tmp` tmpfs already covers those files; no extra mount is needed.

The image test executes the real entrypoint with its absolute filesystem roots and proxy address relocated into a disposable fixture. It verifies that baked 0444 assets become private writable 0600 copies, HOME points at the private copy directory, an incoming key is discarded, and Docker mounts only the readonly checkout and `/tmp` tmpfs. It does not run Docker or Pi from the real image.

Before go-live, obtain Servo's argv/image review, create the separately owned slice/network/firewall prerequisites, provision read-only mirror access and the dedicated provider key, build and record the resulting workspace image digest, and run one pinned public-repo leaf before a real batch. Prove cancellation, deadline removal, a restart orphan sweep, network isolation and a warm-cache follower. None of those live actions is authorized by this code packet.

### Go-live image completion proof

Run this Bash script from the built repository root only after the image and host prerequisites are approved. Point the host Responses proxy at a controlled fake Responses upstream, or use the separately authorized real provider. Keep the baked cell URL unchanged: do not mount replacement configuration or pass a provider key into the cell. Set `SHA` to an already prepared export, `MISCHIEF_WORKSPACE_IMAGE` to the approved runtime digest, and `PROOF_ROOT` to an existing private artifact directory. The script uses the reviewed snapshot argv, with the prepared export path, generated name and medium thinking. The outer timeout and output redirection do not add Docker flags.

```bash
set -euo pipefail
: "${SHA:?Set an already prepared commit SHA}"
: "${MISCHIEF_WORKSPACE_EXPORTS_ROOT:?Set the bridge cache root}"
: "${MISCHIEF_WORKSPACE_IMAGE:?Set the approved runtime image digest}"
: "${PROOF_ROOT:?Set an existing private artifact directory}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$MISCHIEF_WORKSPACE_IMAGE" =~ ^[a-zA-Z0-9][a-zA-Z0-9./:_-]*@sha256:[0-9a-f]{64}$ ]]
exports_root=$(realpath -- "$MISCHIEF_WORKSPACE_EXPORTS_ROOT/exports")
export_path=$(realpath -- "$exports_root/$SHA")
[[ "$export_path" == "$exports_root/$SHA" && -d "$export_path" ]]
name="mischief-peon-$(node -e 'console.log(require("node:crypto").randomUUID())')"
umask 077
proof_dir=$(mktemp -d "${PROOF_ROOT%/}/peon-image.XXXXXX")
cleanup() {
  remaining=$(docker ps -aq --filter "name=^${name}$") || return 1
  if [[ -n "$remaining" ]]; then
    docker rm --force "$name" >/dev/null
  fi
}
trap cleanup EXIT
printf '%s\n' '{"instructions":"Return exactly PEON_PROBE_OK. Do not call tools.","messages":[{"role":"user","content":"Confirm the cell starts."}]}' |
  timeout --signal=TERM --kill-after=10s 15m docker run \
    --rm --init --log-driver none --interactive \
    --name "$name" --label mischief.peon=1 \
    --network mischief-peons --cgroup-parent mischief-peons.slice \
    --read-only --tmpfs /tmp:size=256m --cap-drop ALL \
    --security-opt no-new-privileges --user 65534:65534 \
    --memory 2g --memory-swap 2g --cpus 1 --pids-limit 256 \
    -v "$export_path:/work:ro" "$MISCHIEF_WORKSPACE_IMAGE" \
    pi -p --no-session --tools read,grep,find,ls,bash \
    --no-extensions --no-skills --no-prompt-templates \
    --model peon/gpt-6.1-sol --thinking medium \
    --system-prompt 'You are a read-only code review peon. The input is a JSON envelope with instructions and text messages. Follow those instructions. Inspect /work with read, grep, find, ls and bash. Quote file paths and reference evidence. Do not attempt writes or network access.' \
    --mode json >"$proof_dir/stdout.jsonl" 2>"$proof_dir/stderr.log"
node --input-type=module - "$proof_dir/stdout.jsonl" <<'NODE'
import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { workspaceCompletion } from "./apps/workspace-bridge/dist/pi-output.js";
const completion = await Effect.runPromise(
  workspaceCompletion(readFileSync(process.argv[2], "utf8"), 0)
);
if (completion.stopReason !== "stop" || completion.text.trim() !== "PEON_PROBE_OK") {
  throw new Error("Pi did not complete the probe. Inspect the private artifacts.");
}
console.log("PASS: pi -p completed under the reviewed argv.");
NODE
printf 'Private proof artifacts: %s\n' "$proof_dir"
```

The artifacts can contain repository text. Keep them private; do not attach them to a public PR. This proves basic completion only. The separate cancellation, deadline, orphan-sweep, process-reaping, daemon-log and network-isolation checks still need go-live evidence. No real-image execution has been performed by the tests in this packet.

Keep workspace routing off until those proofs pass. Rollback is to keep or turn routing off, stop the two user services through the owning deploy workflow, and sweep only labeled peon containers. Mirrors and exports contain no authoritative state.
