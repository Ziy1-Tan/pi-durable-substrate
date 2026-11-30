import { readFileSync } from "node:fs";

export interface IdentityPaths {
  ca: string;
  bundle: string;
}

export function readIdentity(paths: IdentityPaths): { ca: string; cert: string; key: string } {
  const bundle = readFileSync(paths.bundle, "utf8");
  return {
    ca: readFileSync(paths.ca, "utf8"),
    cert:
      bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)?.join("\n") ??
      "",
    key:
      bundle.match(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/,
      )?.[0] ?? "",
  };
}
