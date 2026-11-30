import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";

import * as grpc from "@grpc/grpc-js";
import { parse } from "yaml";

import { AteApi, checkEgressPolicy, controlService, type ActorRef } from "../src/gateway/ateapi.js";
import { actorNameFor, Gateway, type GatewayOptions } from "../src/gateway/gateway.js";
import { startHttpServer } from "../src/gateway/http.js";
import { IdleLifecycle } from "../src/gateway/idle.js";
import { TurnError, type Reply } from "../src/gateway/turn.js";

const chat = actorNameFor("local/chat");
const echo = async (_actor: ActorRef, prompt: string): Promise<Reply> => ({
  text: `Reply: ${prompt}`,
});

function control() {
  return {
    calls: [] as string[],
    failSuspend: undefined as Error | undefined,
    held: undefined as Promise<void> | undefined,
    async ensure(actor: ActorRef) {
      this.calls.push(`ensure ${actor.name}`);
    },
    async applyEgress(actor: ActorRef) {
      this.calls.push(`egress ${actor.name}`);
    },
    async suspend(actor: ActorRef) {
      this.calls.push(`suspend ${actor.name}`);
      if (this.failSuspend) throw this.failSuspend;
      await this.held;
    },
    get suspends() {
      return this.calls.filter((call) => call.startsWith("suspend")).length;
    },
  };
}

