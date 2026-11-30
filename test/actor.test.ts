import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import WebSocket from "ws";

import { startBridge, type Bridge } from "../src/actor/bridge.js";
import { sendTurn, TurnError } from "../src/gateway/turn.js";
import { startMockLlm } from "./support/mock-llm.js";

const actor = { atespace: "pi-agents", name: "pi-test" };

async function setup(t: TestContext, text: string, tools?: "bash") {
  const root = await mkdtemp(join(tmpdir(), "pi-bridge-"));
  const llm = await startMockLlm(text);
  const env = {
    PI_PROVIDER: "mock",
    PI_MODEL: "mock-model",
    PI_PROVIDER_BASE_URL: llm.url,
    PI_PROVIDER_API_KEY_ENV: "MOCK_KEY",
    MOCK_KEY: "mock-key",
  };
  const start = (port = 0) =>
    startBridge({
      port,
      storageDir: join(root, "durable"),
      workspace: root,
      env,
      tools,
      log: () => undefined,
    });
  let bridge: Bridge = await start();
  t.after(async () => {
    await bridge.close().catch(() => undefined);
    await llm.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    llm,
    url: () => `ws://127.0.0.1:${bridge.port}`,
    send: (prompt: string) => sendTurn({ url: `ws://127.0.0.1:${bridge.port}` }, actor, prompt),
    async restart() {
      await bridge.close();
      bridge = await start(bridge.port);
    },
  };
}

const userTexts = (request: { messages: Array<{ role: string; content?: unknown }> } | undefined) =>
  (request?.messages ?? []).filter((m) => m.role === "user").map((m) => JSON.stringify(m.content));

async function refusingRouter(t: TestContext, hang: boolean): Promise<string> {
  const router = createServer((_request, response) => {
    response.writeHead(404, { "content-type": "text/plain" });
    if (!hang) return response.end("actor pi-agents/pi-test not found");
    response.write("actor pi-agents/pi-test not found");
    setTimeout(() => response.socket?.destroy(), 25);
  });
  await new Promise<void>((resolve) => router.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => router.close(() => resolve())));
  return `ws://127.0.0.1:${(router.address() as { port: number }).port}`;
}

test("a turn reaches the Harness and its reply comes back", async (t) => {
  const bridge = await setup(t, "Hello from the bridge.");
  assert.deepEqual(await bridge.send("say hi"), { text: "Hello from the bridge." });
  assert.match(userTexts(bridge.llm.requests.at(-1)).join(), /say hi/);
});

test("a second turn continues the session, across a restart over the same storage", async (t) => {
  const bridge = await setup(t, "still here");
  await bridge.send("first");
  await bridge.restart();
  assert.equal((await bridge.send("second")).text, "still here");
  const users = userTexts(bridge.llm.requests.at(-1));
  assert.equal(users.length, 2, "the second request carries the first turn's history");
  assert.match(users[0]!, /first/);
  assert.match(users[1]!, /second/);
});

test("a provider failure is reported as an error, not an empty reply", async (t) => {
  const bridge = await setup(t, "unused");
  bridge.llm.failWith(503, "upstream is down");
  const reply = await bridge.send("say hi");
  assert.equal(reply.text, "");
  assert.match(reply.error ?? "", /upstream is down/);
});

test("a malformed request is answered with an error", async (t) => {
  const bridge = await setup(t, "unused");
  const socket = new WebSocket(bridge.url());
  t.after(() => socket.close());
  await new Promise((resolve) => socket.once("open", resolve));
  socket.send(JSON.stringify({ type: "get_state" }));
  const data = await new Promise((resolve) => socket.once("message", resolve));
  assert.match(JSON.parse(String(data)).error, /expected \{id, prompt\}/);
});

test("the shell tool is offered only when enabled, and runs in the workspace", async (t) => {
  const off = await setup(t, "ok");
  await off.send("hi");
  assert.equal(off.llm.requests.at(-1)?.tools, undefined, "no tools are offered by default");

  const on = await setup(t, "ok", "bash");
  await on.send("run printf 'marker' > out.txt");
  const tools = (on.llm.requests[0]?.tools ?? []) as Array<{ function?: { name?: string } }>;
  assert.deepEqual(
    tools.map((tool) => tool.function?.name),
    ["bash"],
  );
  assert.match((await on.send("run cat out.txt")).text, /tool output: marker/);
});

test("an actor that is not listening fails in connect and keeps the cause", async () => {
  await assert.rejects(
    sendTurn({ url: "ws://127.0.0.1:1", turnTimeoutMs: 5_000 }, actor, "hi"),
    (error: unknown) =>
      error instanceof TurnError &&
      error.phase === "connect" &&
      error.cause instanceof Error &&
      /ECONNREFUSED/.test(error.cause.message),
  );
});

test("a router refusal keeps its status and reason, even when its body never ends", async (t) => {
  for (const hang of [false, true]) {
    await assert.rejects(
      sendTurn({ url: await refusingRouter(t, hang) }, actor, "hi"),
      (error: unknown) =>
        error instanceof TurnError &&
        error.phase === "connect" &&
        error.status === 404 &&
        error.message === "router answered 404: actor pi-agents/pi-test not found",
    );
  }
});
