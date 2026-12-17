export function isPlainHttp(address: string) {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  return url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export const routerFields = ["enabled", "baseUrl", "apiKey", "model"] as const;
export type RouterField = typeof routerFields[number];
export type RouterSettings = {
  enabled: boolean;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  source: { kind: "none" | "file" | "environment" | "mixed"; overrides: RouterField[] };
  valid: boolean;
  connection: "unverified" | "verified" | "failed";
};
export type RouterSettingsDraft = { enabled: boolean; baseUrl: string; model: string; apiKey?: string };
