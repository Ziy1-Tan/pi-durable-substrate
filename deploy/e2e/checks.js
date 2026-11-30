#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { actorNameFor } from "../../dist/src/gateway/gateway.js";

const env = process.env;
const atespace = env.E2E_ATESPACE ?? "pi-agents";
const idleSeconds = Number(env.E2E_IDLE_SECONDS ?? 12);
const base = `http://127.0.0.1:${env.E2E_HTTP_PORT ?? 8899}`;
const [alpha, beta] = (env.E2E_CONVERSATIONS ?? "web/alpha,web/beta").split(",");
const log = (message) => console.log(`[gateway-e2e] ${message}`);
const run = promisify(execFile);

const ate = async (...args) => {
  const context = env.KUBE_CONTEXT ? ["--context", env.KUBE_CONTEXT] : [];
  return (
    await run(env.KUBECTL_ATE ?? "kubectl-ate", [...context, ...args], { maxBuffer: 1 << 24 })
  ).stdout;
};

async function state(name) {
  try {
    const parsed = JSON.parse(await ate("get", "actors", name, "-a", atespace, "-o", "json"));
    return (parsed.actors?.[0] ?? parsed)?.status?.state ?? "UNKNOWN";
  } catch {
    return undefined;
  }
}

async function drop(conversation) {
  const name = actorNameFor(conversation);
  if ((await state(name)) === undefined) return;
  await ate("delete", "actor", name, "-a", atespace).catch((error) =>
    log(`could not remove ${name}: ${error.message}`),
  );
}

async function waitFor(get, done, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    if (done((last = await get().catch(() => undefined)))) return last;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

const metrics = async () => (await fetch(`${base}/metrics`)).json();
async function post(conversation, text) {
  const response = await fetch(`${base}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversation, text }),
  });
  return { status: response.status, body: await response.json() };
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push(Boolean(ok));
  log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !detail ? "" : `: ${detail}`}`);
};
const replied = (reply) =>
  reply.status === 200 && /Hello from the mock model/.test(reply.body.text ?? "");

try {
  for (const conversation of [alpha, beta]) await drop(conversation);
  await waitFor(
    async () => (await fetch(`${base}/metrics`)).status,
    (status) => status === 200,
    60_000,
    "the gateway",
  );
  check("unknown paths answer 404", (await fetch(`${base}/`)).status === 404);

  const first = await post(alpha, "hello from curl");
  check(
    "POST /messages answers with the settled reply",
    replied(first),
    JSON.stringify(first.body),
  );
  check(
    "the conversation is bound to a deterministic actor",
    (await state(actorNameFor(alpha))) !== undefined,
  );

  log(`waiting ${idleSeconds}s for the idle window to suspend ${alpha}`);
  await waitFor(
    metrics,
    (m) => m?.counters?.suspends >= 1,
    (idleSeconds + 40) * 1000,
    "an automatic suspend",
  );
  await waitFor(
    () => state(actorNameFor(alpha)),
    (s) => s === "ACTOR_STATE_SUSPENDED",
    (idleSeconds + 40) * 1000,
    "a suspended actor",
  );
  check("an idle conversation suspends on its own", true);

  const resumed = await post(alpha, "are you awake");
  check(
    "the suspended conversation resumes on the next message",
    replied(resumed),
    JSON.stringify(resumed.body),
  );

  const marker = `marker-${Date.now()}`;
  await post(alpha, `run printf '${marker}' > /workspace/e2e-marker.txt`);
  const readBack = await post(alpha, "run cat /workspace/e2e-marker.txt");
  check(
    "the bash tool runs in the actor and its output survives a turn",
    readBack.body.text?.includes(marker),
    JSON.stringify(readBack.body),
  );

  const lifecycle = (await metrics()).conversations?.[alpha];
  check(
    "metrics report the conversation's lifecycle state",
    lifecycle?.state === "GRACE" && lifecycle.actor === actorNameFor(alpha),
    JSON.stringify(lifecycle),
  );

  await drop(alpha);
  await waitFor(
    () => state(actorNameFor(alpha)),
    (s) => s === undefined,
    60_000,
    "alpha to be deleted",
  );
  const recreated = await post(alpha, "are you back");
  check(
    "a deleted actor is recreated on the next message",
    replied(recreated),
    JSON.stringify(recreated.body),
  );

  await drop(alpha);
  const second = await post(beta, "say hello to beta");
  check(
    "the second conversation gets its own reply",
    replied(second) && second.body.conversation === beta,
    JSON.stringify(second.body),
  );
  check(
    "the second conversation has its own actor",
    actorNameFor(alpha) !== actorNameFor(beta) && (await state(actorNameFor(beta))) !== undefined,
  );

  const { counters } = await metrics();
  check(
    "turns, resumed turns, and the recreated actor are counted",
    counters.turns >= 3 && counters.resumed_turns >= 1 && counters.actors_recreated === 1,
    JSON.stringify(counters),
  );
} catch (error) {
  check("the run completes", false, error.stack ?? String(error));
} finally {
  for (const conversation of [alpha, beta]) await drop(conversation);
}

const passed = results.filter(Boolean).length;
log(`${passed}/${results.length} checks passed`);
process.exit(passed === results.length ? 0 : 1);
