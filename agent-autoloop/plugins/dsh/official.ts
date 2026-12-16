// Headless disables the desktop account services. Opt in only for a local
// account route. Never translate an account grant into a gateway API key.
import { homedir } from "node:os";
import { resolve } from "node:path";
import { realpathSync } from "node:fs";

export const nativeBaseURL = "https://api.deepseek.com/anthropic";
export const nativeProviders = ["deepseek-account", "deepseek-official"] as const;
export type NativeProvider = (typeof nativeProviders)[number];
export const nativeModels = ["deepseek-flash", "deepseek-v4-pro"] as const;
export const nativeEfforts = ["off", "low", "high", "max"] as const;

export function nativePatch(provider: NativeProvider, model: string, effort?: string) {
  const home = realpathSync(resolve(process.env.DSH_HOME || resolve(homedir(), ".dsh")));
  return [
    {
      id: "credentials",
      name: "@deepseek-ai/dsh-credentials-local",
      disabled: false,
      config: { path: resolve(home, ".credentials.yaml") },
    },
    ...(provider === "deepseek-account"
      ? [
          { id: "authorization", disabled: false },
          { id: "deepseek-account", disabled: false },
        ]
      : []),
    // A custom DEEPSEEK_BASE_URL must not redirect the official credential.
    {
      id: provider === "deepseek-account" ? "llm-deepseek-account" : "llm-deepseek",
      config: { baseURL: nativeBaseURL },
    },
    { id: "agent-default-model", config: { provider, model, ...(effort && { reasoningEffort: effort }) } },
  ];
}

export function isNativePatch(patch: unknown) {
  if (!Array.isArray(patch)) return false;
  const selection = patch.at(-1)?.config;
  const provider = nativeProviders.find((name) => name === selection?.provider);
  return (
    !!provider &&
    nativeModels.some((id) => id === selection.model) &&
    (!selection.reasoningEffort || nativeEfforts.some((level) => level === selection.reasoningEffort)) &&
    JSON.stringify(patch) === JSON.stringify(nativePatch(provider, selection.model, selection.reasoningEffort))
  );
}
