import type { ActorRef } from "./ateapi.js";

export type IdleState = "IDLE" | "ACTIVE" | "GRACE" | "SUSPENDING" | "SUSPENDED";

export interface IdleSnapshot {
  state: IdleState;
  inflight: number;
  lastSuspendError?: string;
}

export interface IdleLifecycleOptions {
  actor: ActorRef;
  suspend: (actor: ActorRef) => Promise<void>;
  idleMs: number;
  count?: (name: "suspends" | "suspend_failures") => void;
  log?: (message: string) => void;
}

export class IdleLifecycle {
  state: IdleState = "IDLE";
  private inflight = 0;
  private timer: NodeJS.Timeout | undefined;
  private suspending: Promise<void> | undefined;
  private lastSuspendError: string | undefined;
  constructor(private readonly options: IdleLifecycleOptions) {}

  snapshot(): IdleSnapshot {
    const { state, inflight, lastSuspendError } = this;
    return lastSuspendError === undefined
      ? { state, inflight }
      : { state, inflight, lastSuspendError };
  }

  turnStarted(): boolean {
    const resumes = this.state === "SUSPENDED" || this.state === "SUSPENDING";
    this.inflight += 1;
    this.cancelTimer();
    this.state = "ACTIVE";
    return resumes;
  }

  turnSettled(): void {
    if (this.inflight === 0) throw new Error("turnSettled() called with no turn in flight");
    this.inflight -= 1;
    if (this.state !== "ACTIVE" || this.inflight > 0) return;
    this.state = "GRACE";
    this.armTimer();
  }

  async close(): Promise<void> {
    this.cancelTimer();
    await this.suspending;
  }

  private armTimer(): void {
    if (this.options.idleMs <= 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.onIdle();
    }, this.options.idleMs).unref();
  }

  private cancelTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async onIdle(): Promise<void> {
    if (this.state !== "GRACE") return;
    const { actor, count, log } = this.options;
    this.state = "SUSPENDING";
    count?.("suspends");
    this.suspending = this.options.suspend(actor).then(
      () => {
        this.lastSuspendError = undefined;
        if (this.state === "SUSPENDING") this.state = "SUSPENDED";
        log?.(`suspended ${actor.atespace}/${actor.name} after the idle window`);
      },
      (error: unknown) => {
        this.lastSuspendError = error instanceof Error ? error.message : String(error);
        count?.("suspend_failures");
        log?.(
          `suspend ${actor.name} failed: ${this.lastSuspendError}; retrying after the idle window`,
        );
        if (this.state !== "SUSPENDING") return;
        this.state = "GRACE";
        this.armTimer();
      },
    );
    await this.suspending;
    this.suspending = undefined;
  }
}
