export type HealthState = "healthy" | "degraded" | "unreachable" | "stale" | "unknown";
export type ComponentHealth = { state: HealthState; at: number; source: string; evidence: string };
export type WatchdogSettings = {
  enabled: boolean; mode: "monitor" | "notify" | "intervene"; interval: number; failures: number; recovery: number;
  heartbeat: number; progress: number; unknown: number; waiting: number; approval: number; backlog: number; cooldown: number;
};
export type Incident = {
  id: string; kind: string; component: string; severity: "info" | "warning" | "critical";
  reference: string; project: string | null; task: string | null; run: number | null; operation: string | null;
  hub: string | null; evidence: string; threshold: number; first: number; last: number; count: number;
  state: "open" | "acknowledged" | "recovering" | "resolved" | "suppressed"; acknowledged: number | null;
};
export type Finding = Pick<Incident, "kind" | "component" | "severity" | "reference" | "evidence" | "threshold"> &
  Partial<Pick<Incident, "hub" | "project" | "task" | "run" | "operation">> & { wait?: number };
export type ConsoleSupervision = {
  at: number; database: boolean; router: string; coordinator: number | null; proactive: number | null;
  facts: { active: boolean; identity: string | null; sequence: number | null };
  queues: { name: string; size: number; marker: string }[];
  operations: { id: string; key: string; state: string; retries: number; project: string | null; task: string | null; run: number | null; session: string | null }[];
  policies: { id: string; project: string; model: number; tasks: number; modelLimit: number; taskLimit: number; unknownModels: number; unknownTasks: number }[];
  active: { id: string; project: string; run: number | null; state: string; violations: string[]; version?: string }[];
  conflicts: { event: string; id: string; state: string; run: number | null; project: string }[];
  complete: boolean;
  master: { enabled: number; parallel: number; generation: number };
};
export type WatchdogPage = {
  at: number; settings: WatchdogSettings; allowPause: boolean;
  health: Record<string, ComponentHealth>; identities: { hub: string | null; sequence: number | null; streamed: number | null };
  workers: { id: string; state: string; seen: number | null; agents: string[]; runs: number[] }[];
  workload: { queued: number; running: number; unknown: number; approval: number } | null;
  supervision: ConsoleSupervision | null;
  incidents: Incident[]; next: string | null;
  recoveries: { incident: string; operation: string; at: number; state: string; reason: string; authorization: string; attempts: number }[];
};

export const pauseKinds = ["event-claim", "unsafe-access", "cooldown", "invalid-authorization", "proactive-recursion", "repeated-classification"] as const;
export type PauseEvidence = {
  incident: string; kind: string; reference: string; observed: number; generation: number; version: string;
  hub: { config: string; sequence: number; fingerprint: string };
};
