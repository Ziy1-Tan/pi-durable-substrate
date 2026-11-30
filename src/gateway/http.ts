import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import type { Gateway } from "./gateway.js";

const MAX_BODY_BYTES = 1024 * 1024;

export async function startHttpServer(options: {
  gateway: Gateway;
  port?: number;
  host?: string;
  log?: (message: string) => void;
}): Promise<{ port: number; close(): Promise<void> }> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/metrics") return respond(response, 200, options.gateway.metrics());
    if (path !== "/messages") return respond(response, 404, { error: "not found" });
    if (request.method !== "POST")
      return respond(response, 405, { error: "use POST" }, { allow: "POST" });
    void message(request, response);
  });

  async function message(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body: { conversation?: unknown; text?: unknown };
    try {
      body = JSON.parse(await readBody(request));
    } catch (error) {
      return respond(response, 400, { error: describe(error) });
    }
    const conversation =
      typeof body.conversation === "string" && body.conversation ? body.conversation : "local/chat";
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim()) return respond(response, 400, { error: "text required" });
    try {
      const reply = await options.gateway.receive(conversation, text);
      if (reply.error !== undefined) respond(response, 502, { error: reply.error });
      else respond(response, 200, { conversation, text: reply.text });
    } catch (error) {
      respond(response, 502, { error: describe(error) });
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 8788, options.host ?? "0.0.0.0", resolve);
  });
  const port = (server.address() as { port: number }).port;
  options.log?.(`listening on :${port}`);
  return { port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.destroy();
      throw new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function respond(response: ServerResponse, status: number, body: unknown, headers = {}): void {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body, null, 2));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
