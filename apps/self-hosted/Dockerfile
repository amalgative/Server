# Amalgative Server (self-hosted) — the BETA image.
#
# Build from the REPO ROOT (the context must be the root; .dockerignore is there):
#   docker build -f apps/self-hosted/Dockerfile -t amalgative-server:0.1.0-beta .
#   docker run -d -p 8788:8788 -v amed-data:/data amalgative-server:0.1.0-beta
#   docker logs <container>     # first start: host code and admin token, ONCE
# or: docker compose -f apps/self-hosted/docker-compose.yml up -d --build
#
# ⚠⚠ The image runs the SAME esbuild bundle as the download zips, built here by
# tools/package-server.mjs with the beta build constant baked in. So it needs no
# licence key, and it stops starting ~120 days after AMED_RELEASED (default: the day
# the image is built). That date is a BUILD argument and becomes text in the bundle;
# no runtime environment variable can move it.
#
# Settings: environment variables, or /data/server.env, which the first start
# creates in the volume with a random admin token and host code. A non-empty
# environment variable wins over the file.

# ── build: install dev deps (esbuild) and bundle ─────────────────────────────
# Node 24 LTS, the same release as the zips (tools/package-server.mjs NODE_VERSION).
FROM node:24.21.0-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages ./packages
COPY apps ./apps
COPY tools ./tools
# ⚠ npm ci: the lockfile is enforced. The old `npm install … || npm install` was not.
RUN npm ci --ignore-scripts --no-audit --no-fund
ARG AMED_RELEASED=
RUN node tools/package-server.mjs --bundle-only --layout docker --out /out ${AMED_RELEASED:+--released "$AMED_RELEASED"}

# ── runtime: the bundle and nothing else ─────────────────────────────────────
FROM node:24.21.0-slim
WORKDIR /app
COPY --from=build /out/ ./
RUN mkdir -p /data && chown node:node /data

ENV AMED_SERVER_HOST=0.0.0.0 \
    AMED_SERVER_PORT=8788 \
    AMED_DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 8788
USER node

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.AMED_SERVER_PORT||8788)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
