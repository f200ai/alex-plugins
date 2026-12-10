# The plugin image, from sdk/plugin-ts/template/Dockerfile. It runs as a non-root user and writes nothing at
# run time, so run it with a read-only root filesystem:
#   docker run --read-only --cap-drop ALL --security-opt no-new-privileges -p 8080:8080 \
#     -e ALEX_ISSUER=https://alex.example.com -e ALEX_PLUGIN_AUDIENCE=plugin:<connection id> \
#     -e TRACKER_URL=https://tracker.example.com -e TRACKER_TOKEN <image>
# TRACKER_URL is a setting (that host by default), TRACKER_TOKEN the one secret; ALEX_PLUGIN_FIXTURES=1 serves
# the fixtures without either.
# package.json points @f200/alex-plugin at ../../../sdk/plugin-ts, which is outside this build context:
# depend on the published package before you build the image.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine
ENV NODE_ENV=production PORT=8080
WORKDIR /app
# The whole tree, so src/ is in the image; .dockerignore keeps out node_modules, fixtures and local files.
COPY --chown=root:root . ./
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
# Files are owned by root and not writable by the user the plugin runs as.
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
ENTRYPOINT ["node", "src/main.ts"]
