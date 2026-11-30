# pi-durable-substrate

**Always-on Pi agents on [Agent Substrate](https://github.com/agent-substrate/substrate).**

Each conversation gets its own suspendable actor running a pi-durable Harness.
An always-on gateway answers HTTP, wakes the actor for a turn, and suspends it
again after an idle window, so the actor keeps its files and session but holds
no worker between turns. The design is in
[docs/architecture.md](docs/architecture.md).

```text
curl POST /messages
        │
        ▼
   gateway (always on)          ← HTTP entry, idle policy
        │
        ▼
   Substrate actor (sleeps)     ← pi-durable Harness, /workspace, JSONL log
        │
        ▼
   model provider
```

## Quickstart

You need Node.js 22.19 or newer, a kind cluster with Agent Substrate v1.0.0, a
local registry on `localhost:5001`, and `kubectl-ate` v1.0.0 on `PATH`.
Install Substrate from its v1.0.0 checkout:

```sh
kind create cluster --name pi-v1
cd <substrate v1.0.0 checkout>
export ATE_INSTALL_KIND=true
go run ./cmd/ate-setup deploy ate-system \
  --kind --context kind-pi-v1 \
  --credential-provider='{"name":"k8s.io"}' \
  --ingress-allowed-spiffe-ids=spiffe://cluster.local/ns/pi-gateway/sa/pi-gateway
```

The SPIFFE ID lets the in-cluster gateway reach actors through atenet-router.
`microvm` needs a node that advertises `ate.dev/kvm`; on a host without nested
virtualization, add `--sandbox-classes=gvisor` and deploy with
`SANDBOX_CLASS_NAME=gvisor`.

Then deploy:

```sh
cp deploy/provider.env.example deploy/provider.env
$EDITOR deploy/provider.env                       # provider, model, endpoint, key
KUBE_CONTEXT=kind-pi-v1 ./deploy/deploy.sh local  # real model
KUBE_CONTEXT=kind-pi-v1 ./deploy/deploy.sh e2e    # mock model and the cluster checks
```

`local` builds both images and creates the atespace, WorkerPool, actor
template, provider Secret, egress policy, the gateway's ate-api access policy,
and the gateway. `e2e` needs no key or network. A microVM pool needs a worker
image that matches the installed Substrate; if the local registry's `latest`
is older, set `WORKER_IMAGE=localhost:5001/ateworker-microvm:v1.0.0`.

### Provider settings

`deploy/provider.env` is gitignored and holds four values:

| Variable               | Meaning                                                       |
| ---------------------- | ------------------------------------------------------------- |
| `PI_PROVIDER`          | Provider id the Harness registers                             |
| `PI_MODEL`             | Model id the Harness calls                                    |
| `PI_PROVIDER_BASE_URL` | OpenAI-compatible endpoint, e.g. `https://api.example.com/v1` |
| `PI_PROVIDER_API_KEY`  | Key, written to a Kubernetes Secret and injected on egress    |

`PI_MODEL_CONTEXT_WINDOW` (default 128000) and `PI_MODEL_MAX_TOKENS` (default 16384) are optional. `PI_TOOLS=bash` gives the agent a shell in `/workspace`;
the default is no tools. The key never enters the actor: it sends a
placeholder `Authorization: Bearer` header, which the EgressPolicy replaces
with the Secret's value.

## Talk to it

```sh
kubectl -n pi-gateway port-forward svc/pi-gateway 8788:8788 &
curl -s localhost:8788/messages \
  -H 'content-type: application/json' \
  -d '{"conversation":"local/chat","text":"say hello"}'
# {"conversation":"local/chat","text":"..."}
```

A failed turn answers 502 with the reason. `GET /metrics` returns counters for
turns, resumed turns, suspends, suspend failures, and recreated actors, plus
each conversation's lifecycle state.

The gateway reads its configuration from the environment its Deployment sets:

| Variable         | Default                      | Meaning                                     |
| ---------------- | ---------------------------- | ------------------------------------------- |
| `ATESPACE`       | `pi-agents`                  | Atespace that holds the actors              |
| `ACTOR_TEMPLATE` | `pi-actor`                   | Template used to create a missing actor     |
| `EGRESS_POLICY`  | `/etc/pi/egress-policy.yaml` | Applied to each new actor                   |
| `IDLE_SECONDS`   | `60`                         | Idle window before suspend; `0` disables it |

The router and ate-api addresses are fixed, and the gateway authenticates to
both with its projected pod certificate, so it only runs in the cluster.

## Development

```sh
npm install
npm test
```

The tests run the Harness in-process against a mock model, so they need no
`pi` binary or network.