function fakeTimers(t: test.TestContext) {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  return async (ms: number) => {
    mock.timers.tick(ms);
    for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
}

function setup(t: test.TestContext, options: Partial<GatewayOptions> = {}) {
  const tick = fakeTimers(t);
  const fake = control();
  const gateway = new Gateway({
    control: fake,
    atespace: "pi-agents",
    idleMs: 1_000,
    runTurn: echo,
    ...options,
  });
  t.after(() => gateway.close());
  return { fake, gateway, tick };
}

function lifecycle(t: test.TestContext, idleMs = 1_000) {
  const tick = fakeTimers(t);
  const fake = control();
  const counted: string[] = [];
  const value = new IdleLifecycle({
    actor: { atespace: "pi-agents", name: "pi-conv" },
    suspend: (target) => fake.suspend(target),
    idleMs,
    count: (name) => counted.push(name),
  });
  return { fake, lifecycle: value, counted, tick };
}

test("actor names are deterministic, legal, and collision-free", () => {
  assert.match(chat, /^pi-local-chat-[0-9a-f]{8}$/);
  assert.equal(actorNameFor("local/chat"), chat);
  assert.match(actorNameFor("///"), /^pi-conversation-[0-9a-f]{8}$/);
  assert.ok(actorNameFor("x".repeat(100)).length <= 63);
  assert.notEqual(actorNameFor("web/alpha"), actorNameFor("web-alpha"));
  assert.notEqual(actorNameFor("x".repeat(100)), actorNameFor(`${"x".repeat(99)}y`));
});

test("each conversation's actor is created and given its egress policy once", async (t) => {
  const seen: string[] = [];
  const { fake, gateway } = setup(t, {
    egressPolicy: { rules: [] },
    runTurn: async (actor, prompt) => (seen.push(actor.name), echo(actor, prompt)),
  });
  await Promise.all([gateway.receive("local/chat", "a"), gateway.receive("local/chat", "b")]);
  await gateway.receive("local/chat", "c");
  await gateway.receive("local/b", "d");
  const other = actorNameFor("local/b");
  assert.deepEqual(fake.calls, [
    `ensure ${chat}`,
    `egress ${chat}`,
    `ensure ${other}`,
    `egress ${other}`,
  ]);
  assert.deepEqual(seen, [chat, chat, chat, other]);
});

test("turns in one conversation run one at a time", async (t) => {
  let running = 0;
  let overlapped = false;
  const { gateway } = setup(t, {
    runTurn: async (_actor, prompt) => {
      if (++running > 1) overlapped = true;
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      return { text: prompt };
    },
  });
  const replies = await Promise.all(
    ["one", "two", "three"].map((text) => gateway.receive("local/chat", text)),
  );
  assert.deepEqual(
    replies.map((reply) => reply.text),
    ["one", "two", "three"],
  );
  assert.equal(overlapped, false);
});

test("a failed open is retried by the next message, and metrics show OPENING until it succeeds", async (t) => {
  const { fake, gateway } = setup(t);
  let release = () => {};
  let failures = 1;
  fake.ensure = async (actor) => {
    fake.calls.push(`ensure ${actor.name}`);
    if (failures-- > 0) throw new Error("ate-api unavailable");
    await new Promise<void>((resolve) => (release = resolve));
  };
  await assert.rejects(gateway.receive("local/chat", "hi"), /ate-api unavailable/);
  assert.deepEqual(gateway.metrics().conversations, {});

  const reply = gateway.receive("local/chat", "hi");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(gateway.metrics().conversations, {
    "local/chat": { actor: chat, state: "OPENING" },
  });
  release();
  assert.equal((await reply).text, "Reply: hi");
  assert.deepEqual(gateway.metrics().conversations, {
    "local/chat": { actor: chat, state: "GRACE", inflight: 0 },
  });
});

test("a 404 before the prompt is sent recreates the actor once; a later failure is not retried", async (t) => {
  let present = true;
  const { fake, gateway } = setup(t, {
    egressPolicy: { rules: [] },
    runTurn: async (actor, prompt) => {
      if (!present) throw new TurnError("router answered 404", "connect", 404);
      return { text: `${actor.name}: ${prompt}` };
    },
  });
  const ensure = fake.ensure.bind(fake);
  fake.ensure = async (actor) => {
    await ensure(actor);
    present = true;
  };
  await gateway.receive("local/chat", "first");
  present = false;
  assert.equal((await gateway.receive("local/chat", "again")).text, `${chat}: again`);
  assert.deepEqual(fake.calls, [
    `ensure ${chat}`,
    `egress ${chat}`,
    `ensure ${chat}`,
    `egress ${chat}`,
  ]);
  assert.equal(gateway.metrics().counters.actors_recreated, 1);

  let attempts = 0;
  const failing = new Gateway({
    control: control(),
    atespace: "pi-agents",
    idleMs: 1_000,
    runTurn: async () => {
      attempts += 1;
      throw new TurnError("actor connection closed during the turn", "turn");
    },
  });
  t.after(() => failing.close());
  await assert.rejects(failing.receive("local/chat", "hi"), /closed during the turn/);
  assert.equal(attempts, 1, "the actor may already be running the turn");
});

test("a settle without a turn in flight is a protocol error", (t) => {
  assert.throws(() => lifecycle(t).lifecycle.turnSettled(), /no turn in flight/);
});

test("the idle window starts only after the last turn settles and suspends exactly once", async (t) => {
  const { fake, lifecycle: value, tick } = lifecycle(t);
  value.turnStarted();
  value.turnStarted();
  value.turnSettled();
  await tick(60_000);
  assert.equal(fake.suspends, 0, "no timer is armed while a turn is in flight");
  assert.equal(value.state, "ACTIVE");

  value.turnSettled();
  assert.equal(value.state, "GRACE");
  await tick(999);
  assert.equal(fake.suspends, 0);
  await tick(100_000);
  assert.equal(value.state, "SUSPENDED");
  assert.equal(fake.suspends, 1, "a suspended actor is not suspended again");
});

test("a prompt cancels the idle timer, and one during SUSPENDING never issues a second suspend", async (t) => {
  const { fake, lifecycle: value, tick } = lifecycle(t);
  value.turnStarted();
  value.turnSettled();
  await tick(500);
  value.turnStarted();
  await tick(10_000);
  assert.equal(fake.suspends, 0, "the timer is gone the moment a prompt arrives");

  let release = () => {};
  fake.held = new Promise((resolve) => (release = resolve));
  value.turnSettled();
  await tick(1_000);
  assert.equal(value.state, "SUSPENDING");
  assert.equal(value.turnStarted(), true, "the turn resumes the actor");
  release();
  await value.close();
  assert.equal(value.state, "ACTIVE", "a late suspend result does not write SUSPENDED back");
  assert.equal(fake.suspends, 1);
});

test("a failed suspend is counted and retried; an idle window of zero never suspends", async (t) => {
  const { fake, lifecycle: value, counted, tick } = lifecycle(t);
  fake.failSuspend = new Error("ateapi unavailable");
  value.turnStarted();
  value.turnSettled();
  await tick(1_000);
  assert.equal(value.state, "GRACE");
  assert.deepEqual(counted, ["suspends", "suspend_failures"]);
  assert.equal(value.snapshot().lastSuspendError, "ateapi unavailable");
  fake.failSuspend = undefined;
  await tick(1_000);
  assert.deepEqual(value.snapshot(), { state: "SUSPENDED", inflight: 0 });

  const off = new IdleLifecycle({
    actor: { atespace: "a", name: "b" },
    suspend: (x) => fake.suspend(x),
    idleMs: 0,
  });
  off.turnStarted();
  off.turnSettled();
  await tick(60_000);
  assert.equal(fake.suspends, 2);
});

test("the gateway never suspends mid-turn, suspends after it, and counts resumed turns", async (t) => {
  let finish = () => {};
  const slow = async (_actor: ActorRef, prompt: string) => {
    await new Promise<void>((resolve) => (finish = resolve));
    return { text: prompt };
  };
  const { fake, gateway, tick } = setup(t, { runTurn: slow });
  const turn = gateway.receive("local/chat", "hello");
  await tick(60_000);
  assert.equal(fake.suspends, 0, "the idle window cannot expire mid-turn");
  finish();
  assert.equal((await turn).text, "hello");
  await tick(1_000);
  assert.equal(fake.suspends, 1);

  const again = gateway.receive("local/chat", "again");
  await tick(0);
  finish();
  await again;
  assert.deepEqual(gateway.metrics().counters, { turns: 2, suspends: 1, resumed_turns: 1 });
});

test("a failed turn still settles, so the idle window arms", async (t) => {
  const { fake, gateway, tick } = setup(t, {
    runTurn: async () => {
      throw new Error("provider unreachable");
    },
  });
  await assert.rejects(gateway.receive("local/chat", "x"), /provider unreachable/);
  await tick(1_000);
  assert.equal(fake.suspends, 1);
});

test("the HTTP entry point relays turns, failures, and metrics", async (t) => {
  const gateway = new Gateway({
    control: control(),
    atespace: "pi-agents",
    idleMs: 0,
    runTurn: async (actor, prompt) =>
      prompt === "fail" ? { text: "", error: "upstream is down" } : echo(actor, prompt),
  });
  const server = await startHttpServer({ gateway, port: 0 });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.port}`;
  const post = (body: string) =>
    fetch(`${url}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  const turn = (text: string) => post(JSON.stringify({ conversation: "cli/one", text }));

  assert.deepEqual(await (await fetch(`${url}/metrics`)).json(), {
    counters: {},
    conversations: {},
  });
  const ok = await turn("hello from curl");
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { conversation: "cli/one", text: "Reply: hello from curl" });
  assert.equal((await (await turn("second")).json()).text, "Reply: second");

  const failed = await turn("fail");
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "upstream is down" });

  assert.equal((await turn("  ")).status, 400);
  assert.equal((await post("{")).status, 400);
  assert.equal((await fetch(`${url}/messages`)).status, 405);
  assert.equal((await fetch(`${url}/`)).status, 404);
});

