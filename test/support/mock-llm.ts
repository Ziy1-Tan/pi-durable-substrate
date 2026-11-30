import { createServer, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";

type Message = { role: string; content?: unknown };

export async function startMockLlm(text: string, port = 0) {
  const requests: Array<{ messages: Message[]; tools?: unknown[] }> = [];
  let failure: { status: number; message: string } | undefined;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }),
      );
      return;
    }
    const payload = JSON.parse(body || "{}");
    requests.push(payload);
    if (failure) {
      response.writeHead(failure.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: failure.message, type: "server_error" } }));
      return;
    }
    const messages: Message[] = payload.messages ?? [];
    const lastUser = messages.map((message) => message.role).lastIndexOf("user");
    const tool = messages
      .slice(lastUser + 1)
      .reverse()
      .find((message) => message.role === "tool");
    const prompt = flatten(messages[lastUser]?.content);
    const write = prompt.match(/printf\s+'([^']+)'\s*>\s*(\S+)/);
    const read = prompt.match(/cat\s+(\S+)/);
    const command = tool
      ? undefined
      : write
        ? `printf '${write[1]}' > ${write[2]}`
        : read && `cat ${read[1]}`;

    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    if (command) {
      const call = {
        id: "call_mock_1",
        type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command }) },
      };
      send(response, { tool_calls: [{ index: 0, ...call }] });
      return send(response, {}, "tool_calls");
    }
    const reply = tool ? `${text} tool output: ${flatten(tool.content).trim()}` : text;
    const chunks = reply.match(/.{1,4}/gsu) ?? [reply];
    for (const content of chunks) {
      send(response, { content });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    send(response, {}, "stop");
  });
  await new Promise<void>((resolve) => server.listen(port, resolve));
  const bound = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${bound}/v1`,
    requests,
    failWith(status: number, message: string) {
      failure = { status, message };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function flatten(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block?.type === "text" ? block.text : "")).join(" ");
}

function send(response: ServerResponse, delta: unknown, finish: string | null = null): void {
  const chunk = { id: "mock-1", object: "chat.completion.chunk", created: 1, model: "mock-model" };
  response.write(
    `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
  );
  if (finish) response.end("data: [DONE]\n\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const llm = await startMockLlm(
    process.env.MOCK_TEXT ?? "Hello from the mock model.",
    Number(process.env.MOCK_PORT ?? 8080),
  );
  console.log(`mock LLM on ${llm.url}`);
}
