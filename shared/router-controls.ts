export type ExecutionPolicy = "chat" | "smart";
export type TaskActionKind = "follow_up" | "resume_task" | "cancel_task" | "restart_task";
export type TaskActionStatus = "confirm" | "queued" | "posting" | "unknown" | "accepted" | "blocked" | "discarded";

export type RouterTaskAction = {
  requestId: string;
  taskId: string;
  kind: TaskActionKind;
  instruction: string;
  status: TaskActionStatus;
  message: string;
  runId: number | null;
};

export type TaskControls = {
  id: string;
  ref: string;
  title: string;
  stage: number | null;
  assistant: string;
  executionChanged?: boolean;
  canFollowUp: boolean;
  canResume: boolean;
  canStop: boolean;
  canRestart: boolean;
  actions: RouterTaskAction[];
};