async function serveControl(
  t: test.TestContext,
  errors: Record<string, grpc.status> = {},
  channelMaxAgeMs?: number,
) {
  let channels = 0;
  const received: Array<{ method: string; request: any }> = [];
  const server = new grpc.Server();
  const implementation: grpc.UntypedServiceImplementation = {};
  for (const method of ["CreateActor", "SuspendActor", "CreateActorEgressPolicy"]) {
    implementation[method] = (
      call: grpc.ServerUnaryCall<unknown, unknown>,
      callback: grpc.sendUnaryData<unknown>,
    ) => {
      received.push({ method, request: call.request });
      if (errors[method] !== undefined) callback({ code: errors[method], details: method }, null);
      else callback(null, {});
    };
  }
  server.addService(controlService().service, implementation);
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, bound) =>
      error ? reject(error) : resolve(bound),
    ),
  );
  const api = new AteApi({
    target: `127.0.0.1:${port}`,
    template: "pi-tpl",
    credentials: () => (channels++, grpc.credentials.createInsecure()),
    channelMaxAgeMs,
  });
  t.after(() => {
    api.close();
    server.forceShutdown();
  });
  return { api, received, errors, channels: () => channels };
}

const actor = { atespace: "pi-agents", name: "pi-chat" };

test("ate-api calls carry the actor, its template, and the egress policy as protojson", async (t) => {
  const { api, received } = await serveControl(t);
  await api.ensure(actor);
  const effects = {
    replaceHeaders: [
      {
        header: "Authorization",
        prefix: "Bearer ",
        credentialUri: "ate-secret://k8s.io/default/pi-agents/pi-provider/api-key",
      },
    ],
  };
  await api.applyEgress(actor, {
    metadata: { atespace: "elsewhere", name: "default" },
    rules: [{ https: { hostnames: ["api.example.com"], ports: { numbers: [443] }, effects } }],
  });
  assert.deepEqual(received[0], {
    method: "CreateActor",
    request: {
      actor: { metadata: actor, actorTemplate: { atespace: "pi-agents", name: "pi-tpl" } },
    },
  });
  const request = received[1]!.request;
  assert.deepEqual(request.actor, actor);
  assert.deepEqual(request.egressPolicy.metadata, { atespace: "pi-agents", name: "default" });
  assert.deepEqual(request.egressPolicy.rules[0].https.effects, effects);
});

