import { createServer } from "node:http";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { envApiKeyAuth } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  Harness,
  type Conversation,
  type EntryId,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { createBashTool } from "@earendil-works/pi-durable/tools";
import { WebSocketServer } from "ws";

export interface BridgeOptions {
  port?: number;
  log?: (message: string) => void;
  storageDir: string;
  workspace: string;
  env: NodeJS.ProcessEnv;
  tools?: "none" | "bash";
}

export interface Bridge {
  port: number;
  close(): Promise<void>;
}

export async function startBridge(options: BridgeOptions): Promise<Bridge> {
  const { env } = options;
  const log = options.log ?? ((message: string) => console.error(`[bridge] ${message}`));
  const provider = required(env, "PI_PROVIDER");
  const modelId = required(env, "PI_MODEL");
  const baseUrl = required(env, "PI_PROVIDER_BASE_URL");
  const apiKeyEnv = env.PI_PROVIDER_API_KEY_ENV || "PI_PROVIDER_API_KEY";

  const models = createModels({
    authContext: { env: async (name) => env[name] || undefined, fileExists: async () => false },
  });
  models.setProvider(
    createProvider({
      id: provider,
      baseUrl,
      api: openAICompletionsApi(),
      auth: { apiKey: envApiKeyAuth(provider, [apiKeyEnv]) },
      models: [
        {
          id: modelId,
          name: modelId,
          provider,
          api: "openai-completions",
          baseUrl,
          input: ["text"],
          reasoning: false,
          contextWindow: positiveInt(env, "PI_MODEL_CONTEXT_WINDOW", 128_000),
          maxTokens: positiveInt(env, "PI_MODEL_MAX_TOKENS", 16_384),
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    }),
  );

  const registry = createRegistry();
  const shell = defineExtension({ name: "shell", tools: [createBashTool()] });
  if (options.tools === "bash") registry.install(shell);
  const harness = await Harness.open(
    await openNodeJsonlStorage(options.storageDir, context),
    {
      models,
      registry,
      env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? options.workspace }),
      settings: { retry: { enabled: false } },
    },
    context,
  );
  const root = await harness.root(context, {
    agent: {
      model: { provider, modelId },
      extensions: options.tools === "bash" ? [shell] : [],
    },
  });

  const server = createServer((request, response) => {
    const ok = request.url === "/healthz";
    response.writeHead(ok ? 200 : 404, { "content-type": "text/plain" });
    response.end(ok ? "ok" : "not found");
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    socket.on("message", async (data) => {
      let request: { id?: unknown; prompt?: unknown } = {};
      try {
        request = JSON.parse(String(data));
      } catch {}
      const { id, prompt } = request;
      if (typeof id !== "string" || typeof prompt !== "string") {
        socket.send(JSON.stringify({ id: "", text: "", error: "expected {id, prompt}" }));
        return;
      }
      try {
        socket.send(JSON.stringify({ id, ...(await runTurn(root, id, prompt)) }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`turn ${id} failed: ${message}`);
        socket.send(JSON.stringify({ id, text: "", error: message }));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 8787, "0.0.0.0", resolve);
  });
  const port = (server.address() as { port: number }).port;
  log(`listening on :${port}`);

  return {
    port,
    async close() {
      for (const client of wss.clients) client.close();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
      await harness.close(context);
    },
  };
}

async function runTurn(
  root: Conversation,
  id: string,
  prompt: string,
): Promise<{ text: string; error?: string }> {
  const submission = await root.submit({ type: "input", content: prompt, requestId: id }, context);
  const settled = await submission.wait(context);
  if (settled.status === "unanswered") {
    const { reason, detail } = settled as { reason: string; detail?: unknown };
    const error =
      typeof detail === "string" && detail
        ? detail
        : detail !== undefined
          ? JSON.stringify(detail)
          : reason || "the model request failed";
    return { text: "", error };
  }
  const answer = (settled as { answer?: EntryId }).answer;
  if (answer === undefined) return { text: "" };
  const page = await root.entries(
    { minEntryId: answer, maxEntryId: answer },
    1,
    undefined,
    context,
  );
  const record = page.items.find((item) => item.id === answer);
  if (record?.kind !== AssistantEntry.kind) return { text: "" };
  const content = (record as { model?: Array<{ content?: unknown }> }).model?.[0]?.content;
  const blocks = Array.isArray(content)
    ? (content as Array<{ type?: unknown; text?: unknown }>)
    : [];
  const text = blocks.map((block) =>
    block?.type === "text" && typeof block.text === "string" ? block.text : "",
  );
  return { text: text.join("") };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`${name} must be a positive integer, got ${raw}`);
  return value;
}
