# Workspace images: Pi 1.11.0, Opus 5.6 and full-box Astra and Sol 6.2

## Build and verify before switching traffic

Run from the repository root on the image builder. Supply `NODE_IMAGE` (Debian glibc Node 24 with npm and tar) and `PI_IMAGE` (the read-only base rebuilt with stock `@earendil-works/pi-coding-agent@1.11.0` and the binaries in the root workspace Dockerfile) as immutable `name@sha256:…` references. `BRIDGE_REPO` is a local checkout of pi-claude-bridge. Use a new empty `STAGE` and a separate absolute `PROOF` directory. These are build instructions, not image receipts.

```bash
set -euo pipefail
w=apps/workspace-bridge
rev=fb26fe84b4f466ab1f1fa01717584d88cbc7cb89
mkdir "$STAGE" "$PROOF"
git -C "$BRIDGE_REPO" archive "$rev" package.json package-lock.json src | tar -x -C "$STAGE"
printf '%s\n' "$rev" > "$STAGE/COMMIT"
docker build -f "$w/image/bridge.Dockerfile" --build-arg NODE_IMAGE="$NODE_IMAGE" -t mischief-claude-bridge:fb26fe8-358 "$STAGE"
```

Record the resulting digest through the approved image workflow. Set `CLAUDE_BRIDGE_IMAGE` to that immutable reference. The stage uses the extension’s own lockfile, SDK 0.3.321 and the separately checksummed native `@anthropic-ai/claude-code-linux-{x64,arm64}@2.1.358`. The SDK’s bundled executable is not the selected CLI. Both final images check the executable hash and SDK version again.

```bash
docker build --build-arg PI_IMAGE="$PI_IMAGE" --build-arg CLAUDE_BRIDGE_IMAGE="$CLAUDE_BRIDGE_IMAGE" -t mischief-peon:pi111 "$w"
docker build -f "$w/image/full/Dockerfile" --build-arg NODE_IMAGE="$NODE_IMAGE" --build-arg PI_VERSION=1.11.0 --build-arg CLAUDE_BRIDGE_IMAGE="$CLAUDE_BRIDGE_IMAGE" -t mischief-peon-full:pi111 .
pnpm --filter @mischief/worker exec esbuild ../workspace-bridge/test/verify-image.ts --bundle --platform=node --format=esm --outfile="$PROOF/verify-image.mjs"
verify() {
  docker run --rm --network none --read-only --cap-drop ALL --user 65534:65534 \
    --tmpfs /tmp:size=256m --workdir /work --entrypoint node \
    -e HOME=/tmp -e PI_OFFLINE=1 -e DISABLE_AUTOUPDATER=1 -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    -v "$PROOF/verify-image.mjs:/verify-image.mjs:ro" "$1" /verify-image.mjs "$2"
}
verify mischief-peon:pi111 readonly
verify mischief-peon-full:pi111 full
```

Rebuild any derived browser image against the new full digest and repeat `verify` in full mode. Record all digests. The script uses a loopback stand-in, temporary copies of baked settings and fresh homes. It checks Sol 6.1, then Sol 6.2 and Astra in full mode only, then both exact Opus IDs, catalogue limits, wire effort, tool exposure, the answering model Pi reports for Opus, JSON completion, and that a path in the prompt does not attach the file. It reads the setting for that from the image itself. It does not start Pi through the real entrypoint or restore existing sessions. Prove those separately with the real manager and confinement checks, including read-only checkout, shell and browser tools, full-box writes, clone/restore, cleanup, memory and tmpfs headroom. A failure here means keep the previous image.

## Evidence and differences

