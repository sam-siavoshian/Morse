# The Morse Backend image. Build context: this folder (backend/).
#   docker build -t morse-backend backend
# Zero npm dependencies, so nothing is installed: the image is node + this
# source. Features and their data are bind-mounted at /data/features and
# /data/state by the manager (src/backend), never baked in.
#
# The server is the same code as `node backend/server.js`; only the bind host
# differs (0.0.0.0 inside the container, published on the host's 127.0.0.1).
FROM node:22-alpine

WORKDIR /app
COPY server.js package.json ./
COPY src/ ./src/

ENV NODE_ENV=production \
    MORSE_BACKEND_HOST=0.0.0.0 \
    MORSE_BACKEND_PORT=8787 \
    MORSE_BACKEND_FEATURES=/data/features \
    MORSE_BACKEND_DATA=/data/state

# Mount points, writable by the image's unprivileged `node` user for when the
# manager runs the container as that user (Docker Desktop on macOS/Windows).
RUN mkdir -p /data/features /data/state && chown -R node:node /data
USER node
EXPOSE 8787

# node:sqlite prints an ExperimentalWarning on Node 22; it is expected.
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
