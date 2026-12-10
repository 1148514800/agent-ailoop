import type { MemorySource } from "./router-global.ts";
export type ProactiveMode = "notify" | "propose" | "auto";
export const proactiveSignals = ["ci_failure", "timer", "failed", "review", "approval", "done", "unknown"] as const;
export type ProactiveSignal = typeof proactiveSignals[number];

export type ProactiveInput = {
  name: string; goal: string; project: string; session: string;
  mode: ProactiveMode; signal: ProactiveSignal; repo: string; workflow: number | null; branch: string;
  interval: number; timezone: string; models: number; tasks: number; cooldown: number; expires: number;
  profile: string;
};
export type ProactivePolicy = ProactiveInput & {
  id: string; revision: number; planName?: string; access?: string; status: "active" | "paused" | "revoked"; next: number | null;
};
export type ProactiveActivity = {
  id: string; policy: string; signal: ProactiveSignal; created: number; status: string;
  reason: string; objective: string; model: number; automatic: number; turn: string | null;
  task?: string; run?: number; conversation?: string;
  exactSession?: string; exactTask?: string; sources?: MemorySource[]; recovering?: number;
};
export type ProactivePage = {
  enabled: boolean; parallel: number; policies: ProactivePolicy[]; activity: ProactiveActivity[];
  sessions: { id: string; title: string; projects: string[] }[];
};
export type InboxItem = {
  id: string; group: "confirm" | "exception" | "unknown" | "notification"; title: string; href: string;
};
