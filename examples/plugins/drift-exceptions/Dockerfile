# The plugin image, from the SDK template (sdk/plugin-ts/template/Dockerfile). It runs as a non-root user and
# writes nothing at run time, so run it with a read-only root filesystem:
#   docker run --read-only --cap-drop ALL --security-opt no-new-privileges -p 8080:8080 \
#     -e ALEX_ISSUER=https://alex.example.com -e ALEX_PLUGIN_AUDIENCE=plugin:<connection id> \
#     -e DRIFT_REGISTER_URL=https://exceptions.example.com/register.json -e DRIFT_REGISTER_TOKEN <image>
# With -e ALEX_PLUGIN_FIXTURES=1 it judges against the built-in demo register and needs neither.
# Inside this repository @f200/alex-plugin is a file: dependency outside the build context; in your own
# repository depend on the published package so that `npm ci` resolves it.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine
ENV NODE_ENV=production PORT=8080
WORKDIR /app
# The whole tree, so src/ is in the image; .dockerignore keeps out node_modules, fixtures, local env files and
# the repository metadata. Fixture mode needs no file: its data is in src/.
COPY --chown=root:root . ./
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
# Files are owned by root and not writable by the user the plugin runs as.
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
# Node 22.18+ runs the TypeScript sources directly.
ENTRYPOINT ["node", "src/main.ts"]
