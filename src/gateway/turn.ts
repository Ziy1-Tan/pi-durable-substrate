import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";

import WebSocket from "ws";

import type { ActorRef } from "./ateapi.js";
import { readIdentity, type IdentityPaths } from "./identity.js";

export interface Reply {
  text: string;
  error?: string;
}

export interface ActorEndpoint {
  url: string;
  identity?: IdentityPaths;
  turnTimeoutMs?: number;
}

export class TurnError extends Error {
  override name = "TurnError";
  constructor(
    message: string,
    readonly phase: "connect" | "turn",
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

const MAX_REFUSAL = 4096;

export function sendTurn(endpoint: ActorEndpoint, actor: ActorRef, prompt: string): Promise<Reply> {
  const id = randomUUID();
  const timeoutMs = endpoint.turnTimeoutMs ?? 10 * 60_000;
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint.url, {
      headers: { "ate-target-actor": `${actor.atespace}/${actor.name}` },
      handshakeTimeout: 10_000,
      ...(endpoint.identity ? readIdentity(endpoint.identity) : {}),
    });
    let phase: "connect" | "turn" | "settled" = "connect";
    let refusing = false;
    const finish = (outcome: Reply | Error) => {
      if (phase === "settled") return;
      phase = "settled";
      clearTimeout(timer);
      socket.terminate();
      outcome instanceof Error ? reject(outcome) : resolve(outcome);
    };
    const fail = (message: string, status?: number, cause?: unknown) => {
      if (phase !== "settled")
        finish(new TurnError(message, phase, status, cause === undefined ? undefined : { cause }));
    };
    const timer = setTimeout(() => fail(`turn did not settle in ${timeoutMs}ms`), timeoutMs);

    socket.on("unexpected-response", (request, response: IncomingMessage) => {
      refusing = true;
      void readRefusal(response).then((body) => {
        request.destroy();
        fail(
          `router answered ${response.statusCode}${body ? `: ${body}` : ""}`,
          response.statusCode,
        );
      });
    });
    socket.on("open", () => {
      phase = "turn";
      socket.send(JSON.stringify({ id, prompt }));
    });
    socket.on("message", (data: Buffer) => {
      let record: { id?: unknown; text?: unknown; error?: unknown };
      try {
        record = JSON.parse(String(data));
      } catch {
        return;
      }
      if (record.id !== id) return;
      if (typeof record.error === "string") finish({ text: "", error: record.error });
      else finish({ text: typeof record.text === "string" ? record.text : "" });
    });
    socket.on("error", (error: Error) => refusing || fail(error.message, undefined, error));
    socket.on("close", () => refusing || fail("actor connection closed during the turn"));
  });
}

function readRefusal(response: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    const done = () => resolve(body.trim().slice(0, MAX_REFUSAL));
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => body.length < MAX_REFUSAL && (body += chunk));
    for (const event of ["end", "close", "error"]) response.on(event, done);
  });
}
