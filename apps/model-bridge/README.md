# Opus review bridge

This adapter runs text-only review calls through Pi's `claude-bridge` provider and Claude Code. It does not call Anthropic's Messages API directly.

## Routes

- `POST /v1/responses` accepts the text-only subset emitted by the pinned pi-ai Responses client. Requests require bearer authentication and `stream: true`.
- `GET /healthz` returns `inFlight`, `version` and `models` keyed by exact ID (`ready`, `blocked` or `unknown`, with a reason when unavailable). It does not start a model call.

The request schema accepts text messages, including prior assistant text, and rejects unknown keys, images and tools. In addition to model, instructions, input, effort, cache key and output cap, it accepts the wire fields pi-ai sends: `store: false`, `include: ["reasoning.encrypted_content"]` and `reasoning.summary: "auto"`. Those compatibility fields do not enable storage or extra behavior.

The bridge waits for the child to exit before sending SSE headers. It then emits one text delta and the final usage. This keeps subprocess failures as HTTP errors rather than successful HTTP responses with broken streams. Cache-read and cache-write counts come from Pi's final assistant message.

The bridge waits up to two seconds for the first Pi catalogue check before opening the port. Until then a refused connection puts the gateway thinker on hold. If the check is still pending when the port opens, health answers immediately and reviews receive 503. Pi checks again two minutes after each check finishes. `lastCheckAgeSeconds` is null until the first check finishes and then measures time since the last completed check, successful or not. If it exceeds ten minutes, admission and `/healthz` treat both versions as unknown (503), even a previously blocked one. This guard runs on reads, not on the polling loop. Check the process and restart it if polling has stopped. Logging failures do not stop checks. A check has a 30-second deadline, never overlaps another and uses none of the four call slots. Only a listing with at least one `claude-bridge` Opus 5.x row is authoritative. An absent or misconfigured row in that listing immediately blocks only that ID (HTTP 400). The Worker fails the step with the reason and uses its existing failure notice to the configured submitter. Calls already running can finish. If Pi 1.11.0 warns that it used a custom ID for the requested model, the bridge discards that answer and blocks the ID without logging stderr. A replacement that still lists the ID but shrinks its context can slip through between checks (normally two minutes plus probe time). The bridge and cliproxy both lower `max` to `xhigh` independently.

A pending or failed first check returns 503 with `Retry-After: 120`. Pi can exit successfully with no matching rows when the extension fails to load. That counts as a failed check, as do crashes, timeouts and probe defects. If Pi cannot resolve the qualified model at call startup, that call gets the same 503 without changing admission for other calls. After a successful listing, one failed probe leaves the last result intact so a slow Pi launch need not interrupt work. Two consecutive failures park previously ready IDs; confirmed bad rows stay blocked until a successful listing. Look for `opus_blocked` and `opus_restored` on transitions. The Worker holds 503s and resumes automatically up to its configured limit. With the default six automatic resumes, the 120-second hint plus jitter (windows of 30, 60, 120, 240, 480 and 900 seconds) adds 12 to 42½ minutes of scheduled delay, excluding request and alarm latency. After the last failed resume, the existing hold alarm goes to the configured targets and submitter when mail is wired. After that, fix Pi, verify readiness and call `resumeRun`.

Four calls may run at once. Further calls receive 429 and `retry-after`. Rate-limit failures also return 429. Upstream server and transport failures normalize to 500 so Mischief applies its existing retry-then-hold policy. Authentication and request failures return 4xx. A call past 1380 seconds returns 504, before the gateway's 1440-second timeout. The scoped process adapter terminates the child process group during cleanup.

## Configuration

With both `MISCHIEF_OPUS_BRIDGE_URL` and `MISCHIEF_OPUS_BRIDGE_KEY` set, the gateway resolves `opus` to `claude-opus-5-6` for ordinary thinks. The URL includes `/v1`. Exact names `claude-opus-5-5` and `claude-opus-5-6` stay exact. The bridge accepts only these two IDs. Other Opus names fail validation rather than falling back to a guessed model.

Workspace jobs use a separate bridge. Workspace `opus` now selects 5.6 and either exact ID keeps its version. Upgrade both proxies, images and the workspace bridge [before deploying this Worker](../workspace-bridge/image/rollout.md).

For catalogue checks and reviews, Pi and Claude Code use a permanent private `HOME` (0700), separate from the temporary `PI_CODING_AGENT_DIR` that holds the proxy key. Claude Code transcripts remain in `$HOME/.claude/projects` under that private home after restarts. Allow roughly 5–15 MB per busy day. The bridge never cleans this directory or links it to the service user’s existing transcripts. The service user’s `~/.claude/settings.json` cannot override the configured proxy URL or key.

The bridge reads these variables:

| Variable | Purpose |
| --- | --- |
| `MISCHIEF_OPUS_BRIDGE_KEY` | Shared bearer key |
| `MISCHIEF_OPUS_HOME` | Optional dedicated absolute child home; defaults to `~/.local/state/mischief/opus-home`. The service home itself is refused. |
| `MISCHIEF_OPUS_PI_BIN` | Absolute Pi launcher path |
| `MISCHIEF_OPUS_CLAUDE_BIN` | Absolute Claude Code executable path |
| `MISCHIEF_OPUS_EXTENSION` | Absolute `claude-bridge` extension entry |
| `MISCHIEF_OPUS_CLIPROXY_URL` | Claude Code's proxy base URL |
| `MISCHIEF_OPUS_CLIPROXY_KEY` | Proxy client credential, separate from the bearer key |
| `MISCHIEF_OPUS_LISTEN_HOST` | Listener interface; defaults to loopback |
| `MISCHIEF_OPUS_LISTEN_PORT` | Listener port; defaults to 28010 |

