import { safePrefix } from "./router-stream.ts";
import { matchPauseEvidence } from "./watchdog.ts";
import type { PauseEvidence } from "../shared/watchdog.ts";
import { createProactive, proactivePlan } from "./router-proactive.ts";
import { classifyGlobal, globalRecall, planData, recallRows, selectGlobalPlan, statusLine, taskPage, taskView, visibleOperation } from "./router-global.ts";
import { memoryDates } from "./router-memory-search.ts";
import type { Grant, StoredProjectPolicy } from "./router-global-store.ts";
import type { GlobalOperationInput, MemorySource, ProjectPolicy } from "../shared/router-global.ts";
import { consumeRouterFacts } from "./router-facts.ts";
import { createRouterEvents, parseEventRoutes } from "./router-events.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { RouterConversationPage, RouterTaskMemory, RouterTurn } from "../shared/router-memory.ts";
import { ROUTER_MESSAGE_LIMIT } from "../shared/router.ts";
import type { ExecuteDecision, RouterProject } from "../shared/router.ts";
import { hubSecrets, type Hub } from "./hub.ts";
import { buildRouterContext, cleanMemory, mentionedRuns, mentionedTasks, redactData, relevantTasks } from "./router-context.ts";
import { createTaskControl, memoryLink, taskActionKinds, visibleAction } from "./router-task-control.ts";
import type { TaskActionKind } from "../shared/router-controls.ts";
import { openRouterMemory } from "./router-memory-store.ts";
import type { MemorySession, StoredTurn } from "./router-memory-store.ts";
import { DispatchUnknown, type RouterHandler } from "./router-dispatch.ts";
import { taskLabels } from "../shared/router-progress.ts";
import { classify, PreDispatchRetry, RouterError } from "./router.ts";
import type { RouterModelConfig } from "./router.ts";
import { CODEX_AUTO_PROOF, isPlanChoice, requestsCodex } from "./execution-plans.ts";
import { validProject } from "./router-rule-config.ts";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const exactTask = /^(查询|查看|补充|继续|停止)\s*(T[1-9]\d*|Run\s*#?\s*[1-9]\d*)(?:\s*[：:]\s*([\s\S]+))?$/i;
const MAX = Number.MAX_SAFE_INTEGER;
type Prepared = { autoTier?: RouterTurn["autoTier"]; execution: ExecuteDecision; executionProfile?: string; proposal?: string; policyRevision?: number; planProof?: string; configuration?: string };
const requestId = (value: unknown) => {
  if (typeof value !== "string" || !UUID.test(value)) throw new RouterError(400, "请求编号无效。");
  return value;
};
const requireFields = (body: Record<string, unknown>, ...fields: string[]) => {
  if (Object.keys(body).some((key) => !fields.includes(key))) throw new RouterError(400, "会话参数无效。");
};
const publicTurn = ({ sequence, requestId, content, answer, status, created, eventId, runId, lease, allowExecution }: StoredTurn): RouterTurn =>
  ({ sequence, requestId, content, allowExecution: !!allowExecution, answer: status === "thinking" && lease <= Date.now() ? "上次模型请求中断，可核对后重试。" : answer,
    status: status === "thinking" && lease <= Date.now() ? "error" : status, created, eventId, runId });

export function createRouterMemory(options: {
  home: string; router: RouterHandler; config(): Promise<RouterModelConfig>;
  loadHub(): Promise<Hub>; modelKeys(): Promise<(string | undefined)[]>; model?: typeof classify;
  eventRoutes?: ReturnType<typeof parseEventRoutes>;
  globalModel?: typeof classifyGlobal;
  eventModel?: Parameters<typeof createRouterEvents>[0]["model"];
}) {
  let store: ReturnType<typeof openRouterMemory> | undefined;
  let closing = false;
  const db = () => {
    if (closing) throw new RouterError(503, "控制台正在关闭。");
    try { return store ??= openRouterMemory(options.home); }
    catch { throw new RouterError(503, "无法打开会话数据库，请检查本机数据目录及权限。"); }
  };
  const active = new Set<Promise<unknown>>();
  const facts = consumeRouterFacts(options.loadHub, () => db().facts);
  const routes = options.eventRoutes ?? parseEventRoutes(process.env.AUTOLOOP_EVENT_ROUTES);
  function eventKeys() {
    return [...[...routes.values()].map(({ secret }) => secret),
      ...(store || existsSync(join(options.home, "router-memory", "router-memory.sqlite")) ? db().events.sourceSecrets() : [])];
  }
  async function secrets(hub?: Hub) {
    return hubSecrets(hub ?? await options.loadHub().catch(() => null), [...await options.modelKeys(), ...eventKeys()]);
  }
  const session = (id: string) => {
    const record = db().session(id);
    if (!record) throw new RouterError(404, "找不到该会话。");
    return record;
  };
  const project = async (record: ReturnType<typeof session>) => {
    if (!record.projectId || !record.projectScope || !record.directoryIdentity) throw new RouterError(409, "发起任务需要先绑定项目。");
    if (await options.router.memoryProject(record.projectId, record.projectScope) !== record.directoryIdentity) {
      throw new RouterError(409, "项目目录身份已变更。请新建会话选择项目。");
    }
    return { projectId: record.projectId, projectScope: record.projectScope };
  };
  let coordinatorAt: number | null = null;
  let proactiveAt: number | null = null;
  let proactiveTick: Promise<void> | undefined;
  const control = createTaskControl({ database: db, router: options.router, project,
    clean: async (value) => cleanMemory(value, await secrets()), beforePoll: async (signal) => {
      facts.current();
      proactiveTick ??= proactive.tick(signal).then(() => { proactiveAt = Date.now(); }).catch(() => {}).finally(() => { proactiveTick = undefined; });
      await Promise.allSettled([events.advance(signal), ...db().global.pending().map((id) => globalOperation(id, signal))]);
      coordinatorAt = Date.now();
    },
    permits: (request) => events.permits(request) });
  const events = createRouterEvents({ db, control, project, config: options.config,
    routes, model: options.eventModel, secrets });
  const proactive = createProactive({ db, router: options.router, events, secrets, config: options.config, hub: facts.current });
  const task = (record: ReturnType<typeof session>, row: StoredTurn, signal: AbortSignal, detailed: boolean, before?: number) => {
    const link = memoryLink(record, row);
    return link ? options.router.memoryTask(link, signal, detailed, before).catch(() => null) : Promise.resolve(null);
  };
  const publicSession = ({ directoryIdentity: _identity, policyRevision: _revision, ...record }: MemorySession) => {
    const global = db().global.scope(record.id);
    return { ...record, ...(global && { global }) };
  };
  const renderTurn = (entry: StoredTurn): RouterTurn => {
    const action = db().action(entry.requestId);
    const relation = db().events.related(entry.requestId);
    const sources = db().global.sources(entry.requestId);
    const operations = db().global.operations(entry.requestId).map((op) => visibleOperation(db(), op));
    const prepared = entry.decision ? JSON.parse(entry.decision) as Prepared : null;
    const tier = prepared?.autoTier;
    return { ...publicTurn(entry),
      ...(prepared?.planProof?.startsWith(CODEX_AUTO_PROOF) && { requestedAgent: "codex" }),
      ...(tier === "fast" || tier === "strong" ? { autoTier: tier } : {}), ...(action && { action: visibleAction(action) }), ...relation, ...db().messageProfile(entry.requestId), ...(operations.length && { operations }), ...(sources.length && { sources }) };
  };
  const answerTask = async (record: ReturnType<typeof session>, row: StoredTurn | undefined, signal: AbortSignal) => {
    const result = row && await task(record, row, signal, true);
    return result ? cleanMemory(formatTask(result), await secrets()) : "目前无法核对该任务的真实状态或结果。请检查中台连接和历史记录。";
  };
  const explicitTask = (record: ReturnType<typeof session>, ref: string, before: number) =>
    ref.startsWith("T") ? db().byRef(record.id, Number(ref.slice(1)), before) : db().byRun(record.id, Number(ref), before);

  async function fastPath(record: ReturnType<typeof session>, row: StoredTurn, signal: AbortSignal) {
    const explicit = exactTask.exec(row.content);
    if (!explicit) return undefined;
    const verb = explicit[1];
    const ref = explicit[2].toUpperCase().replace(/^RUN\s*#?\s*/, "");
    const target = explicitTask(record, ref, row.sequence);
    if (!target) return "没有找到属于本会话的任务。请核对任务卡片中的编号。";
    if (verb === "查询" || verb === "查看") return answerTask(record, target, signal);
    const kind = verb === "停止" ? "cancel_task" : verb === "继续" ? "resume_task" : "follow_up";
    const instruction = explicit[3]?.trim() ?? "";
    if (kind === "follow_up" && !instruction) return "请写明要补充的要求。";
    await control.add(record, target.requestId, kind, row.requestId, instruction, false, signal);
    return "已关联原任务 T" + target.sequence + "。";
  }

  const dispatching = new Set<string>();
  async function settle(record: ReturnType<typeof session>, row: StoredTurn, signal: AbortSignal, approved = false) {
    const database = db();
    const prepared = ["ready", "blocked", "cancelled"].includes(row.status) && row.decision
      ? JSON.parse(row.decision) as Prepared : null;
    if ((prepared?.proposal || row.status !== "ready") && prepared && !approved) return row;
    if (prepared && !dispatching.has(row.requestId)) {
      dispatching.add(row.requestId);
      let posted = false;
      let accepted = false;
      try {
        const authorize = async () => {
          const coordinated = database.global.get(row.requestId);
          if (coordinated && (!database.global.authorized(coordinated) || !proactive.permits(row.requestId))) {
            throw new RouterError(403, "全局会话执行授权已变更。");
          }
          const live = database.session(record.id);
          if (!live || live.archived !== null || live.policy !== "smart" || live.policyRevision !== prepared.policyRevision) {
            throw new RouterError(403, "会话执行授权已变更，请重新发起任务。");
          }
          await project(record);
          return live;
        };
        await authorize();
        const result = await options.router.memorySubmit(
          { ...await project(record), requestId: row.dispatchId, message: prepared.proposal ?? row.content, executionProfile: prepared.executionProfile ?? "auto" },
          signal, prepared.execution, row.hubIdentity!, async () => { await authorize(); }, () => {
            const live = database.session(record.id);
            if (live?.policyRevision !== prepared.policyRevision || live?.policy !== "smart" || live.archived !== null) {
              throw new RouterError(403, "会话执行授权已变更，请重新发起任务。");
            }
            const coordinated = database.global.get(row.requestId);
            if (coordinated && (!database.global.authorized(coordinated) || !proactive.permits(row.requestId))) throw new RouterError(403, "全局会话执行授权已变更。");
            if (!database.startDispatch(row.requestId, prepared.policyRevision)) throw new DispatchUnknown();
            posted = true;
          }, prepared.planProof, prepared.configuration ? {
            version: prepared.configuration, directory: database.proactive.activity(row.requestId)?.automatic === 1 ? record.directoryIdentity! : undefined,
          } : undefined,
        );
        if (result.action !== "execute") throw new Error("Unexpected Router decision");
        accepted = true;
        facts.start();
        control.start();
        return database.complete(row.requestId, result.eventId, result.run?.id ?? null, null);
      } catch (error) {
        if (!(error instanceof DispatchUnknown) && !accepted && (!posted || error instanceof RouterError)) {
          const cancelled = !posted && (signal.aborted || error instanceof RouterError && error.status === 408);
          if (!posted && database.global.get(row.requestId) && (cancelled || error instanceof PreDispatchRetry || !(error instanceof RouterError))) {
            database.global.defer(row.requestId, "提交前连接中断，仍获授权时会自动继续。");
            return database.turn(row.requestId)!;
          }
          const message = cancelled ? "提交前已取消，可重试原请求。" : error instanceof RouterError
            ? cleanMemory(error.message, await secrets()) : "任务未提交，可核对配置后重试原请求。";
          return database.rejectDispatch(row.requestId, cancelled ? "cancelled" : "blocked", message);
        }
      } finally { dispatching.delete(row.requestId); }
    }
    const current = database.turn(row.requestId)!;
    if (current.status !== "checking" && current.status !== "unknown") return current;
    const confirmed = await task(record, current, signal, false);
    if (confirmed) { facts.start(); control.start(); }
    return confirmed
      ? database.complete(row.requestId, confirmed.eventId, confirmed.runId, null)
      : database.complete(row.requestId, null, null, "中台尚未确认提交结果。可再次核对原请求。");
  }

  async function message(record: ReturnType<typeof session>, body: Record<string, unknown>, signal: AbortSignal, preview?: (text: string) => void) {
    requireFields(body, "requestId", "content", "allowExecution", "executionProfile", "executionRevision", "targetProject");
    const id = requestId(body.requestId);
    if (typeof body.content !== "string" || !body.content.trim() || !body.content.isWellFormed() ||
        [...body.content].length > ROUTER_MESSAGE_LIMIT || (body.allowExecution !== undefined && typeof body.allowExecution !== "boolean")) {
      throw new RouterError(400, "请输入 1 到 4000 字的消息。");
    }
    const database = db();
    const isGlobal = !!database.global.scope(record.id);
    if (isGlobal && database.global.isUnified(record.id)) {
      const state = await unifiedState(signal);
      if (database.global.syncUnified(record.id, state.bindings)) {
        record = session(record.id);
      }
    }
    const targetProject = body.targetProject === undefined ? undefined : (() => {
      if (!isGlobal) throw new RouterError(400, "只有全局会话可临时指定项目。");
      if (!validProject(body.targetProject)) throw new RouterError(400, "指定的项目编号无效。");
      if (!database.global.scope(record.id)?.projects.includes(body.targetProject)) {
        throw new RouterError(403, "指定的项目不在当前可见范围内。");
      }
      return body.targetProject;
    })();
    const allowed = record.policy === "smart";
    const original = body.content.trim();
    const privateValues = await secrets();
    const content = cleanMemory(original, privateValues);
    if (content !== original) throw new RouterError(400, "消息包含可能的凭据，请移除后重试。");
    const related = /^请发起独立新任务，关联任务 (T[1-9]\d*)。新的执行目标：([\s\S]*)$/u.exec(content);
    const originalTask = related && !isGlobal ? explicitTask(record, related[1], MAX) : undefined;
    if (related && ((!isGlobal && !originalTask?.runId) || !related[2].trim())) {
      throw new RouterError(400, "请核对本会话关联的原任务并填写新的执行目标。");
    }
    const profile = body.executionProfile ?? "auto";
    const revision = body.executionRevision;
    if (body.executionProfile === null || !(profile === "auto" || profile === "default" || profile === "fast" || profile === "strong" || isPlanChoice(profile)) ||
        (revision !== undefined && (profile === "auto" || typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)))) {
      throw new RouterError(400, "会话执行方案无效。");
    }
    const selectedProfile = profile;
    const previous = database.turn(id);
    const previousChoice = previous && (database.messageProfile(id) ?? database.events.related(id));
    const previousRevision = previousChoice && "executionRevision" in previousChoice && previousChoice.executionRevision ? previousChoice.executionRevision : undefined;
    const previousTarget = previousChoice && "targetProject" in previousChoice ? previousChoice.targetProject : undefined;
    const same = previous?.sessionId === record.id && previous.content === content &&
      (previousChoice?.executionProfile ?? "auto") === selectedProfile &&
      previousRevision === revision && previousTarget === targetProject;
    if (previous && !same) throw new RouterError(409, "请求编号已用于其他消息或执行方案。");
    // Older linked-task requests did not carry a revision. New manual choices are pinned through approval and retry.
    const selection = typeof revision === "string" ? { profile, revision }
      : isGlobal && (selectedProfile === "fast" || selectedProfile === "strong") ? { profile, revision: "" } : undefined;
    if (!previous && selectedProfile !== "auto") {
      if (isGlobal) {
        if (targetProject) {
          if (!allowed || !database.global.scope(record.id)?.execution.includes(targetProject)) {
            throw new RouterError(403, "所选项目尚未开启全局执行授权。");
          }
          if (typeof revision !== "string") throw new RouterError(400, "请重新选择执行方案。");
          const candidate = (await options.router.projects(signal)).projects.find(item => item.id === targetProject && item.scope && !item.error);
          if (!candidate?.executionRevisions?.[profile] || candidate.executionRevisions[profile] !== revision ||
              candidate.plans?.some(plan => "plan:" + plan.id === profile && plan.proactiveOnly)) {
            throw new RouterError(409, "所选方案已变化或不适用于当前项目，请刷新后重新选择。");
          }
        } else if (selectedProfile !== "fast" && selectedProfile !== "strong") {
          throw new RouterError(400, "手动指定具体方案时请先选择目标项目。");
        }
      } else {
        if (!allowed || !record.projectId) throw new RouterError(403, "请先为项目会话开启智能执行。");
        if (!selection && (!related || profile === "fast" || profile === "strong")) throw new RouterError(400, "请重新选择执行方案。");
        const candidate = (await options.router.projects(signal)).projects.find(item => item.id === record.projectId && item.scope === record.projectScope);
        if (!candidate?.executionRevisions?.[profile] || (selection && candidate.executionRevisions[profile] !== revision) ||
            candidate.plans?.some(plan => "plan:" + plan.id === profile && plan.proactiveOnly)) {
          throw new RouterError(409, "所选方案已变化或不适用于当前项目，请刷新后重新选择。");
        }
      }
    }
    const digest = previous?.digest ?? createHash("sha256").update(
      targetProject ? JSON.stringify([content, targetProject, profile, revision ?? ""]) :
      selection ? JSON.stringify([content, profile, revision ?? ""]) :
      related ? JSON.stringify([content, profile]) : content).digest("hex");
    let { entry, claimed } = database.begin(record.id, id, digest, content, allowed, selection, targetProject);
    if (originalTask) database.events.relate(id, originalTask.requestId, selectedProfile);
    if (claimed) {
      try {
        const global = database.global.scope(record.id);
        if (global) return await globalMessage(record, entry, global.projects, signal, privateValues,
          { targetProject, profile: selectedProfile, revision, related: related ? Number(related[1].slice(1)) : undefined }, preview);
        const constraint = /^(?:保存工作约束[：:]\s*([\s\S]+)|清除工作约束)$/u.exec(content);
        if (constraint) {
          await project(record);
          const live = session(record.id);
          if (live.archived !== null || live.policyRevision !== record.policyRevision) throw new RouterError(409, "会话已变更。");
          database.global.saveConstraint(live.id, constraint[1]?.trim().slice(0, 1000) ?? "");
          return renderTurn(database.decide(id, entry.lease, "done", constraint[1] ? "已保存此项目的工作约束。" : "已清除本会话的工作约束。", null, null));
        }
        const recoveredAction = database.action(id);
        const fast = recoveredAction && database.task(recoveredAction.taskId)?.sessionId === record.id
          ? "已关联原任务。" : await fastPath(record, entry, signal);
        if (fast !== undefined) return renderTurn(database.decide(id, entry.lease, "done", fast, null, null));
        const config = await options.config();
        if (content.includes(config.key)) throw new RouterError(400, "消息包含本机凭据，请移除后重试。");
        privateValues.push(config.key);
        const previous = database.page(record.id, entry.sequence, 12).reverse();
        const candidates = database.linked(record.id, entry.sequence);
        const runRefs = mentionedRuns(content);
        const taskRefs = mentionedTasks(content);
        const explicit = [
          ...taskRefs.map((ref) => database.byRef(record.id, ref, entry.sequence)),
          ...runRefs.map((ref) => database.byRun(record.id, ref, entry.sequence)),
        ].filter((turn): turn is StoredTurn => !!turn);
        const mentioned = new Set(explicit.map(({ requestId }) => requestId));
        const ranked = [...new Map([...explicit, ...relevantTasks(content, candidates, candidates.length)]
          .map((turn) => [turn.requestId, turn])).values()];
        const snapshots = await Promise.all(ranked.slice(0, 12).map(async (turn) => ({ turn, snapshot: await task(record, turn, signal, false) })));
        const priority = (item: typeof snapshots[number]) => mentioned.has(item.turn.requestId) ? 2 :
          ["claimed", "queued", "stopping", "approval", "continuing", "retry"].includes(item.snapshot?.status ?? "") ? 1 : 0;
        const selected = snapshots.sort((a, b) => priority(b) - priority(a)).slice(0, 5);
        const linked = selected.map(({ turn }) => turn);
        const tasks = selected.map(({ turn, snapshot }) => {
          const target = database.task(turn.requestId);
          return { turn, task: snapshot && target ? { ...snapshot, control: control.format(record, target, turn, snapshot) } : snapshot };
        });
        privateValues.push(...eventKeys());
        if (cleanMemory(content, privateValues) !== content) throw new RouterError(400, "消息包含可能的凭据，请移除后重试。");
        const history = record.projectId && record.projectScope && record.directoryIdentity ?
          recallRows(database, [record.projectId], record.id, content, { scope: record.projectScope, identity: record.directoryIdentity }) : [];
        const constraints = record.projectId && record.projectScope && record.directoryIdentity ?
          database.global.constraints([{ id: record.projectId, scope: record.projectScope, identity: record.directoryIdentity }]) : [];
        const context = buildRouterContext({ turns: previous, tasks, history, constraints, secrets: privateValues, model: config.model, allowExecution: allowed && !!record.projectId });
        let sent = "", lastPreview = -Infinity;
        if (preview) context.preview = (answer) => {
          if (signal.aborted || performance.now() - lastPreview < 32) return;
          const safe = safePrefix(answer, [...privateValues, ...eventKeys()]);
          if (safe.length <= sent.length || !safe.isWellFormed()) return;
          const current = session(record.id);
          if (current.archived !== null || current.policyRevision !== record.policyRevision) return;
          sent = safe;
          lastPreview = performance.now();
          preview(safe);
        };
        const decision = await (options.model ?? classify)(config, content, signal, fetch, undefined, [], true, context);
        signal.throwIfAborted();
        privateValues.push(...eventKeys());
        let answer: string | null = null;
        let stored: Prepared | null = null;
        let identity: string | null = null;
        if (decision.action === "reply" || decision.action === "clarify") answer = cleanMemory(decision.answer, privateValues);
        else if (decision.action === "query_task") {
          const refs = "task_refs" in decision ? decision.task_refs : [decision.task_ref];
          const replies = await Promise.all(refs.map((ref) =>
            answerTask(record, linked.find((turn) => "T" + turn.sequence === ref), signal)));
          answer = replies.join("\n\n");
        } else if (decision.action === "follow_up" || decision.action === "resume_task" || decision.action === "cancel_task") {
          const chosen = linked.find((turn) => "T" + turn.sequence === decision.task_ref);
          const target = tasks.find(({ turn }) => turn === chosen);
          if (!chosen || !target?.task?.control) throw new RouterError(409, "无法核对该任务，请明确任务编号。");
          const otherActive = tasks.filter(({ task }) => task?.control?.canStop).length > 1;
          if ((taskRefs.length || runRefs.length) &&
              (explicit.length !== taskRefs.length + runRefs.length || mentioned.size !== 1 || !mentioned.has(chosen.requestId))) {
            answer = "请核对任务编号。一次只能对本会话的一个明确目标执行操作。";
          } else if (!mentioned.size && otherActive && /(?:那个|这个|它|刚才的任务|上一项)$|(?:把那个|把这个|停掉它|继续它)/u.test(content)) {
            answer = "有多个任务可能符合，请提供任务卡片中的编号，或从卡片上选择操作。";
          } else {
            const instruction = "instruction" in decision ? decision.instruction : "";
            await control.add(record, chosen.requestId, decision.action, id, instruction, true, signal);
            answer = "请确认要对任务 T" + chosen.sequence + " 执行的操作。";
          }
        } else if (decision.action === "execute" && (!allowed || !record.projectId)) {
          answer = "发起新任务需要绑定项目，并启用会话的智能执行。";
        } else if (decision.action === "execute" && linked.length &&
            /^(?:请)?(?:继续|接着|补充|追加|停止|取消|暂停|在上一版|在刚才)/u.test(content)) {
          answer = "这条要求可能属于已有任务。请给出任务卡片上的编号，或明确说明要发起独立任务。";
        } else if (decision.action === "execute") {
          await project(record);
          identity = await options.router.memoryTarget();
          const { task: description, ...execution } = decision;
          if (description && cleanMemory(description, privateValues) !== description) {
            throw new RouterError(400, "任务描述包含可能的凭据，请改写为单条明确任务。");
          }
          const proposal = description && description !== content ? description : undefined;
          // Freeze the resolved version across confirmation and retries without changing the user's "auto" request identity.
          const candidate = (await options.router.projects(signal, false, true)).projects.find(item =>
            item.id === record.projectId && item.scope === record.projectScope && !item.error);
          if (!candidate || !execution.requirements) throw new RouterError(409, "无法核对项目或任务要求，请重新提交。");
          const resolved = selectGlobalPlan(candidate, execution.requirements, selectedProfile, requestsCodex(content));
          if (selection && resolved.planProof !== "manual:" + selection.revision) throw new RouterError(409, "助手或执行参数已变更，请重新选择后提交。");
          stored = { execution, proposal, policyRevision: record.policyRevision, executionProfile: resolved.profile,
            autoTier: resolved.autoTier, planProof: resolved.planProof };
          if (proposal) answer = "请确认是否派发以下任务描述：\n\n" + proposal;
        }
        entry = database.decide(id, entry.lease, stored ? "ready" : "done", answer, stored && JSON.stringify(stored), identity);
      } catch (error) {
        entry = database.decide(id, entry.lease, "error", error instanceof RouterError
          ? cleanMemory(error.message, privateValues) : "暂时无法完成本次会话请求，可重试原消息。", null, null);
      }
    }
    return renderTurn(await settle(record, entry, signal));
  }

  async function projectSelection(value: unknown, signal: AbortSignal) {
    if (!Array.isArray(value) || value.length > 50 || new Set(value).size !== value.length || !value.every(validProject)) {
      throw new RouterError(400, "请选择有效的项目范围。");
    }
    const available = value.length ? (await options.router.projects(signal)).projects : [];
    if (value.some((id) => !available.some((item) => item.id === id && item.scope && !item.error))) {
      throw new RouterError(409, "有项目已移除或当前不可用。");
    }
    return value as string[];
  }

  const readBindings = async (items: Pick<RouterProject, "id" | "scope" | "error">[]) => {
    const verified = await Promise.all(items.map(async ({ id, scope: bound, error }) => {
      if (!bound || error) return null;
      const identity = await options.router.memoryProject(id, bound).catch(() => null);
      return identity ? { id, scope: bound, identity } : null;
    }));
    return verified.filter((item): item is Grant => !!item).sort((a, b) => a.id.localeCompare(b.id));
  };

  async function unifiedState(signal: AbortSignal, inventoryOnly = true) {
    const catalog = (await options.router.projects(signal, inventoryOnly).catch(() => ({ projects: [] }))).projects;
    const bindings = await readBindings(catalog);
    const stored = db().global.projectPolicies();
    const policyMap = new Map(stored.map((item) => [item.projectId, item]));
    const policies: ProjectPolicy[] = catalog.map(({ id }) => {
      const policy = policyMap.get(id);
      const binding = bindings.find((b) => b.id === id);
      const visible = policy ? policy.visible === 1 : true;
      const allowExecution = policy ? policy.allowExecution === 1 : false;
      const executionValid = visible && allowExecution && !!binding && policy?.scope === binding.scope && policy?.identity === binding.identity;
      return { projectId: id, visible, allowExecution, executionValid, description: policy?.description ?? "", updated: policy?.updated ?? 0 };
    });
    return { catalog, bindings, policyMap, policies };
  }

  async function globalMessage(record: MemorySession, row: StoredTurn, projects: string[], signal: AbortSignal, privateValues: string[],
    manual?: { targetProject?: string; profile: string; revision?: string; related?: number }, preview?: (text: string) => void) {
    const database = db();
    const identity = facts.current();
    const finish = (answer: string) => {
      checkScope();
      return renderTurn(database.decide(row.requestId, row.lease, "done", answer, null, null));
    };
    const rememberQuery = (items: { project: string; session: string; ref: string; updated: number }[]) =>
      database.global.remember(row.requestId, record.policyRevision, "query", items.map(({ project, session, ref, updated }) =>
        ({ project, session, ref, at: updated, kind: "task" })));
    const checkScope = () => {
      if (!database.global.scopeMatches(record.id, record.policyRevision)) {
        throw new RouterError(409, "会话授权已变更，请重新提交。");
      }
    };
    checkScope();
    const scope = database.global.scope(record.id)!;
    const catalog = projects.length ? (await options.router.projects(signal, true).catch(() => ({ projects: [] }))).projects
      .filter(({ id }) => projects.includes(id)) : [];
    checkScope();
    const bindings = await readBindings(catalog);
    checkScope();
    const linked = manual?.related ? database.global.explicit(manual.related, projects, bindings) : undefined;
    if (manual?.related !== undefined && (!linked?.run || linked.archived !== null || linked.identity !== await options.router.memoryTarget())) {
      throw new RouterError(409, "原任务绑定或中台已变更，无法关联。");
    }
    const registry = { projects: bindings.map(({ id }) => id), bindings, identity };
    const query = (filters: Partial<Parameters<typeof taskPage>[1]> = {}) =>
      taskPage(database, { ...registry, before: MAX, limit: 12, ...filters }, privateValues);
    const list = (filters: Partial<Parameters<typeof taskPage>[1]> = {}) => {
      const { stats, items, next } = query(filters);
      const heading = `共 ${stats.total} 项 Task，本次显示 ${items.length} 项。${next ? "还有更多记录，可在此会话的全局任务中筛选并翻页。" : ""}`;
      const context = identity ? `可见项目 ${stats.visibleProjects} 个，执行中 ${stats.running} 项，排队或等待执行 ${stats.queued} 项，待审批 ${stats.approval} 项，等待外部事件 ${stats.event} 项，需人工核对 ${stats.review} 项，已完成 ${stats.completed} 项。`
        : "暂时无法核对中台实时状态。";
      rememberQuery(items);
      return finish([heading, context, `状态待核对 ${stats.unverified} 项。事件等待可与执行状态重叠。`, ...items.map(statusLine)].join("\n\n"));
    };
    const command = row.content.replace(/[。？！?！]+$/u, "").trim();
    if (/^(?:(?:查询|查看|列出|看看)(?:所有|全部|全局|各个?)(?:项目的?)?(?:任务|进度|任务进度|任务状态)|(?:所有|全部|各个?)项目的?(?:任务|进度|任务进度|任务状态))$/u.test(command)) return list();
    if (/^(查询|查看)待确认事项$/u.test(command)) return list({ state: "attention" });
    if (/^(?:我)?(?:现在)?有哪[些个]+项目正在开发[，、, ]*哪些任务需要(?:我)?确认$/u.test(command)) {
      if (!identity) return finish("暂时无法核对中台任务状态。");
      const running = query({ state: "running" });
      const attention = query({ state: "attention" });
      rememberQuery([...new Map([...running.items, ...attention.items].map((item) => [item.id, item])).values()]);
      return finish([
        `确认 ${running.stats.runningProjects} 个项目仍有任务执行，涉及 ${running.stats.total} 项 Task，显示 ${running.items.length} 项。`,
        ...running.items.map(statusLine),
        `待确认或人工核对的 Task 共 ${attention.stats.total} 项，显示 ${attention.items.length} 项。`,
        ...attention.items.map(statusLine),
        ...(running.next || attention.next ? ["还有更多记录，可在此会话的全局任务中筛选并翻页。"] : []),
        `另有 ${database.global.stats(registry).unverified} 项任务状态待核对。`,
      ].join("\n\n"));
    }
    if (/^(?:今天完成了哪些任务|查看今天完成的任务|查询今天完成的任务)$/u.test(command)) {
      const [finishedSince, finishedBefore] = memoryDates("今天")!;
      return identity ? list({ finishedSince, finishedBefore }) : finish("中台状态待核对，暂不能统计今天已完成的任务。");
    }
    if (/^哪些项目还有任务正在执行$/u.test(command)) {
      const result = query({ state: "running" });
      return identity ? finish(`已核对到 ${result.stats.runningProjects} 个项目仍有任务执行，涉及 ${result.stats.running} 项 Task。\n\n` +
        [...new Set(result.items.map(({ project }) => project))].join("、") +
        (result.next ? "\n\n可在「全局任务」按执行中筛选查看其余记录。" : "")) : finish("中台状态待核对，暂不能统计执行中的项目。");
    }
    if (/^有多少事项需要(?:我)?确认$/u.test(command)) {
      const stats = database.global.stats(registry);
      return finish(`有 ${stats.confirmationItems} 项已核对的待确认事项（审批卡或有效订阅提议），状态待核对的 Task 共 ${stats.unverified} 项。` +
        (identity ? "" : " 中台离线，暂不能核对实时审批。"));
    }

    const exact = exactTask.exec(row.content);
    const explicit = mentionedTasks(row.content);
    const runs = mentionedRuns(row.content);
    if (exact) {
      const ref = exact[2].toUpperCase();
      const found = ref.startsWith("T") ? database.global.explicit(Number(ref.slice(1)), projects, bindings) :
        (() => {
          const entries = database.global.run(Number(ref.replace(/^RUN\s*#?\s*/, "")), projects, identity, bindings);
          return entries.length === 1 ? entries[0] : undefined;
        })();
      if (!found) return finish("当前项目范围内没有可核对的该任务。请使用任务卡片的 T 编号。");
      if (exact[1] === "查询" || exact[1] === "查看") {
        const item = taskView(found, identity, privateValues, false);
        rememberQuery([item]);
        return finish(statusLine(item));
      }
      if (!scope.execution.includes(found.project) || record.policy !== "smart") return finish("该项目没有在本全局会话中启用智能执行。");
      const kind = exact[1] === "继续" ? "resume_task" : exact[1] === "补充" ? "follow_up" : "cancel_task";
      if (kind === "follow_up" && !exact[3]?.trim()) return finish("请写明要补充的要求。");
      const input: GlobalOperationInput = kind === "cancel_task" ? { kind, task_ref: "T" + found.sequence } :
        { kind, task_ref: "T" + found.sequence, instruction: exact[3]?.trim() ?? "" };
      const owner = database.session(found.session)!;
      const operation = planData(input, { id: found.project } as RouterProject, found, owner.policyRevision);
      const hubIdentity = database.turn(found.id)?.hubIdentity;
      if (!hubIdentity) return finish("原任务的中台身份不可核对。");
      database.global.propose(record.id, row.requestId, row.lease, record.policyRevision, [{ ...operation, hubIdentity }]);
      return renderTurn(database.turn(row.requestId)!);
    }
    const projectQuery = /^(?:查询|查看)\s*(.+?)\s*项目(?:的)?任务[。？?]?$/u.exec(row.content);
    if (projectQuery) {
      const asked = projectQuery[1].trim().toLowerCase();
      const exactId = projects.find((id) => id === asked);
      if (exactId) return list({ project: exactId });
      const matches = catalog.filter(({ name }) => name.toLowerCase() === asked);
      if (matches.length === 1) return list({ project: matches[0].id });
      return finish("请指定一个可见项目的准确名称。");
    }
    const config = await options.config();
    privateValues.push(config.key, ...eventKeys());
    if (cleanMemory(row.content, privateValues) !== row.content) throw new RouterError(400, "消息包含本机凭据。");
    privateValues.push(...await secrets());
    if (cleanMemory(row.content, privateValues) !== row.content) throw new RouterError(400, "消息包含本机凭据。");
    const bindingProof = JSON.stringify(bindings);
    const policyMap = new Map(database.global.projectPolicies().map((item) => [item.projectId, item]));
    const visible = catalog.filter(({ id }) => bindings.some((b) => b.id === id))
      .map((item) => ({ ...item, description: policyMap.get(item.id)?.description ?? "" }));
    const recall = globalRecall(database, visible.map(({ id }) => id), record.id, row.content, identity, visible, privateValues, bindings);
    const offeredAll = visible.filter(({ id }) => record.policy === "smart" && scope.execution.includes(id) &&
      bindings.some((binding) => {
        const grant = database.global.grant(record.id, id);
        return binding.id === id && binding.scope === grant?.scope && binding.identity === grant.identity;
      }));
    const offered = manual?.targetProject ? offeredAll.filter(({ id }) => id === manual.targetProject) : offeredAll;
    const prior = database.global.conversation(record.id, row.sequence, record.policyRevision, bindingProof)
      .filter(({ sources }) => (JSON.parse(sources) as MemorySource[]).length <= 48).reverse();
    const constraints = database.global.constraints(bindings);
    const context = {
      ...(manual?.targetProject && { pinnedProject: manual.targetProject }),
      projects: visible.map(({ id, name, description }) => ({
        id, name: cleanMemory(name, privateValues).slice(0, 100),
        ...(description && { description: cleanMemory(description, privateValues).slice(0, 260) }),
        execute: offered.some((item) => item.id === id),
      })),
      tasks: recall.tasks.map(({ ref, project, session, objective, status, summary, stale, updated, approvals, waiting }) =>
        ({ ref, project, session, updated, status, objective: objective.slice(0, 260), summary: summary.slice(0, 220),
          summaryStatus: stale ? "历史摘要待核对" : "已核对结果摘要", approvals, waiting })),
      history: recall.history.map(({ content, ...source }) => ({ ...source, kind: "message",
        content: cleanMemory(content, privateValues).slice(0, 220) })),
      constraints: constraints.map(({ content, ...source }) => ({ ...source, kind: "constraint",
        content: cleanMemory(content, privateValues).slice(0, 200) })),
      conversation: prior.map(({ requestId: turnId, sequence, created, content, answer }) => {
        const ops = database.global.operations(turnId).map((op) => {
          const item = visibleOperation(database, op);
          return { project: item.project, kind: item.kind, status: item.status, ...(item.taskRef && { taskRef: item.taskRef }),
            objective: cleanMemory(item.objective, privateValues).slice(0, 120) };
        });
        return { sequence, created, content: cleanMemory(content, privateValues).slice(0, 240),
          answer: cleanMemory(answer ?? "", privateValues).slice(0, 140), ...(ops.length && { operations: ops }) };
      }),
    };
    while (JSON.stringify(context).length > 9000 && context.history.length) context.history.pop();
    while (JSON.stringify(context).length > 9000 && context.conversation.length) context.conversation.shift();
    while (JSON.stringify(context).length > 9000 && context.constraints.length) context.constraints.pop();
    while (JSON.stringify(context).length > 9000 && context.tasks.length) context.tasks.pop();
    if (JSON.stringify(await readBindings(catalog)) !== bindingProof) throw new RouterError(409, "项目绑定已变更，请重新提交。");
    checkScope();
    signal.throwIfAborted();
    const visibleIds = visible.map(({ id }) => id).filter((id) => cleanMemory(id, privateValues) === id);
    const availableSources: MemorySource[] = [
      ...context.tasks.map(({ ref, project, session, updated }) => ({ kind: "task" as const, ref, project, session, at: updated })),
      ...context.history.map(({ sequence, project, session, created }) => ({ kind: "message" as const, ref: "消息 " + sequence, project, session, at: created })),
      ...context.constraints.map(({ project, session, created }) => ({ kind: "constraint" as const, ref: "工作约束", project, session, at: created })),
      ...prior.filter((entry) => context.conversation.some(({ sequence }) => sequence === entry.sequence))
        .flatMap(({ sources }) => JSON.parse(sources) as MemorySource[]),
    ];
    let sent = "", lastPreview = -Infinity;
    const publish = preview && (async (answer: string) => {
      if (signal.aborted || performance.now() - lastPreview < 50) return;
      checkScope();
      const safe = safePrefix(answer, [...privateValues, ...eventKeys()]);
      if (safe.length <= sent.length || !safe.isWellFormed()) return;
      if (JSON.stringify(await readBindings(catalog)) !== bindingProof ||
          availableSources.some(({ session }) => database.session(session)?.archived !== null)) {
        throw new RouterError(409, "项目或历史来源已变更，请重新提交。");
      }
      checkScope();
      signal.throwIfAborted();
      sent = safe;
      lastPreview = performance.now();
      preview(safe);
    });
    const decision = await (options.globalModel ?? classifyGlobal)(config, row.content,
      JSON.stringify(redactData(context, privateValues)),
      offered.map(({ id }) => id).filter((id) => cleanMemory(id, privateValues) === id),
      context.tasks.map(({ ref }) => ref), signal, visibleIds, publish);
    signal.throwIfAborted();
    privateValues.push(...await secrets());
    checkScope();
    if (JSON.stringify(await readBindings(catalog)) !== bindingProof) throw new RouterError(409, "项目绑定已变更，请重新提交。");
    checkScope();
    signal.throwIfAborted();
    if (availableSources.some(({ session: source }) => database.session(source)?.archived !== null)) {
      throw new RouterError(409, "历史来源已归档，请重新提交。");
    }
    const remember = (sources: MemorySource[]) => database.global.remember(row.requestId, record.policyRevision, bindingProof,
      [...new Map(sources.map((item) => [JSON.stringify(item), item])).values()]);
    if ("answer" in decision) {
      remember(availableSources);
      return finish(cleanMemory(decision.answer, privateValues));
    }
    if (linked && (decision.action !== "coordinate" || decision.operations.length !== 1 || decision.operations[0].kind !== "execute")) {
      throw new RouterError(409, "请明确关联新任务的执行目标。");
    }
    if (decision.action === "query") {
      if ("scope" in decision) return list();
      if ("project_ref" in decision) return list({ project: decision.project_ref });
      const currentIdentity = facts.current();
      const chosen = context.tasks.filter(({ ref }) => decision.task_refs.includes(ref))
        .map(({ ref }) => database.global.explicit(Number(ref.slice(1)), visible.map(({ id }) => id), bindings))
        .filter((item) => item && bindings.some(({ id, scope, identity }) => item.project === id && item.scope === scope && item.directoryIdentity === identity));
      remember(availableSources);
      return finish(chosen.length ? chosen.map((item) => statusLine(taskView(item!, currentIdentity, privateValues, false))).join("\n\n") :
        "当前项目范围内没有可核对的该任务。");
    }
    if (record.policy !== "smart") return finish("当前没有已开启执行授权的项目。请先在「项目授权」或「设置」中开启对应项目的执行权限。");
    if (decision.operations.length > 1 && /然后|之后再|完成后|成功后|再开始|先[^。！？]{1,200}再|\bbefore\b|\bafter\b/i.test(row.content)) {
      return finish("这些操作有先后顺序。请先确认并完成前一项，再发起后续操作。");
    }
    const requireCodex = requestsCodex(row.content);
    if (requireCodex && decision.operations.filter(input => input.kind === "execute").length > 1) {
      return finish("请分别提交指定 Codex 的任务，以便逐项确认项目和执行助手。");
    }
    const operations = decision.operations.map((input) => {
      const target = "task_ref" in input ? recall.rows.find(({ sequence }) => input.task_ref === "T" + sequence) : undefined;
      const destination = input.kind === "execute" ? input.project_ref : target?.project;
      const selected = offered.find(({ id }) => id === destination);
      if (!selected) throw new RouterError(403, "协调目标超出会话授权范围。");
      if (target && ((!explicit.length && !runs.length && recall.rows.filter(({ project }) => project === target.project).length > 1) ||
          ((explicit.length > 0 || runs.length > 0) && !explicit.includes(target.sequence) &&
            !runs.some((run) => database.global.run(run, projects, identity, bindings).some(({ id }) => id === target.id))))) {
        throw new RouterError(409, "有多个任务可能符合，请给出原任务的 T 编号。");
      }
      const choice = manual?.profile && manual.profile !== "auto" ? manual.profile : "auto";
      const operation = planData(input, selected, target, target ? database.session(target.session)?.policyRevision : undefined, choice, requireCodex);
      if (input.kind === "execute" && manual?.revision && operation.planProof !== "manual:" + manual.revision) {
        throw new RouterError(409, "所选助手或执行参数已变更，请刷新后重新选择。");
      }
      if (cleanMemory(operation.objective, privateValues) !== operation.objective) throw new RouterError(400, "操作描述包含本机凭据。");
      return operation;
    });
    const hubIdentity = await options.router.memoryTarget();
    if (JSON.stringify(await readBindings(catalog)) !== bindingProof) throw new RouterError(409, "项目绑定已变更，请重新提交。");
    if (availableSources.some(({ session: source }) => database.session(source)?.archived !== null)) throw new RouterError(409, "历史来源已归档，请重新提交。");
    checkScope();
    signal.throwIfAborted();
    if (linked && (linked.identity !== hubIdentity || database.session(linked.session)?.archived !== null)) {
      throw new RouterError(409, "原任务已归档或中台已变更。");
    }
    database.global.propose(record.id, row.requestId, row.lease, record.policyRevision, operations.map((op) => ({
      ...op, ...(linked && { related: linked.id }), hubIdentity: op.target ? database.turn(op.target)?.hubIdentity ?? undefined : hubIdentity,
    })));
    const saved = database.turn(row.requestId)!;
    if (saved.status === "done") remember(availableSources);
    return saved.status === "thinking" ? finish("会话授权已变更，请重新提交。") : renderTurn(saved);
  }

  const coordinating = new Set<string>();
  async function globalOperation(id: string, signal: AbortSignal) {
    if (coordinating.has(id) || signal.aborted) return;
    coordinating.add(id);
    try { await processGlobalOperation(id, signal); }
    finally { coordinating.delete(id); }
  }

  async function processGlobalOperation(id: string, signal: AbortSignal) {
    const database = db();
    const op = database.global.get(id);
    if (op?.status !== "approved") return;
    const action = database.action(id);
    const origin = op.origin_session && database.turn(id);
    if (action) {
      if (!["queued", "posting", "unknown"].includes(action.status)) return;
      const owner = session(op.data.targetSession!);
      await control.review(owner, id, undefined, signal);
      return;
    }
    if (origin && ["checking", "unknown", "done"].includes(origin.status)) {
      await settle(session(origin.sessionId), origin, signal);
      database.global.defer(id);
      return;
    }
    if (origin && origin.status !== "ready") return;
    try {
      const binding = database.global.authorized(op);
      if (!binding || !proactive.permits(id)) throw new RouterError(403, "会话或原任务的授权已变更。");
      if (await options.router.memoryProject(binding.id, binding.scope) !== binding.identity) {
        throw new RouterError(409, "项目目录身份已更改。");
      }
      const confirmedHub = op.data.hubIdentity ?? (origin ? origin.hubIdentity : null);
      if (!confirmedHub || await options.router.memoryTarget() !== confirmedHub) {
        throw new RouterError(409, "中台身份已变更或旧方案未绑定中台，请重新生成协调方案。");
      }
      const input = op.data.input;
      if (input.kind !== "execute") {
        if (!op.data.target || !op.data.targetSession) throw new RouterError(409, "无可核对的原任务。");
        await control.add(session(op.data.targetSession), op.data.target, input.kind, id,
          "instruction" in input ? input.instruction : "", false, signal);
        return;
      }
      const candidate = (await options.router.projects(signal, false, true)).projects.find((item) => item.id === binding.id && item.scope === binding.scope && !item.error);
      const activity = database.proactive.activity(id);
      const currentPlan = candidate && (activity ? proactivePlan(candidate, op.data.profile!)
        : selectGlobalPlan(candidate, input.requirements, op.data.planProof?.startsWith("manual:") ? op.data.profile : "auto",
          op.data.planProof?.startsWith(CODEX_AUTO_PROOF)));
      if (!currentPlan || currentPlan.profile !== op.data.profile || currentPlan.planProof !== op.data.planProof) {
        throw new RouterError(409, "执行方案已变更。请重新生成协调方案。");
      }
      const execution: ExecuteDecision = { action: "execute", answer: "", needs_plan: input.needs_plan, requirements: input.requirements };
      signal.throwIfAborted();
      const owner = origin ? origin.sessionId : database.global.newOrigin(op, binding,
        JSON.stringify({ execution, executionProfile: op.data.profile, autoTier: op.data.autoTier, policyRevision: 0, planProof: op.data.planProof, configuration: op.data.configuration }), confirmedHub);
      if (owner) await settle(session(owner), database.turn(id)!, signal, true);
    } catch (error) {
      if (!signal.aborted && error instanceof RouterError && !(error instanceof PreDispatchRetry) && error.status !== 408) {
        database.global.block(id, cleanMemory(error.message, await secrets()));
      } else {
        database.global.defer(id, "暂未提交，仍获授权时会自动继续。");
      }
    }
  }

  async function handle(method: string | undefined, url: URL, body: Record<string, unknown>, signal: AbortSignal, preview?: (text: string) => void) {
    const parts = url.pathname.slice("/api/router/conversations".length).split("/").filter(Boolean);
    const pageSize = 30;
    const cursor = url.searchParams.get("before");
    if (parts[0] === "proactive") {
      const database = db();
      const store = database.proactive;
      if (parts.length === 1 && method === "GET") {
        const settings = store.settings();
        const policies = store.policies().map(({ pin, since: _since, ...view }) => ({ ...view, access: pin.access, planName: pin.name }));
        return redactData({ enabled: !!settings.enabled, parallel: settings.parallel, policies,
          activity: store.recent(), sessions: database.proactiveSessions() }, await secrets());
      }
      if (parts.length === 2 && parts[1] === "settings" && method === "POST") {
        requireFields(body, "enabled", "parallel");
        if (typeof body.enabled !== "boolean" || !Number.isInteger(body.parallel) || Number(body.parallel) < 1 || Number(body.parallel) > 8) {
          throw new RouterError(400, "主动工作并发上限应为 1 到 8。");
        }
        store.master(body.enabled, Number(body.parallel));
        control.start();
        return { ok: true };
      }
      if (parts.length === 2 && parts[1] === "policy" && method === "POST") {
        const saved = await proactive.save(body, signal, body.id === undefined ? undefined : requestId(body.id));
        control.start();
        facts.start();
        return saved;
      }
      if (parts.length === 3 && parts[1] === "policy" && method === "POST") {
        requireFields(body, "status", "revision");
        if ((body.status !== "active" && body.status !== "paused" && body.status !== "revoked") ||
            !store.setStatus(requestId(parts[2]), Number(body.revision), body.status)) throw new RouterError(409, "策略状态已变更。");
        control.start();
        return { ok: true };
      }
      if (parts.length === 3 && parts[1] === "activity" && method === "POST") {
        requireFields(body, "approved");
        if (typeof body.approved !== "boolean") throw new RouterError(400, "请选择确认或拒绝。");
        const result = await proactive.confirm(requestId(parts[2]), body.approved);
        control.start();
        return result;
      }
      throw new RouterError(404, "主动工作操作无效。");
    }
    if (parts.length === 1 && parts[0] === "project-policies") {
      if (method === "GET") {
        const state = await unifiedState(signal);
        return redactData({ policies: state.policies }, await secrets());
      }
      if (method === "POST") {
        const list = Array.isArray(body.items) ? (() => {
          requireFields(body, "items");
          return body.items;
        })() : [body];
        if (!list.length || list.length > 50) throw new RouterError(400, "项目授权配置数量无效。");
        const state = await unifiedState(signal);
        const privateValues = await secrets();
        const now = Date.now();
        const seen = new Set<string>();
        const entries: (StoredProjectPolicy & { expected: number })[] = list.map((raw) => {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RouterError(400, "项目授权参数无效。");
          const item = raw as Record<string, unknown>;
          requireFields(item, "projectId", "visible", "action", "expected", "description");
          if (!validProject(item.projectId) || seen.has(item.projectId) ||
              typeof item.visible !== "boolean" || (item.action !== undefined && item.action !== "grant" && item.action !== "revoke")) {
            throw new RouterError(400, "项目授权参数无效。");
          }
          seen.add(item.projectId);
          if (item.action === "grant" && !item.visible) throw new RouterError(400, "启用执行授权的项目必须先设为可见。");
          const existing = state.policyMap.get(item.projectId);
          const description = item.description === undefined ? (existing?.description ?? "") : (() => {
            if (typeof item.description !== "string" || !item.description.isWellFormed() ||
                /[\u0000-\u001f\u007f]/.test(item.description) || [...item.description.trim()].length > 300) {
              throw new RouterError(400, "项目描述最多 300 字，不能包含控制字符。");
            }
            const clean = item.description.trim();
            if (cleanMemory(clean, privateValues) !== clean) throw new RouterError(400, "项目描述包含可能的凭据，请移除后重试。");
            return clean;
          })();
          const binding = state.bindings.find((b) => b.id === item.projectId);
          const expected = existing?.updated ?? 0;
          if (item.expected !== expected) throw new RouterError(409, "项目授权已变更，请刷新后重新确认。");
          const grant = item.action === "grant";
          const retain = item.visible && item.action === undefined && existing?.allowExecution === 1;
          if (grant && !binding) throw new RouterError(409, "项目目录当前不可用，无法开启执行授权。");
          if (!binding && !state.catalog.some(({ id }) => id === item.projectId)) throw new RouterError(409, "找不到该项目，请刷新项目列表。");
          return {
            projectId: item.projectId, visible: Number(item.visible), allowExecution: Number(grant || retain),
            scope: grant ? binding!.scope : retain ? existing.scope : null,
            identity: grant ? binding!.identity : retain ? existing.identity : null,
            description, expected, updated: Math.max(now, expected + 1),
          };
        });
        db().global.saveProjectPolicies(entries, state.bindings);
        const updated = await unifiedState(signal);
        return redactData({ policies: updated.policies }, privateValues);
      }
      throw new RouterError(405, "项目授权接口不支持该方法。");
    }
    if (parts.length === 1 && parts[0] === "inbox" && method === "GET") {
      return redactData(db().inbox(facts.current()), await secrets());
    }
    if (parts.length === 1 && parts[0] === "global-tasks" && method === "GET") {
      const state = url.searchParams.get("state") ?? "";
      const project = url.searchParams.get("project") ?? "";
      const [updatedBefore, before] = cursor ? cursor.split(":").map(Number) : [MAX, MAX];
      if (!Number.isSafeInteger(updatedBefore) || updatedBefore < 1 || !Number.isSafeInteger(before) || before < 1 || (project && !validProject(project)) ||
          (state && !Object.hasOwn(taskLabels, state) && !["unverified", "active", "attention", "event", "running"].includes(state))) {
        throw new RouterError(400, "任务筛选条件无效。");
      }
      const scopeId = url.searchParams.get("scope");
      const privateValues = await secrets();
      let projects: string[] | undefined;
      let revision: number | undefined;
      // Without a scope this is the existing Console Owner workspace view.
      if (scopeId) {
        const record = session(requestId(scopeId));
        const scope = db().global.scope(record.id);
        if (!scope || record.archived !== null) throw new RouterError(409, "此会话没有可用的项目范围。");
        projects = scope.projects;
        revision = record.policyRevision;
      }
      facts.start();
      control.start();
      const catalog = (await options.router.projects(signal, true)).projects.filter(({ id }) => !projects || projects.includes(id));
      const bindings = await readBindings(catalog);
      if (scopeId && !db().global.scopeMatches(scopeId, revision!)) throw new RouterError(409, "会话授权已变更，请刷新。");
      const history = url.searchParams.get("binding") === "history";
      return taskPage(db(), { projects: history ? projects : bindings.map(({ id }) => id), bindings, history, project: project || undefined, identity: facts.current(), state, before, updatedBefore, limit: 20,
        search: (url.searchParams.get("search") ?? "").slice(0, 100) }, privateValues);
    }
    if (!parts.length && method === "GET") {
      const [timestamp = "", id = ""] = (cursor ?? "").split(":");
      const search = (url.searchParams.get("search") ?? "").slice(0, 100);
      const items = db().list(Number(timestamp) || MAX, id, search, url.searchParams.get("archived") === "1");
      const last = items[39];
      return { items: items.slice(0, 40).map(publicSession), before: items.length > 40 ? last.updated + ":" + last.id : null };
    }
    if (!parts.length && method === "POST") {
      if (body.unified === true) {
        requireFields(body, "unified");
        const state = await unifiedState(signal);
        return publicSession(db().createUnified(state.bindings));
      }
      if (Object.hasOwn(body, "globalProjects")) {
        requireFields(body, "globalProjects");
        const projects = await projectSelection(body.globalProjects, signal);
        return publicSession(db().create(null, null, null, projects));
      }
      requireFields(body, "projectId", "projectScope", "policy");
      if (body.policy !== undefined && body.policy !== "chat" && body.policy !== "smart") throw new RouterError(400, "执行策略无效。");
      if (body.projectId === null || body.projectId === undefined) {
        if (body.projectScope != null || body.policy === "smart") throw new RouterError(400, "无项目会话不能指定项目身份。");
        return publicSession(db().create(null, null, null));
      }
      if (!validProject(body.projectId) || typeof body.projectScope !== "string" || !/^[a-f0-9]{64}$/.test(body.projectScope)) {
        throw new RouterError(400, "项目身份不正确。");
      }
      const identity = await options.router.memoryProject(body.projectId, body.projectScope);
      const created = db().create(body.projectId, body.projectScope, identity);
      if (body.policy === "smart") db().setPolicy(created.id, "smart");
      return publicSession(session(created.id));
    }
    if (parts.length === 2 && parts[0] === "sidebar" && method === "POST") {
      const dispatch = requestId(parts[1]);
      requireFields(body, "title", "remove");
      if (Object.keys(body).length !== 1) throw new RouterError(400, "请选择一项操作。");
      if (body.remove === true) {
        db().editSidebarTask(dispatch, null);
        return { hidden: true };
      }
      if (typeof body.title !== "string" || !body.title.trim() || body.title.length > 100 || !body.title.isWellFormed())
        throw new RouterError(400, "请输入 1 到 100 字的名称。");
      const title = cleanMemory(body.title.trim(), await secrets());
      db().editSidebarTask(dispatch, title);
      return { title };
    }
    const record = session(requestId(parts[0]));
    if (db().removed(record.id) && !db().hasTasks(record.id)) throw new RouterError(404, "该会话已删除。");
    if (parts.length === 2 && parts[1] === "scope" && method === "POST") {
      requireFields(body, "projects", "execution");
      if (!db().global.scope(record.id) || record.archived !== null) throw new RouterError(409, "该会话不能修改全局范围。");
      const projects = await projectSelection(body.projects, signal);
      const execution = body.execution;
      if (!Array.isArray(execution) || new Set(execution).size !== execution.length || execution.some((id) => !projects.includes(id))) {
        throw new RouterError(400, "智能执行项目必须属于可见范围。");
      }
      const catalog = execution.length ? (await options.router.projects(signal)).projects : [];
      const grants: Grant[] = await Promise.all(execution.map(async (id: string) => {
        const target = catalog.find((item) => item.id === id && item.scope && !item.error);
        if (!target?.scope) throw new RouterError(409, "项目目前不可授权。");
        return { id, scope: target.scope, identity: await options.router.memoryProject(id, target.scope) };
      }));
      if (!db().global.configure(record.id, projects, grants, grants.length > 0, record.policyRevision)) {
        throw new RouterError(409, "会话范围已修改，请刷新页面。");
      }
      return publicSession(session(record.id));
    }
    if (parts.length === 3 && parts[1] === "coordinate" && method === "POST") {
      requireFields(body, "selected");
      const turn = requestId(parts[2]);
      const database = db();
      const operations = database.global.operations(turn);
      if (!operations.length || operations.some((op) => op.session !== record.id)) throw new RouterError(404, "没有该协调方案。");
      if (body.selected !== undefined) {
        if (!Array.isArray(body.selected) || new Set(body.selected).size !== body.selected.length ||
            body.selected.some((id) => !operations.some((op) => op.id === id))) throw new RouterError(400, "选择的操作不属于该方案。");
        database.global.confirm(record.id, turn, body.selected);
        control.start();
      }
      for (const op of operations) {
        if (signal.aborted) break;
        // Each durable operation can be checked independently even if another fails.
        await globalOperation(op.id, signal).catch(() => {});
      }
      return renderTurn(database.turn(turn)!);
    }
    if (parts.length === 1 && method === "GET") {
      let current = record;
      if (db().global.isUnified(current.id) && current.archived === null) {
        const state = await unifiedState(signal);
        if (db().global.syncUnified(current.id, state.bindings)) {
          current = session(current.id);
        }
      }
      const focus = url.searchParams.get("focus");
      const target = focus && (/^T[1-9]\d*$/.test(focus) ? db().byRef(current.id, Number(focus.slice(1))) : db().turn(requestId(focus)));
      if (focus && (!target || target.sessionId !== current.id || target.eventId === null)) {
        throw new RouterError(404, "该会话没有此任务。");
      }
      const entries = db().page(current.id, target ? target.sequence + 1 : Number(cursor) || MAX, pageSize + 1);
      return { conversation: publicSession(current), turns: entries.slice(0, pageSize).reverse().map(renderTurn),
        before: entries.length > pageSize ? entries[pageSize - 1].sequence : null } satisfies RouterConversationPage;
    }
    if (parts.length === 1 && method === "POST") {
      requireFields(body, "title", "archived", "policy", "remove", "hidden");
      if (Object.keys(body).length !== 1) throw new RouterError(400, "请一次修改一项会话设置。");
      if (typeof body.hidden === "boolean") {
        db().hide(record.id, body.hidden);
        return publicSession(record);
      }
      if (body.remove === true) {
        const database = db();
        const tasks = database.removalTasks(record.id);
        for (const target of tasks) {
          const { snapshot } = await control.state(session(target.sessionId), target, signal, false);
          if (!snapshot?.proof?.complete || !["done", "nothing", "failed", "cancelled"].includes(snapshot.status)) {
            throw new RouterError(409, "关联任务仍在处理或暂时无法核对，请稍后重试或使用「隐藏会话」。");
          }
        }
        signal.throwIfAborted();
        database.archive(record.id, true, true, JSON.stringify(tasks));
        return { removed: true };
      }
      if (typeof body.title === "string" && body.archived === undefined && body.title.trim() && body.title.length <= 100 && body.title.isWellFormed()) {
        db().rename(record.id, cleanMemory(body.title.trim(), await secrets()));
      } else if (typeof body.archived === "boolean" && body.title === undefined) db().archive(record.id, body.archived);
      else if (body.policy === "chat" || body.policy === "smart") {
        if (body.policy === "smart") {
          if (record.archived !== null) throw new RouterError(409, "请先恢复会话。");
          if (db().global.scope(record.id)) throw new RouterError(400, "请在全局会话范围中明确授权项目。");
          await project(record);
        }
        db().setPolicy(record.id, body.policy);
      } else throw new RouterError(400, "会话名称或归档状态无效。");
      return publicSession(session(record.id));
    }
    if (parts.length === 2 && method === "POST" && parts[1] === "messages") return message(record, body, signal, preview);
    if (parts.length === 4 && parts[1] === "tasks" && parts[3] === "actions" && method === "POST") {
      requireFields(body, "kind", "requestId", "instruction");
      const id = requestId(parts[2]);
      const kind = taskActionKinds.find((value) => value === body.kind);
      const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
      if (!kind || (body.instruction !== undefined && typeof body.instruction !== "string") ||
          !instruction.isWellFormed() || [...instruction].length > ROUTER_MESSAGE_LIMIT ||
          ((kind === "follow_up" || kind === "restart_task") && !instruction) || (kind === "cancel_task" && instruction)) {
        throw new RouterError(400, "操作类型或补充要求无效。");
      }
      return visibleAction(await control.add(record, id, kind as TaskActionKind, requestId(body.requestId), instruction, false, signal));
    }
    if (parts.length === 3 && parts[1] === "actions" && method === "POST") {
      requireFields(body, "approve");
      if (body.approve !== undefined && typeof body.approve !== "boolean") throw new RouterError(400, "确认参数无效。");
      const id = requestId(parts[2]);
      if (db().global.get(id) && body.approve !== undefined) throw new RouterError(409, "请在发起协调的全局会话中确认。");
      return control.review(record, id, body.approve, signal);
    }
    if (parts.length === 4 && parts[1] === "tasks" && parts[3] === "subscriptions") {
      if (method === "POST" && !db().global.originPermitted(record.id)) throw new RouterError(403, "全局执行授权已撤回。");
      return events.manage(record, requestId(parts[2]), method === "POST" ? body : undefined, signal);
    }
    if (parts.length === 3 && parts[1] === "tasks") {
      const row = db().turn(requestId(parts[2]));
      if (!row || row.sessionId !== record.id) throw new RouterError(404, "该任务不属于当前会话。");
      if (method === "GET" && row.eventId !== null) {
        const detailed = url.searchParams.get("detail") === "1";
        const before = url.searchParams.has("before") ? Number(url.searchParams.get("before")) : undefined;
        if (before !== undefined && (!detailed || !Number.isSafeInteger(before) || before < 1)) {
          throw new RouterError(400, "历史页编号无效。");
        }
        const result = await task(record, row, signal, detailed, before);
        if (!result) return null;
        const privateValues = await secrets();
        const { proof: _proof, ...publicResult } = result;
        const target = db().task(row.requestId);
        return { ...publicResult, ...(target && { control: control.format(record, target, row, result) }), summary: cleanMemory(result.summary, privateValues),
          ...(result.detail && { detail: cleanMemory(result.detail, privateValues) }),
          approvals: result.approvals.map((approval) => ({ ...approval, title: cleanMemory(approval.title, privateValues) })) };
      }
      if (method === "POST" && ["ready", "checking", "unknown", "blocked", "cancelled"].includes(row.status)) {
        requireFields(body);
        if (db().global.get(row.requestId)) throw new RouterError(409, "请在发起协调的全局会话中核对。");
        return renderTurn(await settle(record, row, signal, true));
      }
    }
    throw new RouterError(404, "会话操作无效。");
  }

  return {
    eventKeys, secrets,
    supervision() {
      const database = db();
      return { ...database.supervision(), at: Date.now(), database: true,
        coordinator: coordinatorAt, proactive: proactiveAt, facts: facts.supervision() };
    },
    async reviewForSupervision(id: string, signal: AbortSignal, unknownOnly = false) {
      const database = db();
      const action = database.action(id);
      if (action && (["posting","unknown"].includes(action.status) || !unknownOnly && action.status === "queued")) {
        const target = database.task(action.taskId);
        if (target) return (await control.review(session(target.sessionId), id, undefined, signal)).status;
      }
      const origin = database.turn(id);
      if (origin && ["checking","unknown"].includes(origin.status)) {
        return (await settle(session(origin.sessionId), origin, signal)).status;
      }
      if (unknownOnly) return "unchanged";
      const coordination = database.global.get(id);
      if (coordination?.status === "approved") {
        await globalOperation(id, signal);
        return database.turn(id)?.status ?? database.global.get(id)?.status ?? "unknown";
      }
      return "unchanged";
    },
    pauseForSupervision(evidence: PauseEvidence) {
      const database = db();
      return database.proactive.master(false, database.proactive.settings().parallel, Date.now(),
        () => matchPauseEvidence(evidence, database.supervision())) ? "paused" : "changed";
    },
    sidebarTask: (dispatch: string) => db().sidebarTask(dispatch),
    receiveEvent: events.receive,
    eventSettings: events.settings,
    start() {
      if (routes.size || existsSync(join(options.home, "router-memory", "router-memory.sqlite"))) {
        events.initialize();
        facts.start();
        control.start();
      }
    },
    route(...args: Parameters<typeof handle>) {
      const result = handle(...args);
      active.add(result);
      return result.finally(() => active.delete(result));
    },
    async close() {
      await Promise.all([facts.close(), control.close()]);
      await proactiveTick;
      closing = true;
      await Promise.allSettled(active);
      store?.close();
    },
  };
}

function formatTask(task: RouterTaskMemory) {
  const title = task.runId ? "Run #" + task.runId : "事件 #" + task.eventId;
  const status = taskLabels[task.status];
  return [title + " · " + status, task.detail || task.summary, ...task.approvals.map(({ id, title }) => "待确认 #" + id + " " + title)]
    .filter(Boolean).join("\n\n");
}
