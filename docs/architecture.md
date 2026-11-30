# Architecture

Personal agents are used in bursts: a few turns, then hours of silence.
Substrate gives suspendable actors but has no notion of a conversation, does
not detect idleness, and has no exec or attach. This project puts an
always-on gateway in front of one actor per conversation and lets the gateway
decide when each actor sleeps. The gateway is a plain Deployment, not an
actor, and keeps nothing on disk: if it dies mid-turn the request fails and
the caller retries, and the actor's session in `/workspace` carries the
conversation forward.

The traps found on a live cluster (egress rules, the trust bundle, the missing
wakeup probe, ate-api access) are in [AGENTS.md](../AGENTS.md) and are not
repeated here.

## Waking and suspending

Connecting through atenet-router is what resumes a suspended actor; resume is
never a call. So the WebSocket lives exactly one turn and nothing reconnects on
its own, or a reconnect after a suspend would wake the actor and loop.

Substrate's suspend cancels in-flight work instead of draining it. The idle
timer therefore starts only when the last in-flight turn settles, every turn
settles exactly once even when it fails, and a prompt cancels the timer. A
prompt that arrives during a suspend is left to the router's resume, and the
late suspend result must not mark the conversation `SUSPENDED`.

`SUSPENDED` in `/metrics` means the gateway asked for a suspend. ate-api's
`RESUMING` and `CRASHED` are not tracked; a crashed actor surfaces as the
router's 503 and is left to the operator.

## Retries

Only a router 404 during `connect` is retried. It means the actor was deleted
after the conversation opened, and the prompt has not left the gateway, so
recreating the actor and sending again cannot run the turn twice. The
recreated actor has no history. A failure after the prompt was sent is never
retried, because the actor may already be running it.

## Snapshots

The template uses MEMORY fidelity so a resume restores a warm process. DATA
fidelity is smaller and survives runtime changes but restores cold; the
Harness reopens its JSONL log and adopts unfinished work either way, so the
gateway never depends on snapshot memory. The template sets no
`storageLocation`: v1.0.0 ignores it unless the PerTemplateSnapshotLocation
preview gate is on, and stores snapshots under ate-api-server's
`--snapshot-location`.

## Platform facts the code relies on

- An actor starts the container without the image's `WORKDIR`, so the image
  uses absolute paths. Configuration is env only because an ActorTemplate
  carries literal env values.
- Templates are immutable; a change to the image or env needs a new template
  name. In v1.0.0 the WorkerPool, not the template, selects the sandbox class,
  so the template's `workerSelector` matches the pool's `sandboxClass` label.
- An actor occupies its whole worker. The pool's two workers allow two active
  conversations, and the e2e runs its conversations in sequence for that
  reason. A worker's size caps the actor's.
- The podCertificate bundle puts the key before the chain, which Node rejects
  as `cert`, so the PEM blocks are split. The kubelet rotates the files, so
  they are reread per connection and the gRPC channel is rebuilt every 10
  minutes. `api.ate-system.svc` is headless, hence round-robin.
- protobufjs drops unknown fields silently, so the egress manifest is checked
  against the proto at startup instead of reaching ate-api as an empty value.
- The model key never enters the actor: the template holds a placeholder and
  the EgressPolicy's `replaceHeaders` swaps in the Secret's value.
