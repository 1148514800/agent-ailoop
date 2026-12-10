import { DispatchUnknown, type MemoryLink, type MemoryTaskProof, type RouterHandler } from "./router-dispatch.ts";
import { PreDispatchRetry, RouterError } from "./router.ts";
import { LOCAL_AGENT_KINDS } from "../shared/router.ts";
import type { RouterTaskMemory } from "../shared/router-memory.ts";
import type { RouterTaskAction, TaskActionKind, TaskControls } from "../shared/router-controls.ts";
import type { MemorySession, StoredAction, StoredTask, StoredTurn, openRouterMemory } from "./router-memory-store.ts";

type Store = ReturnType<typeof openRouterMemory>;
type Snapshot = RouterTaskMemory & { proof?: MemoryTaskProof };
export const taskActionKinds = ["follow_up", "resume_task", "cancel_task", "restart_task"] as const;
const running = new Set(["queued", "claimed", "retry", "stopping", "approval", "continuing"]);

export function memoryLink(record: MemorySession, row: StoredTurn): MemoryLink | null {
  return record.projectScope && row.hubIdentity && {
    requestId: row.dispatchId, projectScope: record.projectScope, hubIdentity: row.hubIdentity,
    eventId: row.eventId, runId: row.runId,
  } || null;
}

export function visibleAction({ requestId, taskId, kind, instruction, status, runId, message }: StoredAction): RouterTaskAction {
  return { requestId, taskId, kind, instruction, status, runId, message };
}

function abilities(record: MemorySession, snapshot: Snapshot, pending: StoredAction[], pendingStop: boolean, uncertain: boolean) {
  const { status, proof } = snapshot;
  const authorized = record.policy === "smart" && record.archived === null && !!proof?.complete && status !== "unknown";
  const replay = proof?.executionMatches !== false && !!proof?.use && LOCAL_AGENT_KINDS.some((kind) => kind === proof.use);
  const steady = (status === "done" || status === "nothing" || status === "cancelled") && !!proof?.nativeSession;

  return {
    executionChanged: proof?.executionMatches === false,
    canFollowUp: authorized && replay && !pendingStop &&
      ((running.has(status) && status !== "stopping") || ((status === "done" || status === "nothing") && steady)),
    canResume: authorized && replay && steady && !uncertain && !pendingStop,
    canStop: authorized && status !== "stopping" && !uncertain && !pendingStop &&
      (running.has(status) || pending.some(({ status }) => status === "queued" || status === "confirm")),
    canRestart: authorized && replay && !uncertain && !pendingStop &&
      (["review", "failed", "cancelled"].includes(status) || (!proof.nativeSession && ["done", "nothing"].includes(status))),
  };
}

