#!/usr/bin/env bash
set -o errexit -o nounset -o pipefail

MODE="${1:-local}"
cd "$(dirname "$0")/.."

KUBE_CONTEXT="${KUBE_CONTEXT:-kind-kind}"
KUBECTL_ATE="${KUBECTL_ATE:-kubectl-ate}"
REGISTRY="${REGISTRY:-localhost:5001}"
ATESPACE="${ATESPACE:-pi-agents}"
ONLY="${ONLY:-}"
SUBSTRATE_VERSION="$(node -p "require('./package.json').substrateVersion")"
GATEWAY_IMAGE="${REGISTRY}/pi-gateway:local"
GATEWAY_SPIFFE_ID="spiffe://cluster.local/ns/pi-gateway/sa/pi-gateway"
kube=(kubectl --context "${KUBE_CONTEXT}")
ate=("${KUBECTL_ATE}" --context "${KUBE_CONTEXT}")

if [[ "${MODE}" == e2e ]]; then
  : "${ACTOR_TEMPLATE:=pi-e2e}" "${SANDBOX_CLASS_NAME:=gvisor}" "${IDLE_SECONDS:=15}" "${GATEWAY_NAME:=pi-gateway-e2e}"
  PI_PROVIDER=mock PI_MODEL=mock-model PI_TOOLS=bash
  PI_PROVIDER_BASE_URL="http://mock-llm.${ATESPACE}.svc.cluster.local:8080/v1"
else
  : "${ACTOR_TEMPLATE:=pi-local-v1-0-0}" "${SANDBOX_CLASS_NAME:=microvm}" "${IDLE_SECONDS:=60}" "${GATEWAY_NAME:=pi-gateway}"
  PROVIDER_ENV="${PROVIDER_ENV:-deploy/provider.env}"
  if [[ -f "${PROVIDER_ENV}" ]]; then set -a; . "${PROVIDER_ENV}"; set +a; fi
  for name in PI_PROVIDER PI_MODEL PI_PROVIDER_BASE_URL PI_PROVIDER_API_KEY; do
    [[ -n "${!name:-}" ]] || { echo "${name} is not set; copy deploy/provider.env.example to ${PROVIDER_ENV}" >&2; exit 1; }
  done
fi
WORKERPOOL_NAME="pi-workerpool-${SANDBOX_CLASS_NAME}"
SANDBOX_CONFIG_NAME="${SANDBOX_CLASS_NAME/#gvisor/gvisor-default}"
GATEWAY_EGRESS_CONFIGMAP="${GATEWAY_NAME}-egress"

for tool in docker node envsubst "${KUBECTL_ATE}"; do
  command -v "${tool}" >/dev/null || { echo "missing ${tool}" >&2; exit 1; }
done
version="$("${KUBECTL_ATE}" --version 2>&1 || true)"
if [[ "${version}" != *"v${SUBSTRATE_VERSION}"* && "${version}" != *"(devel)"* ]]; then
  echo "kubectl-ate is not v${SUBSTRATE_VERSION}: ${version}; install the release binary or set KUBECTL_ATE" >&2
  exit 1
fi

json() { node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const it=JSON.parse(s),a=process.argv.slice(2);const r=eval(process.argv[1]);if(r!==undefined)console.log(r)}catch{}})' "$@"; }

