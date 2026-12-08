export type GithubCIEvent = {
  id: string;
  type: "workflow_run.completed";
  repo: string;
  sha: string;
  run: number;
  attempt: number;
  conclusion: string;
  occurred: number;
};

export type TaskSubscription = {
  id: string; repo: string; sha: string; expires: number;
  status: "active" | "revoked" | "consumed" | "expired";
};

export type RouterEventRecord = GithubCIEvent & {
  path: "filter" | "fast" | "slow";
  status: string; reason: string; modelCalled: boolean; runId: number | null;
};
