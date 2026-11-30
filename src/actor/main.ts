#!/usr/bin/env node
import { mkdir } from "node:fs/promises";

import { startBridge } from "./bridge.js";

const workspace = "/workspace";
const storageDir = `${workspace}/.pi-durable`;
process.chdir(workspace);
await mkdir(storageDir, { recursive: true });

const env = process.env;
const keyEnv = env.PI_PROVIDER_API_KEY_ENV || "PI_PROVIDER_API_KEY";
env[keyEnv] ??= "egress-injected";

const bridge = await startBridge({
  port: Number(env.PI_BRIDGE_PORT ?? 8787),
  storageDir,
  workspace,
  env,
  tools: env.PI_TOOLS === "bash" ? "bash" : "none",
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => void bridge.close().finally(() => process.exit(0)));
}
