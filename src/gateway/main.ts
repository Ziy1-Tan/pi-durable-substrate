#!/usr/bin/env node
import { readFileSync } from "node:fs";

import { parse } from "yaml";

import { AteApi, checkEgressPolicy, podCertificateCredentials } from "./ateapi.js";
import { Gateway } from "./gateway.js";
import { startHttpServer } from "./http.js";

const env = process.env;
const log = (message: string) => console.error(`[gateway] ${message}`);
const identity = {
  ca: "/run/pi-identity/service-ca.pem",
  bundle: "/run/pi-identity/credential-bundle.pem",
};

const egressPolicy = parse(readFileSync(env.EGRESS_POLICY ?? "/etc/pi/egress-policy.yaml", "utf8"));
checkEgressPolicy(egressPolicy);

const ateApi = new AteApi({
  target: "dns:///api.ate-system.svc:443",
  template: env.ACTOR_TEMPLATE ?? "pi-actor",
  credentials: podCertificateCredentials(identity),
});
const gateway = new Gateway({
  control: ateApi,
  endpoint: { url: "wss://atenet-router.ate-system.svc:443", identity },
  atespace: env.ATESPACE ?? "pi-agents",
  egressPolicy,
  idleMs: Number(env.IDLE_SECONDS ?? 60) * 1000,
  log,
});
const server = await startHttpServer({ gateway, log });

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    void server
      .close()
      .finally(() => gateway.close())
      .finally(() => ateApi.close())
      .finally(() => process.exit(0));
  });
}
