ARG NODE_IMAGE
FROM ${NODE_IMAGE}
ARG NODE_IMAGE
RUN digest="${NODE_IMAGE##*@sha256:}"; test "${#digest}" = 64 && case "$digest" in *[!0-9a-f]*) exit 1;; esac && test "$digest" != "$NODE_IMAGE"
WORKDIR /opt/claude-bridge
COPY COMMIT package.json package-lock.json ./
COPY src/ ./src/
RUN set -eu; test "$(cat COMMIT)" = 54432754ca2054159f5f464892c596415dedbe6a; npm ci --ignore-scripts --omit=dev; test "$(node -p 'require("./node_modules/@anthropic-ai/claude-agent-sdk/package.json").version')" = 0.3.321
RUN set -eu; case "$(uname -m)" in \
    x86_64) arch=x64; hash=b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5;; \
    aarch64|arm64) arch=arm64; hash=8e28298e689f84b8fbe66f09ecf9acade601a50383a2bf4631bb33dd1c21c401;; \
    *) echo 'Use a glibc Linux x64 or arm64 builder.' >&2; exit 1;; esac; \
    archive="$(npm pack --pack-destination /var/tmp --ignore-scripts --silent "@anthropic-ai/claude-code-linux-$arch@2.1.358")"; \
    mkdir -p "native/linux-$arch"; tar -xzf "/var/tmp/$archive" --strip-components=1 -C "native/linux-$arch" package/claude; \
    echo "$hash  native/linux-$arch/claude" | sha256sum -c -; chmod 0555 "native/linux-$arch/claude"; \
    "native/linux-$arch/claude" --version
