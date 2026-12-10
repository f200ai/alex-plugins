# The plugin image. It runs as a non-root user and writes nothing at run time, so run it with a
# read-only root filesystem:
#   docker run --read-only --cap-drop ALL --security-opt no-new-privileges -p 8080:8080 \
#     -e ALEX_ISSUER=https://alex.example.com -e ALEX_PLUGIN_AUDIENCE=plugin:<connection id> \
#     -e FLAGS_API_URL=https://flags.example.com -e FLAGS_API_TOKEN <image>
# ALEX_PLUGIN_FIXTURES=1 serves the in-memory fixture flags instead, with no token.
# Inside this repository the SDK is a file: dependency outside the build context: depend on the published
# @f200/alex-plugin before you build this image. Node 22.18+ runs the TypeScript sources without tsx.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine
# tsx writes a transform cache to the temp directory unless it is disabled, and /tmp is read-only too.
ENV NODE_ENV=production PORT=8080 TSX_DISABLE_CACHE=1
WORKDIR /app
# The whole tree, so modules the plugin imports (src/ and the like) are in the image; .dockerignore
# keeps out node_modules, fixtures, local env files and the repository metadata.
COPY --chown=root:root . ./
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
# Files are owned by root and not writable by the user the plugin runs as.
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
ENTRYPOINT ["node", "src/main.ts"]
