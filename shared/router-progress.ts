import type { RouterChain } from "./router.ts";
import type { Run } from "./types.ts";

export type TaskStatus = "queued" | "claimed" | "approval" | "continuing" | "retry" | "stopping" |
  "review" | "done" | "failed" | "cancelled" | "unknown" | "nothing" | "paused" | "unmatched";

export const taskLabels: Record<TaskStatus, string> = {
  queued: "排队中", claimed: "执行中", approval: "等待审批", continuing: "等待审批续办", retry: "等待重试",
  stopping: "正在停止", review: "需人工核对", done: "已完成", failed: "执行失败", cancelled: "已停止",
  unknown: "状态未知", nothing: "无需处理", paused: "规则已暂停", unmatched: "事件未匹配规则",
};

export const runStatus = (run: Pick<Run, "state" | "stopping" | "attempts">) => run.state === "claimed" && run.stopping ? "stopping" :
  run.state === "queued" && run.attempts > 0 ? "retry" : run.state;

export function stageStatus(run: Pick<Run, "state" | "stopping" | "attempts" | "summary">) {
  if (run.state === "cancelled" && /^连续 \d+ 次没跑成/.test(run.summary ?? "")) return "failed";
  return runStatus(run);
}

export function taskProgress(chain: RouterChain) {
  if (chain.current) {
    const { status, run, waiting } = chain.current;
    const finished = ["done", "nothing", "cancelled", "failed"].includes(status);
    const tone = status === "done" || status === "nothing" ? "green" : status === "failed" ? "red" :
      status === "claimed" ? "blue" : ["cancelled", "queued"].includes(status) ? "neutral" : "amber";
    const label = status === "cancelled" ? "已取消" : taskLabels[status];
    return { status, label, tone, finished, leaf: [{ run, approvals: waiting }], waiting };
  }
  const states = chain.runs.map(({ run }) => stageStatus(run));
  const cards = chain.runs.flatMap(({ approvals }) => approvals);
  const waiting = cards.filter(({ state }) => state === "open");
  const unresolved = cards.some(({ answerEvent, runs }) => answerEvent !== null && !runs.length);
  const leaf = chain.runs.filter(({ approvals, continuations }) => !continuations?.length && approvals.every(({ runs }) => !runs.length));
  // Only completed branches with no unfinished handoff can supply an overall result.
  const result = (status: TaskStatus, label: string, tone: string, finished = false) => ({ status, label, tone, finished, leaf, waiting });
  const followup = chain.runs.length > 1;
  if (!states.length) return result("unknown", "执行链路待核对", "amber");
  if (states.includes("unknown")) return result("unknown", "状态未知", "amber");
  if (states.includes("stopping")) return result("stopping", "正在停止", "amber");
  if (waiting.length) return result("approval", "等待审批", "amber");
  if (cards.some(({ unverified }) => unverified)) return result("unknown", "执行链路待核对", "amber");
  if (unresolved) return result("continuing", "等待后续任务 · 关联待核对", "amber");
  if (chain.incomplete) return result("unknown", "执行链路待核对", "amber");
  if (states.includes("claimed")) return result("claimed", followup ? "审批后继续执行" : "执行中", "blue");
  if (states.includes("retry")) return result("retry", "等待重试", "amber");
  if (states.includes("queued")) return result("queued", followup ? "审批已处理 · 等待后续任务" : "排队中", "neutral");
  const terminal = leaf.map(({ run }) => stageStatus(run));
  if (chain.stopped) return result("cancelled", "已取消", "neutral", true);
  if (terminal.includes("failed")) return result("failed", "执行失败", "red", true);
  if (leaf.some(({ run }) => run.state === "cancelled" && run.summary.startsWith("需人工核对：")))
    return result("review", "需人工核对", "amber");
  if (terminal.includes("cancelled") || leaf.some(({ approvals }) => approvals.some(({ state, answerEvent }) => state === "closed" && !answerEvent)))
    return result("cancelled", "已取消", "neutral", true);
  if (terminal.length && terminal.every((state) => state === "done" || state === "nothing"))
    return terminal.every((state) => state === "nothing") ? result("nothing", "无需处理", "green", true) : result("done", "已完成", "green", true);
  return result("unknown", "状态未知", "amber");
}

// Hub supplies the live rows and effective stage independently of paged history.
export function projectedProgress(task: {
  active: Pick<Run, "state" | "stopping" | "attempts">[];
  stage: Pick<Run, "state" | "stopping" | "attempts" | "summary">;
  approvals: unknown[]; waiting: boolean; stopped: boolean;
}): TaskStatus {
  const { active, stage, approvals, waiting, stopped } = task;
  if (active.some(({ state }) => state === "unknown")) return "unknown";
  const states = active.map(runStatus);
  if (states.includes("stopping")) return "stopping";
  if (approvals.length) return "approval";
  if (states.includes("claimed")) return "claimed";
  if (states.includes("retry")) return "retry";
  if (states.includes("queued")) return "queued";
  if (stopped) return "cancelled";
  if (stage.state === "cancelled" && stage.summary?.startsWith("需人工核对：")) return "review";
  if (waiting) return "continuing";
  return stageStatus(stage);
}