Each bridge process creates a private agent directory containing retry-disabled settings and its `claude-bridge.json`. Each call gets a separate empty working directory. Prompts travel over stdin, never argv. The child receives an allowlisted environment, `RATKING_NAME=off`, disabled bridge debug logging, no extension discovery, only the explicit bridge extension, and no tools, skills or prompt templates. Logs contain counts, exit codes, status and duration, not prompts or stderr text.

Efforts `low`, `medium`, `high` and `xhigh` pass through. The gateway and the bridge each lower `max` to `xhigh`, including requests from older callers. The provider's `plan: "max"` selects a subscription tier, not effort. The bridge refuses `off` and `minimal`.

Both IDs have a 1,000,000-token context and a 128,000-token output ceiling. List prices per million tokens are $4 input, $20 output, $0.20 cache read and $5 cache write. Sources: the Anthropic entries in `@earendil-works/pi-ai` 1.11.0 (`dist/providers/data/anthropic.json`) and [Anthropic's Opus 5.6 overview](https://platform.claude.com/docs/en/models/opus-5-6/overview). The child receives the requested cap via `CLAUDE_CODE_MAX_OUTPUT_TOKENS`. Claude Code can continue a truncated turn internally. If it exhausts its continuations and reports the output ceiling, the bridge returns partial text with `response.incomplete` and reason `max_output_tokens`, not a completed verdict.

### The model that answers

A think runs on the model its plan names. When Opus declines a request, Claude Code asks `claude-opus-4-8` instead unless `CLAUDE_CODE_NO_MODEL_FALLBACK=1` is set, so the bridge sets it on every child. All 29 Claude Code versions tried, from 2.1.325 to 2.1.358, honour it. Claude Code still retries once on the same model.

Claude Code also attaches a local file by itself when a prompt holds an at sign directly followed by its path, and a prompt can hold text from outside. The bridge therefore sets `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` on every child, so the provider gets the path but not the content.

The bridge also compares the model named in Pi's `message_end` with the requested one. The exact name counts, or that name with a date, as `-20261201` or `-2026-12-01`. A different model gives a 400 that names both. Pi reports the answering model only with pi-claude-bridge `fb26fe8` or later. With an older extension every answer gets a 503 that names `MISCHIEF_OPUS_EXTENSION`, and the run is held.

A declined request gives a 400 with a fixed text, so the Worker fails the step instead of holding and repeating it. The provider's explanation and category are not passed on. `test/claude-code-declines.json` holds the texts Claude Code 2.1.358 reports for a decline: `recorded` against a stand-in provider, `live` from a real one. Record them again at every Claude Code upgrade: a wording the bridge does not know becomes a 500, which is held and retried.

## Deployment boundary

Nothing enables or deploys this service automatically. The celld stack declares its user unit only when the bridge URL is set. `MISCHIEF_OPUS_BRIDGE_ENTRY` names an already-built entry on that host. The unit reads a private `opus-bridge.env` under the instance's configuration directory. The operator must stage the built bridge and supply that file before applying the plan. Worker bearer keys stay in the private bindings file, never Alchemy state or plain deployment vars.

The bridge unit does not change celld's slice limits. It runs outside `mischief.slice` with its own cap: `MemoryHigh=3.5G`, `MemoryMax=4G` and no swap, shared by up to four Pi and Claude Code children. Start with a same-host loopback listener. The inspected celld fetch implementation delegates outbound HTTP to reqwest without a loopback/private-address filter. This is source evidence only: confirm `/healthz` from the actual deployed isolate before enabling reviews. A deployment on another host needs its own approved private route.

Roll out consumers of the new ID before callers:

1. Check the host binaries first. The tested combination is Pi 1.11.0, pi-claude-bridge `fb26fe8` and Claude Code 2.1.358. Update the extension before the bridge: the previous bridge works with `fb26fe8`, but this one holds every think on an older extension. Run Pi with `--no-extensions -e <extension> --list-models claude-opus-5-`. Both exact IDs must appear under `claude-bridge` with 1M context, 128K output and thinking enabled. The service starts even if neither row passes. Check both `models` entries in `/healthz` before switching traffic. Restore compatible binaries if a row fails; the next good probe restores that version without a restart.
2. Restart the model bridge while the old Worker still sends 5.5. Check health, then send one short review per exact ID. The bridge refuses an answer from another model, so a completed review proves the returned model. Verify a `max` request reaches the provider as `xhigh` before any upstream effort normalization. Restore the previous bridge if either probe fails.
3. Deploy the Worker. Run a fixed-diff `change-review@1` on `opus`; verify a decoded verdict, the exact quote and a 5.6 provider response. Resume an exact 5.5 review and check a 5.5 response. After the workspace bridge upgrade, confirm workspace `opus` answers on 5.6 and exact 5.5 still answers on 5.5. If needed, stop submitting new 5.6 work and finish or park pinned 5.6 runs before reverting the Worker. Keep the dual-ID bridge until no caller needs 5.6.
4. Only then enable exact 5.6 in clients for ordinary thinks. Preserve exact 5.5 when compiling older plans, and enable workspace 5.6 only after the workspace checks pass. Roll back clients first. Removing the bridge URL or key disables both versions; it is not a version rollback.
