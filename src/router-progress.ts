import type { RouterChain } from "../shared/router.ts";
import type { Run } from "../shared/types.ts";
import { runLabels, runStatus } from "./data.ts";
import { stageStatus, taskProgress as sharedTaskProgress } from "../shared/router-progress.ts";
export { stageStatus };

export const stageLabel = (run: Run) => stageStatus(run) === "failed" ? "执行失败" :
  run.state === "cancelled" ? (run.summary.startsWith("需人工核对：") ? "需人工核对" : "已取消") : (runLabels[runStatus(run)] ?? runLabels.unknown)[0];

const simpleLabels: Record<string, string> = {
  "执行链路待核对": "暂时无法确认执行状态",
  "状态未知": "暂时无法确认执行状态",
  "等待审批": "等待你确认",
  "等待后续任务 · 关联待核对": "确认已提交，正在等待继续",
  "审批后继续执行": "正在继续处理",
  "执行中": "正在处理",
  "等待重试": "遇到问题，等待重试",
  "审批已处理 · 等待后续任务": "确认已提交，正在等待继续",
  "排队中": "等待执行",
  "执行失败": "任务执行失败",
  "已取消": "任务已停止",
  "已完成": "任务已完成",
};

export function taskProgress(chain: RouterChain, simple = false) {
  const progress = sharedTaskProgress(chain);
  return { ...progress, label: simple ? simpleLabels[progress.label] ?? progress.label : progress.label };
}
