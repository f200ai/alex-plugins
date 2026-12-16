# The twelve example plugins in fixture mode, in one image: run-fixtures.sh starts each on its own port
# (8101 to 8112) and stops the container when one exits. Built from the REPOSITORY ROOT, since the
# plugins depend on the SDK in sdk/plugin-ts through a file: path:
#   docker build -f examples/plugins/Dockerfile -t example-plugins .
#   docker run --read-only --cap-drop ALL --security-opt no-new-privileges -p 8101-8112:8101-8112 \
#     -e ALEX_ISSUER=https://alex.example.com example-plugins
# Each plugin's own Dockerfile builds it alone against the published SDK; this one is for hosting the
# demo set on an install (deploy/terraform/agent-alex/example_plugins.tf).
# Both stages name the same Alpine release, so the node binary copied into the runtime stage runs on the musl it
# was built against.
FROM node:22-alpine3.25@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS build
WORKDIR /src

COPY sdk/plugin-ts/package.json sdk/plugin-ts/package-lock.json sdk/plugin-ts/
RUN cd sdk/plugin-ts && npm ci --no-audit --no-fund
COPY sdk/plugin-ts/ sdk/plugin-ts/
RUN cd sdk/plugin-ts && npm run build && npm prune --omit=dev --no-audit --no-fund

COPY examples/plugins/ examples/plugins/
# Only what runs: the SDK's package, build and runtime modules, and per plugin its sources, manifest
# and production modules. The relative file: links in node_modules keep pointing at /app/sdk/plugin-ts.
RUN set -eu; \
    mkdir -p /out/sdk/plugin-ts /out/examples/plugins; \
    cp -a sdk/plugin-ts/package.json sdk/plugin-ts/dist sdk/plugin-ts/schema sdk/plugin-ts/node_modules /out/sdk/plugin-ts/; \
    cp examples/plugins/run-fixtures.sh /out/examples/plugins/; \
    for p in $(sh examples/plugins/run-fixtures.sh names); do \
      (cd "examples/plugins/$p" && npm ci --omit=dev --no-audit --no-fund); \
      mkdir -p "/out/examples/plugins/$p"; \
      cp -a "examples/plugins/$p/package.json" "examples/plugins/$p/plugin.yaml" "examples/plugins/$p/src" \
        "examples/plugins/$p/node_modules" "/out/examples/plugins/$p/"; \
    done
# The node binary and the C++ runtime it links, taken from this image so they match it; musl is the runtime
# stage's own, from the same Alpine release.
RUN set -eu; \
    mkdir -p /node/usr/local/bin /node/usr/lib; \
    cp /usr/local/bin/node /node/usr/local/bin/node; \
    for lib in $(ldd /usr/local/bin/node | awk '$3 ~ /^\// && $3 !~ /ld-musl/ {print $3}'); do cp -L "$lib" /node/usr/lib/; done

# The runtime stage: plain Alpine (busybox sh and wget for run-fixtures.sh and its health check), the node binary
# and the built plugins. No npm, yarn, corepack, compiler or package cache.
FROM public.ecr.aws/docker/library/alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
COPY --from=build /node/ /
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=root:root /out/ ./
# Files are owned by root and not writable by the user the plugins run as.
USER 1000:1000
EXPOSE 8101-8112
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s CMD ["sh", "/app/examples/plugins/run-fixtures.sh", "health"]
ENTRYPOINT ["sh", "/app/examples/plugins/run-fixtures.sh"]
