ARG NODE_IMAGE
ARG CLAUDE_BRIDGE_IMAGE
FROM ${CLAUDE_BRIDGE_IMAGE} AS claude_bridge
FROM ${NODE_IMAGE}
ARG NODE_IMAGE
ARG CLAUDE_BRIDGE_IMAGE
ARG PI_VERSION
RUN digest="${NODE_IMAGE##*@sha256:}"; test "${#digest}" = 64 && case "$digest" in *[!0-9a-f]*) exit 1;; esac && test "$digest" != "$NODE_IMAGE"
RUN digest="${CLAUDE_BRIDGE_IMAGE##*@sha256:}"; test "${#digest}" = 64 && case "$digest" in *[!0-9a-f]*) exit 1;; esac && test "$digest" != "$CLAUDE_BRIDGE_IMAGE"
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep fd-find python3 build-essential tar coreutils && apt-get clean && ln -s /usr/bin/fdfind /usr/local/bin/fd
RUN test "$PI_VERSION" = 1.11.0 && npm install --global "@earendil-works/pi-coding-agent@$PI_VERSION" && test "$(pi --version)" = "$PI_VERSION"
COPY --from=claude_bridge /opt/claude-bridge /opt/claude-bridge
RUN set -eu; test -s /opt/claude-bridge/COMMIT; test "$(cat /opt/claude-bridge/COMMIT)" = fb26fe84b4f466ab1f1fa01717584d88cbc7cb89; case "$(uname -m)" in x86_64) arch=x64;; aarch64|arm64) arch=arm64;; *) printf 'Unsupported Claude Code architecture: %s\n' "$(uname -m)" >&2; exit 1;; esac; cli="/opt/claude-bridge/native/linux-$arch/claude"; test -x "$cli" || { printf 'Missing executable Claude Code binary: %s; supply a bridge image with the checksum-pinned Claude Code 2.1.358 package.\n' "$cli" >&2; exit 1; }; ln -s "$cli" /usr/local/bin/claude; claude --version
RUN node -e 'const fs=require("node:fs"); const hash=require("node:crypto").createHash("sha256").update(fs.readFileSync("/usr/local/bin/claude")).digest("hex"); if(hash!==({x64:"b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5",arm64:"8e28298e689f84b8fbe66f09ecf9acade601a50383a2bf4631bb33dd1c21c401"})[process.arch] || require("/opt/claude-bridge/node_modules/@anthropic-ai/claude-agent-sdk/package.json").version!=="0.3.321") throw Error("Rebuild the bridge stage with SDK 0.3.321 and native Claude Code 2.1.358")'
COPY apps/workspace-bridge/image/full/models.json apps/workspace-bridge/image/full/settings.json /opt/peon/
RUN mkdir -p /work /home/peon/.pi/agent && cp /opt/peon/models.json /opt/peon/settings.json /home/peon/.pi/agent/ && chown -R 65534:65534 /work /home/peon
ENV PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0 RATKING_NAME=off CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 CLAUDE_CODE_DISABLE_FILE_MENTIONS=1 CLAUDE_CODE_NO_MODEL_FALLBACK=1
ENV HOME=/home/peon PI_CODING_AGENT_DIR=/home/peon/.pi/agent
ENV ANTHROPIC_BASE_URL=http://172.30.212.1:28013 ANTHROPIC_AUTH_TOKEN=proxy OPENAI_BASE_URL=http://172.30.212.1:28013/v1
USER 65534:65534
WORKDIR /work
CMD ["sleep", "infinity"]
