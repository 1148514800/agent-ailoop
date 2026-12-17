import type { TaskStatus } from "./router-progress.ts";
import type { Run, RunState } from "./types.ts";

export const ROUTER_MESSAGE_LIMIT = 4000;
export const MODEL_PROFILES = ["fast", "strong"] as const;
export const CODEX_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type ModelProfile = typeof MODEL_PROFILES[number];
export type ExecutionProfile = "default" | ModelProfile | PlanChoice;
export type ProfileChoice = "auto" | ExecutionProfile;
export type ExecutionConfig = { agent: string; name: string; use: string; worker: string; model: string | null; effort: string | null; tier: string | null };
export type RouterProject = {
  id: string; name: string; rule: string; error?: string; directory?: string; scope?: string;
  execution?: ExecutionConfig;
  executionRevisions?: Record<string, string>;
  unavailableTiers?: ModelProfile[];
  profiles?: Partial<Record<ModelProfile, ExecutionConfig>>;
  plans?: (ExecutionPlan & { execution: ExecutionConfig })[];
};
export type GlobalTier = { plan: ExecutionPlan; execution: ExecutionConfig; revision: string };
export type RouterProjectOptions = { agents: { id: string; name: string }[] };
export type RouterMode = "auto" | "direct";

export type RouterReply = { action: "reply"; needs_plan: false; answer: string };
export type ExecuteDecision = { action: "execute"; needs_plan: boolean; answer: ""; execution_profile?: ExecutionProfile; requirements?: TaskRequirements };
export type RouterRun = { id: number; state: RunState; attempts: number; summary: string | null; error: string | null };

export type RouterResult = RouterReply | (ExecuteDecision & {
  eventId: number;
  status: "submitted" | "paused" | "unmatched";
  run: RouterRun | null;
  execution?: ExecutionConfig;
  planName?: string;
});

export const LOCAL_AGENT_KINDS = ["codex", "dsh", "claude", "antigravity"] as const;
export type LocalAgentKind = typeof LOCAL_AGENT_KINDS[number];
export type AntigravityCatalog = { models: { id: string; fixedEffort: boolean }[]; issue?: string };
export type AgentScan = { dshCatalog?: DshCatalogEntry[]; codexModels?: string[]; workers: string[]; agents: {
  kind: LocalAgentKind; name: string; program: string | null; version: string | null;
  adapter: boolean; registered: string[]; executionVerified: boolean;
  catalog?: AntigravityCatalog; capabilities: string[]; reason: string | null; authentication?: "required" | "unverified";
}[] };
export const TASK_TYPES = ["coding", "research", "operation", "general"] as const;
export const TOOL_CAPABILITIES = ["browser_use", "desktop_use"] as const;
export type TaskType = typeof TASK_TYPES[number];
export type ToolCapability = typeof TOOL_CAPABILITIES[number];
export type TaskRequirements = { type: TaskType; tools: ToolCapability[]; complexity: "simple" | "complex" };
export type PlanChoice = `plan:${string}`;
// ":" cannot occur in a portable DSH profile name.
export const DSH_NATIVE = ":builtin";
export const DSH_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
export const DSH_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type DshProfileSource = { profile: string; id: string };
export type DshCatalogEntry = DshProfileSource & { plainHttp?: boolean; api?: typeof DSH_APIS[number]; reason?: string; models: { id: string; efforts: (typeof DSH_EFFORTS[number])[]; reason?: string }[] };
export type DshProvider = {
  ref: string; api: typeof DSH_APIS[number]; baseURL: string; thinkingFormat: "default" | "deepseek"; effortValue: string; source?: DshProfileSource;
};
export type ExecutionPlan = {
  id: string; name: string; agentId: string; model: string; effort: string; tasks: TaskType[];
  complexity: TaskRequirements["complexity"] | "any"; projects: string[]; enabled: boolean; priority: number;
  capabilities: ToolCapability[];
  proactiveOnly?: boolean;
  manualOnly?: boolean;
  shortcut?: ModelProfile;
  globalTier?: ModelProfile;
  provider?: DshProvider;
};

export type RouterHistory = {
  sidebar?: { title?: string; hidden?: boolean };
  projectId: string; projectScope: string; message: string; needsPlan: boolean; planName?: string;
  execution?: ExecutionConfig; run: Run;
  approvals: { id: number; title: string }[];
};

export type RouterApproval = {
  id: number; title: string; state: "open" | "decided" | "done" | "closed";
  answerEvent: number | null; runs: number[]; unverified?: boolean;
};

export type RouterChain = {
  runs: { run: Run; approvals: RouterApproval[]; continuations?: number[] }[];
  stopped?: boolean;
  incomplete: boolean;
  current?: { status: TaskStatus; run: Run; waiting: RouterApproval[] };
};

// Pair the rule and event, including the version of a generated rule. A rule name alone
// also appears on manually triggered runs and approval continuations.
export function routerProjectOf(rule: string, events: { type: string; subject?: string | null }[]) {
  const profile = /^ai-profile-([a-z0-9-]+)-(fast|strong)-([a-f0-9]{24})$/.exec(rule);
  const plan = /^ai-plan\/([a-z0-9-]+)\/([a-f0-9]{24})$/.exec(rule);
  const id = profile?.[1] ?? plan?.[1] ?? (rule === "ai-router" ? "default" : /^ai-project-([a-z0-9-]+)$/.exec(rule)?.[1]);
  if (!id || !events.length) return;
  const prefix = profile ? "router.profile." + profile[3] : plan ? "router.plan." + plan[2]
    : id === "default" ? "router.task" : "router.project." + id;
  if (events.every(({ type, subject }) => (type === prefix + ".direct" || type === prefix + ".plan") &&
      /^task-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(subject ?? ""))) return id;
}
