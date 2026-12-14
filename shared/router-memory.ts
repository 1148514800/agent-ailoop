import type { GlobalOperation, GlobalScope } from "./router-global.ts";
import type { ExecutionPolicy, RouterTaskAction, TaskControls } from "./router-controls.ts";
import type { TaskStatus } from "./router-progress.ts";

export type RouterConversation = {
  id: string; title: string; projectId: string | null; projectScope: string | null;
  policy: ExecutionPolicy;
  global?: GlobalScope;
  created: number; updated: number; archived: number | null;
};

export type RouterTurnStatus = "thinking" | "ready" | "checking" | "unknown" | "error" | "blocked" | "cancelled" | "done";

export type RouterTurn = {
  sequence: number; requestId: string; content: string; allowExecution: boolean; answer: string | null;
  action?: RouterTaskAction;
  operations?: GlobalOperation[];
  sources?: { project: string; session: string; ref: string; at: number; kind: "task" | "message" | "constraint" }[];
  relatedRef?: string;
  targetProject?: string;
  requestedAgent?: "codex";
  autoTier?: import("./router.ts").ModelProfile;
  executionProfile?: string;
  executionRevision?: string;
  status: RouterTurnStatus; created: number; eventId: number | null; runId: number | null;
};

export type RouterConversationPage = { conversation: RouterConversation; turns: RouterTurn[]; before: number | null };

export type RouterTaskMemory = {
  eventId: number; runId: number | null; status: TaskStatus; summary: string; detail?: string;
  assignment?: { pickedUp: boolean; label: string };
  historyBefore?: number | null;
  historyIncomplete?: boolean;
  control?: TaskControls;
  approvalCount?: number;
  approvals: { id: number; title: string }[];
};