- Stock Pi 0.86.1 and 1.11.0 on Linux x64, with fresh homes and only loopback available, sent Sol to `/v1/responses` at low, medium, high, xhigh and max. A synthetic `ls` call returned a function result on the next turn and both runs ended at `agent_settled`. The tools remained read, grep, find, ls and bash. Model identity text, glob descriptions, cache keys, transport versions and body sizes differ. Do not assume a cache hit across the change.
- In pi-ai 1.11.0 `dist/api/openai-responses.js`, the session header is `session-id` instead of `session_id`. Replaying both Sol tool turns through the previous proxy failed on that header. The new proxy accepted both versions. The old proxy accepted both 5.5 captures but rejected 5.6 and would not start with the expanded list.
- Read-only Pi runs with `--no-extensions`; only Opus adds `-e /opt/claude-bridge/src/index.ts`. Full Pi loads `/opt/claude-bridge` through the baked settings package. Both use `/usr/local/bin/claude`. `plan: max` is the subscription setting, not effort. A custom-model warning is a failed rollout check. Claude Code 2.1.358 sent the same beta list for both IDs, five read-only MCP tools and the deferred placeholder. Both sent 128000 and preserved high and xhigh. Check before any upstream effort rewrite.
- Pi 1.11.0 `dist/main.js`, `utils/version-check.js`, `utils/tools-manager.js` and `core/package-manager.js` use offline mode. Keep version checks, auto-update and telemetry disabled. Local traces showed settings locks, auth and model storage, and a Node compile cache; no external connections were needed. Keep agent files, Claude state and temporary output off the checkout. Check actual image writes and egress during the confined proof; disabling telemetry is not a firewall.
- Limits and per-million prices for both IDs: 1M context, 128K output, $4 input, $20 output, $0.20 cache read and $5 cache write, from `@earendil-works/pi-ai@1.11.0` `dist/providers/data/anthropic.json`. Use the provider response and proxy receipt for live identity and spend, not model prose.

## Provider error signals