deploy_cluster_side() {
  if [[ "${SANDBOX_CLASS_NAME}" == microvm ]] &&
    [[ "$("${kube[@]}" get nodes -o jsonpath='{.items[*].status.allocatable.ate\.dev/kvm}')" =~ ^[0\ ]*$ ]]; then
    echo "no node advertises ate.dev/kvm; microvm needs nested virtualization (or SANDBOX_CLASS_NAME=gvisor)" >&2
    exit 1
  fi
  if [[ "${MODE}" == local ]] &&
    ! "${kube[@]}" -n ate-system get deploy atenet-router -o yaml | grep -q "${GATEWAY_SPIFFE_ID}"; then
    echo "atenet-router does not allow ${GATEWAY_SPIFFE_ID}; reinstall substrate with --ingress-allowed-spiffe-ids=${GATEWAY_SPIFFE_ID}" >&2
    exit 1
  fi

  echo "==> building and pushing images"
  npm run build
  docker build -t "${REGISTRY}/pi-actor:local" -f deploy/actor.Dockerfile .
  docker build -t "${GATEWAY_IMAGE}" -f deploy/gateway.Dockerfile .
  docker push "${REGISTRY}/pi-actor:local"
  docker push "${GATEWAY_IMAGE}"
  local arch digest
  arch="$(uname -m)"; arch="${arch/x86_64/amd64}"; arch="${arch/aarch64/arm64}"
  digest="$(curl -sf -H 'Accept: application/vnd.oci.image.index.v1+json' \
    "http://${REGISTRY}/v2/pi-actor/manifests/local" |
    json '(it.manifests ?? []).find(m => m.platform?.architecture === a[0] && m.platform?.os === "linux")?.digest' "${arch}")"
  [[ -n "${digest}" ]] || { echo "no linux/${arch} manifest in ${REGISTRY}/pi-actor:local" >&2; exit 1; }
  ACTOR_IMAGE="${REGISTRY}/pi-actor@${digest}"

  echo "==> ensuring atespace ${ATESPACE} and the gateway's access to it"
  "${ate[@]}" get atespace "${ATESPACE}" >/dev/null 2>&1 || "${ate[@]}" create atespace "${ATESPACE}"
  local access
  access="$("${ate[@]}" get access-policy -a "${ATESPACE}" -o yaml 2>/dev/null)" || access=""
  if [[ -z "${access}" ]]; then
    printf '%s\n' "bindings:" "- role: editor" "  members:" "  - user:${GATEWAY_SPIFFE_ID}" |
      "${ate[@]}" create access-policy -a "${ATESPACE}" -f -
  elif [[ "${access}" != *"user:${GATEWAY_SPIFFE_ID}"* ]]; then
    echo "atespace ${ATESPACE} has an access policy without user:${GATEWAY_SPIFFE_ID}; add it as an editor" >&2
    exit 1
  fi

  echo "==> applying worker pool ${WORKERPOOL_NAME}"
  : "${WORKER_IMAGE:=$("${kube[@]}" get workerpools -A -o json |
    json 'it.items.find(p => (p.spec?.sandboxClasses ?? []).some(c => c.name === a[0]))?.spec?.workerImage' "${SANDBOX_CLASS_NAME}")}"
  : "${WORKER_IMAGE:=ghcr.io/agent-substrate/substrate/ateworker-${SANDBOX_CLASS_NAME}:v${SUBSTRATE_VERSION}}"
  export ATESPACE WORKERPOOL_NAME SANDBOX_CLASS_NAME SANDBOX_CONFIG_NAME WORKER_IMAGE
  envsubst '${ATESPACE} ${WORKERPOOL_NAME} ${SANDBOX_CLASS_NAME} ${SANDBOX_CONFIG_NAME} ${WORKER_IMAGE}' \
    < deploy/workerpool.yaml | "${kube[@]}" apply -f -
  "${kube[@]}" -n "${ATESPACE}" rollout status "deploy/${WORKERPOOL_NAME}" --timeout=300s

  if [[ "${MODE}" == e2e ]]; then
    echo "==> applying the mock model"
    MOCK_IMAGE="${GATEWAY_IMAGE}" envsubst '${ATESPACE} ${MOCK_IMAGE}' < deploy/e2e/mock-llm.yaml | "${kube[@]}" apply -f -
    "${kube[@]}" -n "${ATESPACE}" rollout restart deploy/mock-llm
    "${kube[@]}" -n "${ATESPACE}" rollout status deploy/mock-llm --timeout=180s
    for name in $("${ate[@]}" get actor -a "${ATESPACE}" -o json 2>/dev/null |
      json 'it.actors.filter(x => x.actorTemplate?.name === a[0]).map(x => x.metadata.name).join("\n")' "${ACTOR_TEMPLATE}"); do
      "${ate[@]}" delete actor "${name}" -a "${ATESPACE}" >/dev/null && echo "    removed actor ${name}"
    done
    if "${ate[@]}" get actor-template -a "${ATESPACE}" "${ACTOR_TEMPLATE}" >/dev/null 2>&1; then
      "${ate[@]}" delete actor-template "${ACTOR_TEMPLATE}" -a "${ATESPACE}"
    fi
  else
    echo "==> creating the provider secret and the credential provider's grant"
    "${kube[@]}" -n "${ATESPACE}" create secret generic pi-provider \
      --from-literal=api-key="${PI_PROVIDER_API_KEY}" --dry-run=client -o yaml | "${kube[@]}" apply -f -
    local grants
    grants="$("${kube[@]}" -n ate-system get configmap k8s-credential-provider-namespace-policy -o jsonpath='{.data.namespace-policy\.yaml}')"
    if ! grep -q "atespace: ${ATESPACE}\$" <<< "${grants}"; then
      {
        echo "policies:"
        sed -n '/^policies:/,$p' <<< "${grants}" | tail -n +2 | sed -e '/^\[\]$/d' -e '/^[[:space:]]*$/d'
        printf '%s\n' "- atespace: ${ATESPACE}" "  allowedNamespaces:" "  - ${ATESPACE}"
      } > /tmp/pi-namespace-policy.yaml
      "${kube[@]}" -n ate-system create configmap k8s-credential-provider-namespace-policy \
        --from-file=namespace-policy.yaml=/tmp/pi-namespace-policy.yaml --dry-run=client -o yaml | "${kube[@]}" apply -f -
      "${kube[@]}" -n ate-system rollout restart deployment/k8s-credential-provider
      "${kube[@]}" -n ate-system rollout status deployment/k8s-credential-provider --timeout=120s
    fi
  fi

  echo "==> creating actor template ${ACTOR_TEMPLATE} (${PI_PROVIDER}/${PI_MODEL})"
  mkdir -p bin
  ACTOR_IMAGE="${ACTOR_IMAGE}" PROVIDER="${PI_PROVIDER}" MODEL_ID="${PI_MODEL}" BASE_URL="${PI_PROVIDER_BASE_URL}" \
  CONTEXT_WINDOW="${PI_MODEL_CONTEXT_WINDOW:-}" MAX_TOKENS="${PI_MODEL_MAX_TOKENS:-}" TOOLS="${PI_TOOLS:-none}" \
  ACTOR_TEMPLATE="${ACTOR_TEMPLATE}" \
    envsubst '${ACTOR_IMAGE} ${ACTOR_TEMPLATE} ${ATESPACE} ${PROVIDER} ${MODEL_ID} ${BASE_URL} ${CONTEXT_WINDOW} ${MAX_TOKENS} ${TOOLS} ${SANDBOX_CLASS_NAME}' \
    < deploy/actor-template.yaml > bin/actor-template.yaml
  local error
  if ! error="$("${ate[@]}" create actor-template -f bin/actor-template.yaml 2>&1)"; then
    [[ "${error}" == *AlreadyExists* ]] || { echo "${error}" >&2; exit 1; }
    echo "    ${ACTOR_TEMPLATE} already exists; reusing it (set a new ACTOR_TEMPLATE after changing the image or env)" >&2
  fi

  echo "==> waiting for the golden snapshot"
  local state
  for _ in $(seq 1 120); do
    state="$("${ate[@]}" get actor-template -a "${ATESPACE}" "${ACTOR_TEMPLATE}" -o json 2>/dev/null |
      json '((t) => t?.errorMessage ? `failed ${t.errorMessage}` : t?.goldenTag?.name ? "ready" : "pending")((it.actorTemplates?.[0] ?? it).status?.goldenSnapshotStatus)')"
    case "${state}" in
      ready) return 0 ;;
      failed*) echo "template ${ACTOR_TEMPLATE} failed its golden snapshot: ${state#failed }" >&2; exit 1 ;;
    esac
    sleep 5
  done
  echo "template ${ACTOR_TEMPLATE} has no golden snapshot after 10 minutes" >&2
  exit 1
}

