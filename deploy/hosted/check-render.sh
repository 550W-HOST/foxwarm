#!/bin/sh
# Render checks of the hosted deployment files: `docker compose config` of the stack (and of the
# drill overrides), `helm lint` and `helm template` of the chart for each ci/*-values.yaml with a
# Kubernetes schema check (kubeconform), and a parse of every rendered deployment configuration
# by Foxwarm itself. Needs docker (CLI with the compose plugin), helm and kubeconform on PATH;
# FOXWARM_SCHEMA_CACHE names a directory that keeps the downloaded Kubernetes schemas;
# FOXWARM_CHECK_BINARY (a Foxwarm build) or FOXWARM_HOSTED_IMAGE (the hosted image) enables the
# parse check.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
kubernetes="${KUBERNETES_VERSION:-1.31.0}"

sh "$here/generate-secrets.sh" "$work/secrets" >/dev/null
cp -R "$work/secrets" "$work/stack-secrets"
# compose.yaml names ./secrets; render it from a copy of this directory with generated ones.
mkdir "$work/stack"
cp -R "$here/compose.yaml" "$here/deployment.yaml" "$here/deployment.operator.yaml" "$here/haproxy.cfg" "$here/postgres-init" "$here/operator-login.sh" "$here/operator-s3.sh" "$here/operator-s3-policy.json" "$here/drills" "$work/stack/"
mv "$work/stack-secrets" "$work/stack/secrets"
# Fresh stacks include the required operator and its scoped credentials.
docker compose -f "$work/stack/compose.yaml" config --format json | node -e '
  const fs = require("node:fs"); const config = JSON.parse(fs.readFileSync(0, "utf8"));
  if (!config.services.operator) throw Error("Missing operator service");
  for (const service of Object.values(config.services)) for (const {source} of service.secrets || []) fs.accessSync(config.secrets[source].file);
'
docker compose -f "$work/stack/compose.yaml" --profile master config --format json | node -e '
  const config = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const master = config.services["foxwarm-master"];
  if (master.environment.FOXWARM_ROLE !== "master-host" || master.deploy.replicas !== 1 ||
      master.deploy.update_config.order !== "stop-first" || !master.volumes.some(v => v.source === "master" && v.target === "/master"))
    throw new Error("The master host must have one stop-first replica and a persistent master volume");
  for (const name of ["foxwarm-1", "foxwarm-2"]) if (config.services[name].volumes.some(v => v.source === "master"))
    throw new Error(`${name} mounts the operator volume`);
'
echo "compose: compose.yaml renders"
FOXWARM_DRILL_SECRETS="$work/secrets" docker compose -f "$work/stack/compose.yaml" -f "$work/stack/drills/compose.drill.yaml" --profile drill config --quiet
echo "compose: compose.yaml with drills/compose.drill.yaml renders"
FOXWARM_DRILL_SECRETS="$work/secrets" FOXWARM_DRILL_TLS_DIR="$work/tls" docker compose \
  -f "$work/stack/compose.yaml" -f "$work/stack/drills/compose.drill.yaml" -f "$work/stack/drills/compose.tls.yaml" \
  --profile drill config --quiet
echo "compose: private issuer drill overlay renders"

parse() { # $1: a deployment configuration file
  if [ -n "${FOXWARM_CHECK_BINARY:-}" ]; then
    output="$(FOXWARM_DEPLOYMENT_CONFIG="$1" "$FOXWARM_CHECK_BINARY" hosted health 2>&1 || true)"
  elif [ -n "${FOXWARM_HOSTED_IMAGE:-}" ]; then
    output="$(docker run --rm --read-only -v "$1:/etc/foxwarm/deployment.yaml:ro" "$FOXWARM_HOSTED_IMAGE" hosted health 2>&1 || true)"
  else
    echo "parse: skipped (no FOXWARM_CHECK_BINARY or FOXWARM_HOSTED_IMAGE)"
    return 0
  fi
  # `hosted health` parses the file before probing; with no replica running, the probe is
  # refused, while a configuration error names the deployment configuration instead.
  case "$output" in
    *"Deployment configuration"*|*"FOXWARM_DEPLOYMENT_CONFIG"*) echo "parse: $1 refused: $output" >&2; exit 1 ;;
    *"Connection refused"*) echo "parse: $(basename "$1") is a valid deployment configuration" ;;
    *) echo "parse: unexpected output for $1: $output" >&2; exit 1 ;;
  esac
}
parse "$here/deployment.yaml"
parse "$here/deployment.operator.yaml"
parse "$here/drills/deployment.drill.yaml"

# kubeconform downloads the Kubernetes schemas it needs. Keep what arrived and retry the rest; a
# schema that stays unavailable still fails the check.
schemas="${FOXWARM_SCHEMA_CACHE:-$work/schemas}"
mkdir -p "$schemas"
validate() { # $1: rendered manifests
  attempt=1
  until kubeconform -strict -summary -cache "$schemas" -kubernetes-version "$kubernetes" "$1"; do
    [ "$attempt" -lt 4 ] || return 1
    sleep $((attempt * 10))
    attempt=$((attempt + 1))
  done
}

chart="$here/helm/foxwarm"
for values in "$chart"/ci/*-values.yaml; do
  name="$(basename "$values" .yaml)"
  helm lint "$chart" --strict -f "$values" >/dev/null
  helm template foxwarm "$chart" -f "$values" > "$work/$name.yaml"
  helm template foxwarm "$chart" -f "$values" --show-only templates/replicas.yaml > "$work/replicas.yaml"
  grep -qx 'kind: StatefulSet' "$work/replicas.yaml"
  grep -qx '  serviceName: foxwarm-peers' "$work/replicas.yaml"
  validate "$work/$name.yaml"
  # The ConfigMap's deployment.yaml, as a replica reads it.
  awk '/^  deployment.yaml: \|/{grab=1; next} grab && /^    /{sub(/^    /, ""); print; next} grab{grab=0}' "$work/$name.yaml" > "$work/$name.deployment.yaml"
  test -s "$work/$name.deployment.yaml"
  parse "$work/$name.deployment.yaml"
  grep -q '  operator.yaml: |' "$work/$name.yaml"
  {
    grep -Fq '{slug}' "$work/$name.deployment.yaml"
    awk '/^  operator.yaml: \|/{grab=1; next} grab && /^    /{sub(/^    /, ""); print; next} grab{grab=0}' "$work/$name.yaml" > "$work/operator-config.yaml"
    grep -Fq '{slug}' "$work/operator-config.yaml"
    parse "$work/operator-config.yaml"
  }
  if grep -q '^  name: foxwarm-master$' "$work/$name.yaml"; then
    helm template foxwarm "$chart" -f "$values" --show-only templates/master.yaml > "$work/master.yaml"
    grep -qx 'kind: StatefulSet' "$work/master.yaml"
    grep -qx '  replicas: 1' "$work/master.yaml"
    grep -Fq 'accessModes: [ReadWriteOnce]' "$work/master.yaml"
  else
    ! grep -q '^  name: foxwarm-master$' "$work/$name.yaml" || exit 1
  fi
  echo "helm: $name renders and validates"
done
# Required values are enforced.
if helm template foxwarm "$chart" --set image.repository=x >/dev/null 2>&1; then
  echo "helm: rendering without secrets should fail" >&2
  exit 1
fi
echo "helm: missing secrets are refused"