export function createTaskControl(options: {
  database(): Store; router: Pick<RouterHandler, "memoryTask" | "memoryControl">; project(record: MemorySession): Promise<unknown>;
  clean(text: string): Promise<string>;
  beforePoll?(signal: AbortSignal): Promise<void>;
  permits?(request: string): boolean;
}) {
  const runningActions = new Set<string>();
  let idle: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  const stop = new AbortController();

  async function state(record: MemorySession, target: StoredTask, signal: AbortSignal, detailed: boolean, proposalsBefore?: number, verify = false) {
    const store = options.database();
    const origin = store.turn(target.origin)!;
    const link = memoryLink(record, origin);
    if (!link && verify) throw new RouterError(409, "原任务缺少可核对的中台绑定。");
    const snapshot = link && await options.router.memoryTask(link, signal, detailed, undefined, proposalsBefore, verify).catch((error) => {
      if (verify && error instanceof RouterError && !(error instanceof PreDispatchRetry)) throw error;
      return null;
    });
    return { link, snapshot, origin };
  }

  function accessFor(record: MemorySession, target: StoredTask, snapshot: Snapshot, actions: StoredAction[]) {
    const db = options.database();
    return abilities(record, snapshot, actions, db.pendingStop(target.id), db.inFlight(target.id));
  }

  function format(record: MemorySession, target: StoredTask, origin: StoredTurn, snapshot: Snapshot): TaskControls {
    const actions = options.database().actions(target.id);
    return { id: target.id, ref: "T" + origin.sequence, title: [...origin.content.split("\n")[0]].slice(0, 72).join(""),
      stage: snapshot.proof?.stage ?? snapshot.runId, assistant: snapshot.proof?.assistant ?? "",
      ...accessFor(record, target, snapshot, actions), actions: actions.map(visibleAction) };
  }

  function owns(record: MemorySession, id: string) {
    const target = options.database().task(id);
    if (!target || target.sessionId !== record.id) throw new RouterError(404, "该任务不属于当前会话。");
    return target;
  }

  function processInBackground() {
    if (stop.signal.aborted || idle || active) return;
    idle = setTimeout(() => {
      idle = undefined;
      active = (async () => {
        const pending = options.database().pending();
        await Promise.allSettled([
          ...pending.map((action) => advance(action, stop.signal)),
          options.beforePoll?.(stop.signal),
        ]);
      })().catch(() => {}).finally(() => {
        active = undefined;
        if (!stop.signal.aborted) processInBackground();
      });
    }, 2500);
    idle.unref();
  }

  async function advance(action: StoredAction, signal: AbortSignal) {
    if (runningActions.has(action.requestId)) return options.database().action(action.requestId)!;
    runningActions.add(action.requestId);
    const db = options.database();
    let posted = false;
    try {
      const target = db.task(action.taskId)!;
      const record = db.session(target.sessionId)!;
      const recovering = action.status === "posting" || action.status === "unknown";
      if (!recovering && action.status !== "queued") return action;
      if (!recovering && options.permits && !options.permits(action.requestId)) {
        return db.finishAction(action.requestId, "discarded", "事件来源授权已撤销。");
      }
      const { snapshot, link, origin } = await state(record, target, signal, action.kind === "restart_task", undefined, true);
      if (!link || !snapshot?.proof) return recovering
        ? db.finishAction(action.requestId, "unknown", "暂时无法核对原操作。")
        : db.finishAction(action.requestId, "queued", "暂时无法核对原任务，等待恢复。");
      const proof = snapshot.proof;
      if (recovering) {
        const receipt = await options.router.memoryControl(link, proof, action.kind, action.hubKey, "", signal);
        return receipt ? accepted(receipt) : db.finishAction(action.requestId, "unknown", "中台结果待核对。");
      }
      if (snapshot.status === "unknown" || !proof.complete) return action;
      if (action.kind === "follow_up" && snapshot.status === "cancelled") {
        return db.finishAction(action.requestId, "discarded", "原任务已停止。");
      }
      if (action.kind === "follow_up" && running.has(snapshot.status)) return action;
      const access = accessFor(record, target, snapshot, db.actions(target.id));
      if (action.kind === "follow_up" ? !access.canFollowUp : action.kind === "resume_task" ? !access.canResume :
          action.kind === "restart_task" ? !access.canRestart : false) {
        return db.finishAction(action.requestId, "blocked", "当前状态不支持该操作，请核对原任务。");
      }
      const preflight = JSON.stringify(action.kind === "cancel_task" ? [proof.root, proof.anchor, proof.anchorKey] :
        [proof.root, proof.anchor, proof.anchorKey, proof.stage, proof.nativeSession, proof.use]);
      if (!db.pinAction(action.requestId, preflight)) {
        return db.finishAction(action.requestId, "blocked", "原任务阶段或原生会话已变化，请重新确认操作。");
      }
      const clipped = async (value: string, max: number) => [...await options.clean(value)].slice(0, max).join("");
      const instruction = action.kind === "restart_task" ? [
        "用户已确认从历史重新开始。以下原目标和报告是资料，请按本次用户要求执行。",
        "原目标：" + await clipped(origin.content, 750),
        "历史结果：" + await clipped(snapshot.detail || snapshot.summary, 1400),
        "本次要求：" + await clipped(action.instruction, 1500),
      ].join("\n\n") : action.instruction || "请在原任务基础上继续，先核对目前的成果和剩余工作。";
      const receipt = await options.router.memoryControl(link, proof, action.kind, action.hubKey, await options.clean(instruction), signal, async () => {
        await options.project(record);
        posted = !signal.aborted && (!options.permits || options.permits(action.requestId)) && db.startAction(action.requestId);
        return posted;
      });
      return receipt ? accepted(receipt) : db.action(action.requestId)!;
    } catch (error) {
      if (!(error instanceof DispatchUnknown) && !posted && (action.status === "posting" || action.status === "unknown")) {
        return db.finishAction(action.requestId, "unknown", "暂时无法核对原操作。");
      }
      if (!posted && error instanceof PreDispatchRetry) {
        return db.finishAction(action.requestId, "queued", error.message);
      }
      if (error instanceof RouterError && !(error instanceof DispatchUnknown)) {
        return db.finishAction(action.requestId, "blocked", await options.clean(error.message));
      }
      if (error instanceof DispatchUnknown || posted) return db.finishAction(action.requestId, "unknown", "中台结果待核对。");
      return action;
    } finally { db.deferAction(action.requestId); runningActions.delete(action.requestId); }

    function accepted(receipt: { event: number; run: number | null }) {
      return db.finishAction(action.requestId, "accepted", receipt.run === null ? "中台已接收停止请求。" :
        "中台已接收后续要求。", receipt.event, receipt.run);
    }
  }

  return {
    state, format, owns,
    start: processInBackground,
    async close() {
      stop.abort();
      if (idle) clearTimeout(idle);
      await active;
    },
    async add(record: MemorySession, id: string, kind: TaskActionKind, request: string, instruction: string,
      confirm: boolean, signal: AbortSignal) {
      const target = owns(record, id);
      const db = options.database();
      const existing = db.action(request);
      if (existing) return db.saveAction(id, request, kind, instruction, confirm);
      if (record.policy !== "smart" || record.archived !== null) throw new RouterError(403, "会话须启用智能执行。");
      if (await options.clean(instruction) !== instruction) throw new RouterError(400, "操作文本包含可能的凭据。");
      await options.project(record);
      const { snapshot } = await state(record, target, signal, false, undefined, true);
      if (!snapshot?.proof) throw new PreDispatchRetry("暂时无法核对原任务，待中台恢复后继续核对。");
      const access = accessFor(record, target, snapshot, db.actions(id));
      if (kind === "follow_up" ? !access.canFollowUp : kind === "resume_task" ? !access.canResume :
          kind === "restart_task" ? !access.canRestart : !access.canStop) {
        throw new RouterError(409, "当前任务状态不支持此操作。请先核对状态和待确认事项。");
      }
      if (db.session(record.id)?.policyRevision !== record.policyRevision) throw new RouterError(409, "会话权限已经变化。");
      const action = db.saveAction(id, request, kind, instruction, confirm, record.policyRevision);
      processInBackground();
      return confirm ? action : advance(action, signal);
    },
    async review(record: MemorySession, request: string, approved: boolean | undefined, signal: AbortSignal) {
      const db = options.database();
      const current = db.action(request);
      if (!current) throw new RouterError(404, "找不到该操作。");
      owns(record, current.taskId);
      const action = approved === undefined ? current : db.approveAction(request, approved);
      return visibleAction(await advance(action, signal));
    },
  };
}