deploy_gateway() { # <egress policy file>
  echo "==> applying the gateway ${GATEWAY_NAME}"
  "${kube[@]}" apply -f - <<'YAML'
apiVersion: v1
kind: Namespace
metadata:
  name: pi-gateway
  labels:
    ate.dev/api-access: "true"
YAML
  "${kube[@]}" -n pi-gateway create configmap "${GATEWAY_EGRESS_CONFIGMAP}" \
    --from-file=egress-policy.yaml="$1" --dry-run=client -o yaml | "${kube[@]}" apply -f -
  [[ "${MODE}" == e2e ]] && "${kube[@]}" -n pi-gateway delete deploy/"${GATEWAY_NAME}" svc/"${GATEWAY_NAME}" --ignore-not-found >/dev/null
  GATEWAY_NAME="${GATEWAY_NAME}" GATEWAY_EGRESS_CONFIGMAP="${GATEWAY_EGRESS_CONFIGMAP}" GATEWAY_IMAGE="${GATEWAY_IMAGE}" \
  ATESPACE="${ATESPACE}" ACTOR_TEMPLATE="${ACTOR_TEMPLATE}" IDLE_SECONDS="${IDLE_SECONDS}" \
    envsubst '${GATEWAY_NAME} ${GATEWAY_EGRESS_CONFIGMAP} ${GATEWAY_IMAGE} ${ATESPACE} ${ACTOR_TEMPLATE} ${IDLE_SECONDS}' \
    < deploy/gateway.yaml | "${kube[@]}" apply -f -
  "${kube[@]}" -n pi-gateway rollout status "deploy/${GATEWAY_NAME}" --timeout=180s
}

