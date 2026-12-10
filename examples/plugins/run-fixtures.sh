#!/bin/sh
# Runs the twelve example plugins (use cases 8.1 to 8.12) in fixture mode in one container, each on its
# own port, and stops the container when any of them exits. Fixture mode is the SDK's standard switch,
# ALEX_PLUGIN_FIXTURES=1, for every plugin.
#
#   run-fixtures.sh          start every plugin and supervise them
#   run-fixtures.sh names    print the plugin names (the image build installs these)
#   run-fixtures.sh health   exit 0 only when every plugin answers GET /healthz
#
# Every plugin verifies a caller token on tools/call, so each needs ALEX_ISSUER (the install's base URL)
# and its own audience, plugin:<connection id>. The connection id exists only after the plugin is
# registered, so CONNECTION_ID_<NAME> (CONNECTION_ID_CERT_EXPIRY_GUARD, ...) is optional: unset, the
# plugin starts with the audience plugin:unregistered, which serves tools/list and the manifest and
# refuses every tools/call. ALEX_JWKS_URL, when set, is where the plugins read the install's keys.
#
# The ports are deploy/terraform/agent-alex/example_plugins.tf's local.example_plugin_ports; change both.
set -eu

ROOT="${EXAMPLE_PLUGINS_ROOT:-$(cd "$(dirname "$0")" && pwd)}"

PLUGINS="
cert-expiry-guard:8101
change-tickets:8102
service-catalog:8103
pr-cost-check:8104
oncall-handoff:8105
status-page:8106
feature-flags:8107
upgrade-rules:8108
runbook-jobs:8109
postmortem-wiki:8110
drift-exceptions:8111
team-pager:8112
"

field() {
  echo "$1" | cut -d: -f"$2"
}

case "${1:-run}" in
names)
  for entry in $PLUGINS; do field "$entry" 1; done
  exit 0
  ;;
health)
  for entry in $PLUGINS; do
    wget -q -T 2 -O /dev/null "http://127.0.0.1:$(field "$entry" 2)/healthz" || {
      echo "$(field "$entry" 1) does not answer /healthz" >&2
      exit 1
    }
  done
  exit 0
  ;;
run) ;;
*)
  echo "usage: run-fixtures.sh [run|names|health]" >&2
  exit 2
  ;;
esac

: "${ALEX_ISSUER:?set ALEX_ISSUER to the install base URL, e.g. https://alex.example.com}"

children=""

stop() {
  for child in $children; do kill "${child%%=*}" 2>/dev/null || true; done
  wait || true
  exit "$1"
}
trap 'stop 143' TERM
trap 'stop 130' INT

for entry in $PLUGINS; do
  name=$(field "$entry" 1)
  port=$(field "$entry" 2)
  id_var="CONNECTION_ID_$(echo "$name" | tr 'a-z-' 'A-Z_')"
  eval "id=\${$id_var:-}"
  audience="plugin:${id:-unregistered}"
  (cd "$ROOT/$name" && exec env PORT="$port" ALEX_PLUGIN_AUDIENCE="$audience" ALEX_PLUGIN_FIXTURES=1 node src/main.ts) &
  children="$children $!=$name"
  echo "started $name on :$port (audience $audience)"
done

# busybox sh has no `wait -n`: poll. The shell reaps a child that exits while it waits for sleep, after
# which kill -0 fails for it.
while :; do
  for child in $children; do
    if ! kill -0 "${child%%=*}" 2>/dev/null; then
      code=0
      wait "${child%%=*}" || code=$?
      echo "${child#*=} exited with status $code; stopping every plugin" >&2
      stop 1
    fi
  done
  sleep 2
done
