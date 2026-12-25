ARG PI_IMAGE
ARG CLAUDE_BRIDGE_IMAGE
FROM ${CLAUDE_BRIDGE_IMAGE} AS bridge
FROM ${PI_IMAGE}
ARG PI_IMAGE
ARG CLAUDE_BRIDGE_IMAGE
USER 0
RUN digest="${PI_IMAGE##*@sha256:}"; test "${#digest}" = 64 && case "$digest" in *[!0-9a-f]*) exit 1;; esac && test "$digest" != "$PI_IMAGE"
RUN export PATH=/usr/local/bin:/usr/bin:/bin; for binary in pi node /bin/sh /usr/bin/env mkdir cp chmod bash which rg fd find cat ln uname; do command -v "$binary" || { printf 'Base image is missing %s on the cell PATH; supply a pinned base with this tool.\n' "$binary" >&2; exit 1; }; done; version="$(/usr/bin/env -i PATH="$PATH" HOME=/tmp/peon PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0 RATKING_NAME=off pi --version)" || exit 1; printf 'Pi version: %s; audited version: 1.11.0\n' "$version"; test "$version" = "1.11.0" || { printf 'Pi version mismatch. Re-run the binary and writable-path audit and update this gate before choosing a different base.\n' >&2; exit 1; }
RUN digest="${CLAUDE_BRIDGE_IMAGE##*@sha256:}"; test "${#digest}" = 64 && case "$digest" in *[!0-9a-f]*) exit 1;; esac && test "$digest" != "$CLAUDE_BRIDGE_IMAGE"
COPY --from=bridge /opt/claude-bridge /opt/claude-bridge
RUN set -eu; test -s /opt/claude-bridge/COMMIT; test "$(cat /opt/claude-bridge/COMMIT)" = 54432754ca2054159f5f464892c596415dedbe6a; case "$(uname -m)" in x86_64) arch=x64;; aarch64|arm64) arch=arm64;; *) printf 'Unsupported Claude Code architecture: %s\n' "$(uname -m)" >&2; exit 1;; esac; cli="/opt/claude-bridge/native/linux-$arch/claude"; test -x "$cli" || { printf 'Missing executable Claude Code binary: %s; supply a bridge image with the checksum-pinned Claude Code 2.1.358 package.\n' "$cli" >&2; exit 1; }; ln -s "$cli" /usr/local/bin/claude; claude --version
RUN node -e 'const fs=require("node:fs"); const hash=require("node:crypto").createHash("sha256").update(fs.readFileSync("/usr/local/bin/claude")).digest("hex"); if(hash!==({x64:"b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5",arm64:"8e28298e689f84b8fbe66f09ecf9acade601a50383a2bf4631bb33dd1c21c401"})[process.arch] || require("/opt/claude-bridge/node_modules/@anthropic-ai/claude-agent-sdk/package.json").version!=="0.3.321") throw Error("Rebuild the bridge stage with SDK 0.3.321 and native Claude Code 2.1.358")'
COPY image/models.json image/settings.json image/claude-bridge.json image/entrypoint.sh /opt/peon/
RUN chmod 0555 /opt/peon/entrypoint.sh && chmod 0444 /opt/peon/models.json /opt/peon/settings.json /opt/peon/claude-bridge.json
USER 65534:65534
WORKDIR /work
ENTRYPOINT ["/opt/peon/entrypoint.sh"]
CMD ["pi", "--help"]
