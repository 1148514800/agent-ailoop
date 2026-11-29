import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";

export const consoleIdentityHeader = "x-autoloop-console-instance";

export function consoleIdentity(root: string, home: string) {
  const canonical = (path: string) => {
    try { return realpathSync.native(path); }
    catch { return resolve(path); }
  };
  return createHash("sha256").update(JSON.stringify([
    canonical(root), canonical(home),
    canonical(process.env.AGENT_AUTOLOOP_RULES ?? join(home, "rules.json")),
    process.env.AUTOLOOP_HUB_URL?.trim() || "",
  ])).digest("hex");
}
