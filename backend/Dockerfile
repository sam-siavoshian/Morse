# The Morse Backend as a small, non-root, read-only-rootfs-friendly image.
# Zero npm dependencies, so there is nothing to install — just copy the source.
# Features and their data live on a mounted volume at /data, not in the image.
#
# The server is the SAME code as `node backend/server.js` on the host; only the
# port binding differs (0.0.0.0 inside the container, published to 127.0.0.1 on
# the host by the manager: `-p 127.0.0.1:<port>:8787`).
FROM node:22-alpine

# Non-root. node:alpine already ships an unprivileged `node` user (uid 1000).
WORKDIR /app

# Only the backend tree plus the one shared module it imports. A top-level
# package.json marks the whole tree as ES modules (there is no repo-root
# package.json inside the image), so src/shared/paths.js parses as ESM.
COPY --chown=node:node backend/ ./backend/
COPY --chown=node:node src/shared/ ./src/shared/
RUN echo '{"type":"module"}' > /app/package.json && chown node:node /app/package.json

ENV NODE_ENV=production \
    MORSE_BACKEND_HOST=0.0.0.0 \
    MORSE_BACKEND_PORT=8787 \
    MORSE_BACKEND_FEATURES=/data/features \
    MORSE_BACKEND_DATA=/data/state

# Features + per-feature kv/blob state persist here, outside the (read-only) rootfs.
VOLUME ["/data"]
RUN mkdir -p /data && chown -R node:node /data

USER node
EXPOSE 8787

# The container only ever listens on loopback as published by the host; the
# bearer token is injected as MORSE_BACKEND_TOKEN at `docker run`.
CMD ["node", "backend/server.js"]