Pi and Claude Code recognise some provider errors by their wording, and both model proxies send their own sentences for those. Check them again at every Pi or Claude Code upgrade: run the new binaries through the proxy against a stand-in provider, with the texts in `test/claude-code-recoveries.json`, and compare the reactions. Do it for both proxies, the full one with the settings from `image/full`, where Pi compacts and retries. Compare Pi's `isRetryableAssistantError` on the provider's text and on ours for every kind of 429. Check too that a run at every thinking level and one with a long history get no 403 from the proxy. Record the texts for a declined request too, in `apps/model-bridge/test/claude-code-declines.json`, and check that no request to another model follows. Update the files only with what you recorded. See [Provider errors](../README.md#provider-errors).

## Proxy model alarms

On the box host, poll unauthenticated `GET /healthz` on both proxy listeners: read-only at `172.30.211.1:28012` (`MISCHIEF_PEON_MODELS`) and full at `172.30.212.1:28013` (`MISCHIEF_PEON_FULL_MODELS`). Both return HTTP 200 for a running proxy. Alarm on an unreachable listener, invalid response or `status` other than `ok`. Check the actual served list too: Opus 5.6, Sol 6.2 and Astra are optional until step 2. A healthy legacy response is:

```json
{
  "status": "ok",
  "models": ["gpt-6.1-sol", "claude-opus-5-5"],
  "dropped": 0,
  "missing": []
}
```

Watch each proxy's startup error log for `peon_proxy_models_degraded`. One event names the `setting`, zero-based `positions` of discarded entries, `missing` baseline models (Sol or 5.5), and served `models`. The proxy discards unknowns, non-strings and later duplicates without printing their values. It serves the remaining IDs, reports `degraded` and a `dropped` count, and returns 403 for unserved IDs. Invalid JSON, a non-array or no usable ID stops startup. Restore the affected list, restart that proxy and verify health and the expected IDs again. Health checks never book spend or contact the provider.

## Switch order and recovery

`CLAUDE_CODE_NO_MODEL_FALLBACK=1` is part of the images: checkouts get it from `entrypoint.sh`, so only from a rebuilt checkout image. The box service also passes it to every full box container it creates; an existing container keeps the environment it was created with. Until then a declined request ends in the proxy's 403 for `claude-opus-4-8`. The check of the answering model depends on the images in the same way: it needs the extension they carry, and an existing container keeps the extension of its image.

`CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` is set in the same places. The box service also passes it with every prompt, so boxes created earlier get it as soon as the service is upgraded. Checkouts get it only from a rebuilt checkout image.

**Do not merge either Worker change (packet B or the `spawnPeon` Worker half) until step 3 is complete. For `spawnPeon`, also upgrade the box service first.** The box decoder can merge early: it accepts the five exact IDs without changing how stored aliases resolve. Any Worker release from main, even an unrelated one, would otherwise send new `opus` jobs to 5.6 too soon. The old box service rejects exact model IDs with HTTP 400 before creating a box. The Worker records a terminal `BoxSpawnRejected` and leaves the peon suspended. After fixing the service, use a fresh peon ID.

1. Save both proxy environments and current image references. Install both new proxies with the legacy model sets. Check Sol and exact 5.5 from old images. If either fails, restore the old proxy before changing env or images.
2. Before widening either model list, verify both proxies enforce model-specific routes. Sol and Astra use `/v1/responses`; both Opus IDs use `/v1/messages`. On the full proxy a mismatched pair must return 403 with no manager admission or upstream request, including with `?beta=true`. Add `claude-opus-5-6` to both `MISCHIEF_PEON_MODELS` and `MISCHIEF_PEON_FULL_MODELS`, keeping `gpt-6.1-sol` and `claude-opus-5-5` exactly once. Add `gpt-6.2-sol` and `gpt-6.3-astra` **only** to `MISCHIEF_PEON_FULL_MODELS`. Restart and require `ok` with five IDs on full and three on read-only. Check every route with a stand-in and require 403 for the two full-only IDs on read-only. Restore the old lists if needed. Never give an old proxy the expanded set.
3. Record the verified image digests and test the switch back to the previous digests once. Deploy the compatible manager with the verified full and browser digests. Keep existing boxes and sessions intact. Run at least one real box job per model before declaring this step complete. Check Sol 6.1, then 5.5, then 5.6 through each proxy, plus exact Sol 6.2 and Astra through full. Verify tools and response model, output cap, effort and spend. Switch back to previous digests on failure. Keep the compatible proxies until all new images have drained, including Sol-only boxes.
   - Verify Docker reports init enabled. Time an idle stop and a stop during a turn. Init forwards TERM to sleep; it does not drain an independent Pi exec. Check for no live processes, preserved committed results and a cut-off receipt for interrupted work, not a fixed exit code or ten-second delay.
   - Prove `TMPDIR=/var/tmp` is writable on disk at first use, wake, clone and restore. Leave nested private files and a link to a work sentinel. Verify the stopped-temp helper removes the files and link, keeps the sentinel and mount, and exits before its timeout. Check a timed-out helper is removed and that a legacy container without this mount can suspend and resume. Check snapshots exclude temp.
4. Verify existing peons and clones keep stored `sol` on 6.1 and `opus` on 5.5. Switch the workspace bridge, then the Worker. A new `spawnPeon` with `opus` must store exact 5.6. On Worker rollback keep the upgraded service, images and proxies: existing 5.5 peons stay on 5.5, and the old Worker sends literal `opus` for new spawns, selecting 5.5 again. The previous bridge refuses exact 5.6; an old image can fall back to a custom ID. Neither is an acceptable pairing for new 5.6 work. Check that a frozen 5.5 review stays on 5.5 and a new `opus` checkout uses 5.6. On failure stop new 5.6 submissions and restore the preceding Worker first. Keep compatible dependencies for already frozen jobs; never relabel them.
5. Only then change Peons submission and cost reporting. Preserve exact and qualified 5.5, freeze new aliases at submission, and price both IDs. Long-lived `spawnPeon` has separate compatibility rules; do not infer support from a workspace think.
