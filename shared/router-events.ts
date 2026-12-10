export type GithubCIEvent = {
  branch?: string;
  id: string;
  type: "workflow_run.completed";
  repo: string;
  sha: string;
  workflow?: number;
  run: number;
  attempt: number;
  conclusion: string;
  occurred: number;
};

export type CISelector = { workflow?: number; run?: number; attempt?: number; historyHours?: number };

export type TaskSubscription = CISelector & {
  id: string; repo: string; sha: string; expires: number;
  status: "active" | "revoked" | "consumed" | "expired" | "conflict";
};

export type RouterEventRecord = GithubCIEvent & {
  path: "filter" | "fast" | "slow";
  proactive?: { session: string; task: string | null; run: number | null };
  status: string; reason: string; modelCalled: boolean; runId: number | null;
};