[[ "${ONLY}" == e2e ]] || deploy_cluster_side

if [[ "${MODE}" == local ]]; then
  read -r host port < <(node -p 'const u = new URL(process.argv[1]); `${u.hostname} ${u.port || (u.protocol === "https:" ? 443 : 80)}`' "${PI_PROVIDER_BASE_URL}")
  PROVIDER_HOST="${host}" PROVIDER_PORT="${port}" AUTH_HEADER=Authorization AUTH_PREFIX="Bearer " \
  CREDENTIAL_URI="ate-secret://k8s.io/default/${ATESPACE}/pi-provider/api-key" \
    envsubst '${PROVIDER_HOST} ${PROVIDER_PORT} ${AUTH_HEADER} ${AUTH_PREFIX} ${CREDENTIAL_URI}' \
    < deploy/egress-policy.yaml > bin/egress-policy.yaml
  deploy_gateway bin/egress-policy.yaml
  cat <<EOF

==> ready

  kubectl --context ${KUBE_CONTEXT} -n pi-gateway port-forward svc/${GATEWAY_NAME} 8788:8788 &
  curl -s localhost:8788/messages -H 'content-type: application/json' \\
    -d '{"conversation":"local/chat","text":"hello"}'

The gateway creates a conversation's actor on its first message and suspends it
${IDLE_SECONDS}s after the last turn.
EOF
elif [[ "${ONLY}" != deploy ]]; then
  deploy_gateway deploy/e2e/egress-policy.yaml
  HTTP_PORT="${HTTP_PORT:-8899}"
  "${kube[@]}" -n pi-gateway port-forward "svc/${GATEWAY_NAME}" "${HTTP_PORT}:8788" >/tmp/pi-e2e-gateway.log 2>&1 &
  trap "kill $! 2>/dev/null || true" EXIT
  echo "==> running the gateway e2e"
  E2E_ATESPACE="${ATESPACE}" KUBECTL_ATE="${KUBECTL_ATE}" KUBE_CONTEXT="${KUBE_CONTEXT}" \
  E2E_IDLE_SECONDS="${IDLE_SECONDS}" E2E_HTTP_PORT="${HTTP_PORT}" \
  E2E_CONVERSATIONS="${CONVERSATIONS:-web/alpha,web/beta}" node deploy/e2e/checks.js
  "${kube[@]}" -n pi-gateway delete deploy/"${GATEWAY_NAME}" svc/"${GATEWAY_NAME}" \
    configmap/"${GATEWAY_EGRESS_CONFIGMAP}" --ignore-not-found >/dev/null
fi
