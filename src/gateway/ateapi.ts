import { fileURLToPath } from "node:url";

import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

import { readIdentity, type IdentityPaths } from "./identity.js";

export interface ActorRef {
  atespace: string;
  name: string;
}

export type ActorControl = Pick<AteApi, "ensure" | "applyEgress" | "suspend">;

export type EgressPolicyManifest = Record<string, unknown>;

type Field = { name: string; type: string; typeName: string };
type Callback = (error: grpc.ServiceError | null, response?: unknown) => void;
type Client = grpc.Client &
  Record<string, (request: unknown, options: grpc.CallOptions, callback: Callback) => void>;

const PROTO = fileURLToPath(new URL("../../../proto/ateapi.proto", import.meta.url));
const load = () => protoLoader.loadSync(PROTO, { keepCase: false, defaults: false });

export function controlService(): grpc.ServiceClientConstructor {
  return (grpc.loadPackageDefinition(load()) as any).substrate.ateapi.v1.Control;
}

export function checkEgressPolicy(policy: EgressPolicyManifest): void {
  const types = load() as unknown as Record<string, { type?: { field: Field[] } }>;
  const visit = (value: unknown, typeName: string, path: string): void => {
    if (Array.isArray(value))
      return value.forEach((item, i) => visit(item, typeName, `${path}[${i}]`));
    if (typeof value !== "object" || value === null)
      throw new Error(`${path || "egress policy"}: expected an object`);
    const fields = types[`substrate.ateapi.v1.${typeName}`]?.type?.field ?? [];
    for (const [key, child] of Object.entries(value)) {
      const field = fields.find((candidate) => candidate.name === key);
      const where = path ? `${path}.${key}` : key;
      if (!field) throw new Error(`egress policy: unknown field ${where}`);
      if (field.type === "TYPE_MESSAGE") visit(child, field.typeName, where);
    }
  };
  visit(policy, "EgressPolicy", "");
}

export interface AteApiOptions {
  target: string;
  template: string;
  credentials: () => grpc.ChannelCredentials;
  timeoutMs?: number;
  channelMaxAgeMs?: number;
}

export class AteApi {
  private readonly Control = controlService() as unknown as new (
    ...args: ConstructorParameters<grpc.ServiceClientConstructor>
  ) => Client;
  private client: { value: Client; createdAt: number } | undefined;

  constructor(private readonly options: AteApiOptions) {}

  async ensure(actor: ActorRef): Promise<void> {
    const actorTemplate = { atespace: actor.atespace, name: this.options.template };
    await this.call("CreateActor", { actor: { metadata: actor, actorTemplate } }, "ALREADY_EXISTS");
  }

  async suspend(actor: ActorRef): Promise<void> {
    await this.call("SuspendActor", { actor }, "NOT_FOUND");
  }

  async applyEgress(actor: ActorRef, policy: EgressPolicyManifest): Promise<void> {
    const metadata = { atespace: actor.atespace, name: "default" };
    await this.call(
      "CreateActorEgressPolicy",
      { actor, egressPolicy: { ...policy, metadata } },
      "ALREADY_EXISTS",
    );
  }

  close(): void {
    this.client?.value.close();
    this.client = undefined;
  }

  private call(method: string, request: unknown, ok: keyof typeof grpc.status): Promise<void> {
    const maxAge = this.options.channelMaxAgeMs ?? 10 * 60_000;
    if (!this.client || Date.now() - this.client.createdAt >= maxAge) {
      this.client?.value.close();
      const value = new this.Control(this.options.target, this.options.credentials(), {
        "grpc.service_config": JSON.stringify({ loadBalancingConfig: [{ round_robin: {} }] }),
      });
      this.client = { value, createdAt: Date.now() };
    }
    const client = this.client.value;
    const deadline = Date.now() + (this.options.timeoutMs ?? 30_000);
    return new Promise((resolve, reject) =>
      client[method]!.call(client, request, { deadline }, (error) =>
        error && error.code !== grpc.status[ok] ? reject(error) : resolve(),
      ),
    );
  }
}

export function podCertificateCredentials(paths: IdentityPaths): () => grpc.ChannelCredentials {
  return () => {
    const { ca, key, cert } = readIdentity(paths);
    return grpc.credentials.createSsl(Buffer.from(ca), Buffer.from(key), Buffer.from(cert));
  };
}
