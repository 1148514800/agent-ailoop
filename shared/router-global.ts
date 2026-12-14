import type { TaskActionKind } from "./router-controls.ts";
import type { TaskRequirements } from "./router.ts";
import type { TaskStatus } from "./router-progress.ts";

export type GlobalScope = { projects: string[]; execution: string[]; unified?: boolean };
export type ProjectPolicy = {
  projectId: string;
  visible: boolean;
  allowExecution: boolean;
  executionValid: boolean;
  description: string;
  updated: number;
};
export type MemorySource = { project: string; session: string; ref: string; at: number; kind: "task" | "message" | "constraint" };
export type GlobalOperationInput =
  | { kind: "execute"; project_ref: string; objective: string; needs_plan: boolean; requirements: TaskRequirements }
  | { kind: "resume_task" | "follow_up"; task_ref: string; instruction: string }
  | { kind: "cancel_task"; task_ref: string };
export type GlobalOperation = {
  id: string; kind: Exclude<TaskActionKind, "restart_task"> | "execute"; project: string;
  requestedAgent?: "codex";
  objective: string; plan: string; autoTier?: "fast" | "strong"; taskRef: string | null; conversation: string | null;
  status: string; reason: string;
};

export type GlobalTask = {
  id: string; ref: string; project: string; session: string; sessionTitle: string; objective: string;
  status: TaskStatus | "unverified"; stale: boolean; root: number | null; stage: number | null;
  updated: number; finished: number | null; assistant: string; plan: string; summary: string;
  approvals: number; waiting: number; proposals: number; related: string | null;
  historicalBinding?: boolean; canFollowUp: boolean; canResume: boolean; canStop: boolean;
};
export type GlobalTaskStats = {
  total: number; projects: number; visibleProjects: number; runningProjects: number;
  running: number; queued: number; approval: number; event: number; review: number;
  completed: number; unverified: number; confirmationItems: number;
};
export type GlobalTaskPage = { items: GlobalTask[]; next: string | null; connected: boolean; projectIds?: string[]; stats: GlobalTaskStats };