test("existing actors and policies and missing suspend targets are success; other errors surface", async (t) => {
  const { api, errors } = await serveControl(t, {
    CreateActor: grpc.status.ALREADY_EXISTS,
    CreateActorEgressPolicy: grpc.status.ALREADY_EXISTS,
    SuspendActor: grpc.status.NOT_FOUND,
  });
  await api.ensure(actor);
  await api.applyEgress(actor, { rules: [] });
  await api.suspend(actor);
  errors.SuspendActor = grpc.status.PERMISSION_DENIED;
  await assert.rejects(
    api.suspend(actor),
    (error: grpc.ServiceError) => error.code === grpc.status.PERMISSION_DENIED,
  );
});

test("calls share one channel until it ages out", async (t) => {
  const shared = await serveControl(t);
  await shared.api.ensure(actor);
  await shared.api.suspend(actor);
  assert.equal(shared.channels(), 1);

  const aging = await serveControl(t, {}, 0);
  await aging.api.ensure(actor);
  await aging.api.suspend(actor);
  assert.equal(aging.channels(), 2, "an aged channel is rebuilt with fresh credentials");
});

test("egress manifests are checked strictly against the proto", () => {
  for (const file of ["deploy/egress-policy.yaml", "deploy/e2e/egress-policy.yaml"])
    checkEgressPolicy(parse(readFileSync(file, "utf8").replace(/\$\{[A-Z_]+\}/g, "x")));
  checkEgressPolicy({
    rules: [
      {
        https: {
          hostnames: ["a"],
          effects: { replaceHeaders: [{ header: "X", actorJwt: { audiences: ["a"] } }] },
        },
      },
    ],
  });
  assert.throws(
    () =>
      checkEgressPolicy({
        rules: [{ https: { hostnames: ["a"], effects: { replaceHeader: [] } } }],
      }),
    /unknown field rules\[0\]\.https\.effects\.replaceHeader/,
  );
});
