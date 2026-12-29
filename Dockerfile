# syntax=docker/dockerfile:1.7

FROM node:26.13.1-bookworm-slim AS node-runtime

FROM rust:1.95-bookworm AS rust-builder

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
ENV CARGO_TARGET_DIR=/app/externalservices/market-server/target
WORKDIR /app

COPY externalservices/market-server ./externalservices/market-server
COPY tools/market-seed ./tools/market-seed
COPY tools/market-seederv2 ./tools/market-seederv2
COPY tools/market-seederv3 ./tools/market-seederv3
COPY config/version.json ./config/version.json
COPY tools/lu-update/marketProgram.js tools/lu-update/atomicFile.js tools/lu-update/fileHash.js ./tools/lu-update/

RUN node -e "require('./tools/lu-update/marketProgram').buildNativeMarket('/app', { onOutput: s => process.stdout.write(s) }).then(r => { if (!r.ok) { console.error(r); process.exitCode = 1; } })" \
 && cargo build --locked --release \
      --manifest-path tools/market-seed/Cargo.toml \
 && cargo build --locked --release \
      --manifest-path tools/market-seederv2/Cargo.toml \
 && cargo build --locked --release \
      --manifest-path tools/market-seederv3/Cargo.toml


FROM node-runtime AS node-dependencies

RUN apt-get update \
 && apt-get install --yes --no-install-recommends g++ make python3 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev


FROM node-runtime AS runtime

RUN apt-get update \
 && apt-get install --yes --no-install-recommends ca-certificates curl python3 tini unzip util-linux \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --chown=node:node . .
COPY --from=node-dependencies --chown=node:node /app/server/node_modules ./server/node_modules
COPY --from=rust-builder --chown=node:node /app/externalservices/market-server/target/release/market-server /app/externalservices/market-server/target/release/market-server
COPY --from=rust-builder --chown=node:node /app/externalservices/market-server/target/release/market-server.lu-build.json /app/externalservices/market-server/target/release/market-server.lu-build.json
COPY --from=rust-builder /app/externalservices/market-server/target/release/market-seed /usr/local/bin/market-seed
COPY --from=rust-builder /app/externalservices/market-server/target/release/market-seederv2 /usr/local/bin/market-seederv2
COPY --from=rust-builder /app/externalservices/market-server/target/release/market-seederv3 /usr/local/bin/market-seederv3
COPY --chown=node:node docker/market-maintenance.toml /app/externalservices/market-server/config/market-server.local.toml

# Restore stages each file beside its destination, including root-level settings.
RUN node server/src/utils/checkSqliteVersions.js \
 && ln -s /app/externalservices/market-server/target/release/market-server /usr/local/bin/market-server \
 && mkdir -p /var/lib/evejs/logs/node-reports /var/lib/evejs/_backup /app/_local /app/_backup/lu-data \
 && chmod +x /app/docker/entrypoint.sh \
 && chown node:node /app \
 && chown -R node:node /var/lib/evejs /app/_backup /app/_local

ENV NODE_ENV=production \
    EVEJS_DATA_ROOT=/var/lib/evejs \
    EVEJS_GAMESTORE_DATA_DIR=/var/lib/evejs/gameStore/data \
    EVEJS_GAME_SERVER_BIND_HOST=0.0.0.0 \
    EVEJS_IMAGE_SERVER_BIND_HOST=0.0.0.0 \
    EVEJS_MICROSERVICES_BIND_HOST=0.0.0.0 \
    EVEJS_PROXY_LOCAL_INTERCEPT=1 \
    EVEJS_PROXY_LOOPBACK_CDN_LISTEN_PORT=26003 \
    EVEJS_REDSHIFT_MONITOR_HOST=0.0.0.0 \
    EVEJS_XMPP_SERVER_BIND_HOST=0.0.0.0

VOLUME ["/var/lib/evejs"]

EXPOSE 5222 26000 26001 26002 26003 26400 40110 40111

USER node

# Check the actual final image, its effective user, and frozen source/version.
# The identity file remains visible when Compose overlays /app/config.
RUN test -w /app \
 && node docker/lu-image-identity.js record \
 && node -e "const r = require('./tools/lu-update/marketProgram').checkWriterFenceBaseline('/app'); if (!r.ok || r.how !== 'lu-native-receipt') throw new Error(JSON.stringify(r));"

ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/app/docker/entrypoint.sh"]
CMD ["all"]
