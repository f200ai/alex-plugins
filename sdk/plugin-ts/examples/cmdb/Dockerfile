# The cmdb example plugin. Build from sdk/plugin-ts:
#   docker build -f examples/cmdb/Dockerfile -t acme-cmdb-plugin:0.2.0 .
# The default command serves the plugin on :8080; ALEX_PLUGIN_FIXTURES=1 serves its fixtures.
FROM node:24-alpine AS build
WORKDIR /plugin
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.examples.json ./
COPY src ./src
COPY examples ./examples
RUN npm run build:examples && npm prune --omit=dev

FROM node:24-alpine
WORKDIR /plugin
ENV NODE_ENV=production PORT=8080
COPY --from=build /plugin/package.json ./
COPY --from=build /plugin/node_modules ./node_modules
COPY --from=build /plugin/dist-examples ./dist-examples
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=6 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1
CMD ["node", "dist-examples/examples/cmdb/plugin.js"]
