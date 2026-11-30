import { createHash } from "node:crypto";

import type { ActorControl, ActorRef, EgressPolicyManifest } from "./ateapi.js";
import { sendTurn, TurnError, type ActorEndpoint, type Reply } from "./turn.js";
import { IdleLifecycle, type IdleSnapshot } from "./idle.js";

export function actorNameFor(conversationId: string): string {
  const sanitized = conversationId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const digest = createHash("sha256").update(conversationId).digest("hex").slice(0, 8);
  return `pi-${sanitized || "conversation"}-${digest}`;
}

type Counter = "turns" | "resumed_turns" | "suspends" | "suspend_failures" | "actors_recreated";

type ConversationSnapshot = { actor: string } & (IdleSnapshot | { state: "OPENING" });

export interface GatewayOptions {
  control: ActorControl;
  atespace: string;
  egressPolicy?: EgressPolicyManifest;
  idleMs: number;
  endpoint?: ActorEndpoint;
  runTurn?: (actor: ActorRef, prompt: string) => Promise<Reply>;
  log?: (message: string) => void;
}

interface Conversation {
  actor: ActorRef;
  lifecycle: IdleLifecycle;
  ready: Promise<void>;
  opening: boolean;
  tail: Promise<unknown>;
}

export class Gateway {
  private readonly counters: Partial<Record<Counter, number>> = {};
  private readonly conversations = new Map<string, Conversation>();
  private readonly runTurn: NonNullable<GatewayOptions["runTurn"]>;

  constructor(private readonly options: GatewayOptions) {
    this.runTurn =
      options.runTurn ?? ((actor, prompt) => sendTurn(options.endpoint!, actor, prompt));
  }

  async receive(conversationId: string, prompt: string): Promise<Reply> {
    const conversation = this.open(conversationId);
    await conversation.ready;
    const run = conversation.tail.then(() => this.turn(conversation, prompt));
    conversation.tail = run.catch(() => undefined);
    return run;
  }

  metrics() {
    const conversations: Record<string, ConversationSnapshot> = {};
    for (const [id, { actor, opening, lifecycle }] of this.conversations)
      conversations[id] = opening
        ? { actor: actor.name, state: "OPENING" }
        : { actor: actor.name, ...lifecycle.snapshot() };
    return { counters: { ...this.counters }, conversations };
  }

  async close(): Promise<void> {
    const open = [...this.conversations.values()];
    this.conversations.clear();
    for (const conversation of open) {
      await conversation.ready.catch(() => undefined);
      await conversation.tail;
      await conversation.lifecycle.close();
    }
  }

  private async turn({ actor, lifecycle }: Conversation, prompt: string): Promise<Reply> {
    const resumed = lifecycle.turnStarted();
    try {
      return await this.runTurn(actor, prompt);
    } catch (error) {
      if (!(error instanceof TurnError && error.phase === "connect" && error.status === 404))
        throw error;
      this.options.log?.(`${actor.name} is gone; recreating it with no history`);
      await this.provision(actor);
      this.count("actors_recreated");
      return await this.runTurn(actor, prompt);
    } finally {
      lifecycle.turnSettled();
      this.count("turns");
      if (resumed) this.count("resumed_turns");
    }
  }

  private open(conversationId: string): Conversation {
    const existing = this.conversations.get(conversationId);
    if (existing) return existing;
    const { log } = this.options;
    const actor = { atespace: this.options.atespace, name: actorNameFor(conversationId) };
    const conversation: Conversation = {
      actor,
      ready: this.provision(actor),
      opening: true,
      tail: Promise.resolve(),
      lifecycle: new IdleLifecycle({
        actor,
        suspend: (target) => this.options.control.suspend(target),
        idleMs: this.options.idleMs,
        count: (name) => this.count(name),
        log: (message) => log?.(`[${conversationId}] ${message}`),
      }),
    };
    this.conversations.set(conversationId, conversation);
    conversation.ready.then(
      () => {
        conversation.opening = false;
        log?.(`opened ${conversationId} on ${actor.atespace}/${actor.name}`);
      },
      () => this.conversations.delete(conversationId),
    );
    return conversation;
  }

  private async provision(actor: ActorRef): Promise<void> {
    await this.options.control.ensure(actor);
    if (this.options.egressPolicy)
      await this.options.control.applyEgress(actor, this.options.egressPolicy);
  }

  private count(name: Counter): void {
    this.counters[name] = (this.counters[name] ?? 0) + 1;
  }
}
