# The plugin image. It runs as a non-root user and writes nothing at run time, so run it with a
# read-only root filesystem:
#   docker run --read-only --cap-drop ALL --security-opt no-new-privileges -p 8080:8080 \
#     -e ALEX_ISSUER=https://alex.example.com -e ALEX_PLUGIN_AUDIENCE=plugin:<connection id> <image>
# @f200/alex-plugin is a file: dependency outside this directory (the clone of the public repository beside
# the plugin), so `npm ci` cannot run with this directory as context: build with the common parent as context
# and copy the built sdk/plugin-ts next to the plugin's files. An example in the repository is the same case.
# Build it with the repository root as context, from the example's directory name:
#   docker build -f examples/plugins/<name>/Dockerfile --build-arg ENTRY=src/main.ts .
# and replace the COPY paths below with the example's paths plus a copy of sdk/plugin-ts (built).
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine
# The entry file: the template's plugin.ts; an example with src/main.ts builds with --build-arg ENTRY=src/main.ts.
ARG ENTRY=plugin.ts
# tsx writes a transform cache to the temp directory unless it is disabled, and /tmp is read-only too.
ENV NODE_ENV=production PORT=8080 TSX_DISABLE_CACHE=1 PLUGIN_ENTRY=${ENTRY}
WORKDIR /app
# The whole tree, so modules the plugin imports (src/ and the like) are in the image; .dockerignore
# keeps out node_modules, fixtures, local env files and the repository metadata.
COPY --chown=root:root . ./
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
# Files are owned by root and not writable by the user the plugin runs as.
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
ENTRYPOINT ["sh", "-c", "exec node --import tsx \"$PLUGIN_ENTRY\""]
