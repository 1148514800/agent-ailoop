import { createRouterEvents, parseEventRoutes } from "./router-events.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { RouterConversationPage, RouterTaskMemory, RouterTurn } from "../shared/router-memory.ts";
import { ROUTER_MESSAGE_LIMIT } from "../shared/router.ts";
import type { ExecuteDecision } from "../shared/router.ts";
import { hubSecrets, type Hub } from "./hub.ts";
import { buildRouterContext, cleanMemory, mentionedRuns, mentionedTasks, relevantTasks } from "./router-context.ts";
import { createTaskControl, memoryLink, taskActionKinds, visibleAction } from "./router-task-control.ts";
import type { TaskActionKind } from "../shared/router-controls.ts";
import { openRouterMemory } from "./router-memory-store.ts";
import type { MemorySession, StoredTurn } from "./router-memory-store.ts";
import { DispatchUnknown, type RouterHandler } from "./router-dispatch.ts";
import { taskLabels } from "../shared/router-progress.ts";
import { classify, RouterError } from "./router.ts";
import type { RouterModelConfig } from "./router.ts";
import { isPlanChoice } from "./execution-plans.ts";
import { validProject } from "./router-rule-config.ts";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX = Number.MAX_SAFE_INTEGER;
type Prepared = { execution: ExecuteDecision; executionProfile?: string; proposal?: string; policyRevision?: number };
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
  const control = createTaskControl({ database: db, router: options.router, project,
    clean: async (value) => cleanMemory(value, await secrets()), beforePoll: (signal) => events.advance(signal),
    permits: (request) => events.permits(request) });
  const events = createRouterEvents({ db, control, project, config: options.config,
    routes, model: options.eventModel, secrets });
  const task = (record: ReturnType<typeof session>, row: StoredTurn, signal: AbortSignal, detailed: boolean, before?: number) => {
    const link = memoryLink(record, row);
    return link ? options.router.memoryTask(link, signal, detailed, before).catch(() => null) : Promise.resolve(null);
  };
  const renderTurn = (entry: StoredTurn): RouterTurn => {
    const action = db().action(entry.requestId);
    const relation = db().events.related(entry.requestId);
    return { ...publicTurn(entry), ...(action && { action: visibleAction(action) }), ...relation };
  };
  const answerTask = async (record: ReturnType<typeof session>, row: StoredTurn | undefined, signal: AbortSignal) => {
    const result = row && await task(record, row, signal, true);
    return result ? cleanMemory(formatTask(result), await secrets()) : "目前无法核对该任务的真实状态或结果。请检查中台连接和历史记录。";
  };
  const explicitTask = (record: ReturnType<typeof session>, ref: string, before: number) =>
    ref.startsWith("T") ? db().byRef(record.id, Number(ref.slice(1)), before) : db().byRun(record.id, Number(ref), before);

  async function fastPath(record: ReturnType<typeof session>, row: StoredTurn, signal: AbortSignal) {
    const explicit = /^(查询|查看|补充|继续|停止)\s*(T[1-9]\d*|Run\s*#?\s*[1-9]\d*)(?:\s*[：:]\s*([\s\S]+))?$/i.exec(row.content);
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
            if (!database.startDispatch(row.requestId, prepared.policyRevision)) throw new DispatchUnknown();
            posted = true;
          },
        );
        if (result.action !== "execute") throw new Error("Unexpected Router decision");
        accepted = true;
        control.start();
        return database.complete(row.requestId, result.eventId, result.run?.id ?? null, null);
      } catch (error) {
        if (!(error instanceof DispatchUnknown) && !accepted && (!posted || error instanceof RouterError)) {
          const cancelled = !posted && (signal.aborted || error instanceof RouterError && error.status === 408);
          const message = cancelled ? "提交前已取消，可重试原请求。" : error instanceof RouterError
            ? cleanMemory(error.message, await secrets()) : "任务未提交，可核对配置后重试原请求。";
          return database.rejectDispatch(row.requestId, cancelled ? "cancelled" : "blocked", message);
        }
      } finally { dispatching.delete(row.requestId); }
    }
    const current = database.turn(row.requestId)!;
    if (current.status !== "checking" && current.status !== "unknown") return current;
    const confirmed = await task(record, current, signal, false);
    if (confirmed) control.start();
    return confirmed
      ? database.complete(row.requestId, confirmed.eventId, confirmed.runId, null)
      : database.complete(row.requestId, null, null, "中台尚未确认提交结果。可再次核对原请求。");
  }

  async function message(record: ReturnType<typeof session>, body: Record<string, unknown>, signal: AbortSignal) {
    requireFields(body, "requestId", "content", "allowExecution", "executionProfile");
    const id = requestId(body.requestId);
    if (typeof body.content !== "string" || !body.content.trim() || !body.content.isWellFormed() ||
        [...body.content].length > ROUTER_MESSAGE_LIMIT || (body.allowExecution !== undefined && typeof body.allowExecution !== "boolean")) {
      throw new RouterError(400, "请输入 1 到 4000 字的消息。");
    }
    const allowed = record.policy === "smart";
    const original = body.content.trim();
    const privateValues = await secrets();
    const content = cleanMemory(original, privateValues);
    if (content !== original) throw new RouterError(400, "消息包含可能的凭据，请移除后重试。");
    const database = db();
    const related = /^请发起独立新任务，关联任务 (T[1-9]\d*)。新的执行目标：([\s\S]*)$/u.exec(content);
    const originalTask = related && explicitTask(record, related[1], MAX);
    if (related && (!originalTask?.runId || !related[2].trim())) {
      throw new RouterError(400, "请核对本会话关联的原任务并填写新的执行目标。");
    }
    const profile = body.executionProfile;
    if (profile !== undefined && (!related || !(profile === "auto" || profile === "default" || isPlanChoice(profile)))) {
      throw new RouterError(400, "关联任务的执行方案无效。");
    }
    const selectedProfile = typeof profile === "string" ? profile : "auto";
    const previous = database.turn(id);
    const previousRelation = previous && database.events.related(id);
    const digest = previous?.sessionId === record.id && previous.content === content &&
        (previousRelation?.executionProfile ?? "auto") === selectedProfile
      ? previous.digest : createHash("sha256").update(related ? JSON.stringify([content, selectedProfile]) : content).digest("hex");
    let { entry, claimed } = database.begin(record.id, id, digest, content, allowed);
    if (originalTask) database.events.relate(id, originalTask.requestId, selectedProfile);
    if (claimed) {
      try {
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
        const context = buildRouterContext({ turns: previous, tasks, secrets: privateValues, model: config.model, allowExecution: allowed && !!record.projectId });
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
          stored = { execution, proposal, policyRevision: record.policyRevision, executionProfile: selectedProfile };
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

  async function handle(method: string | undefined, url: URL, body: Record<string, unknown>, signal: AbortSignal) {
    const parts = url.pathname.slice("/api/router/conversations".length).split("/").filter(Boolean);
    const pageSize = 30;
    const cursor = url.searchParams.get("before");
    if (!parts.length && method === "GET") {
      const [timestamp = "", id = ""] = (cursor ?? "").split(":");
      const search = (url.searchParams.get("search") ?? "").slice(0, 100);
      const items = db().list(Number(timestamp) || MAX, id, search, url.searchParams.get("archived") === "1");
      const last = items[39];
      return { items: items.slice(0, 40).map(publicSession), before: items.length > 40 ? last.updated + ":" + last.id : null };
    }
    if (!parts.length && method === "POST") {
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
    const record = session(requestId(parts[0]));
    if (parts.length === 1 && method === "GET") {
      const entries = db().page(record.id, Number(cursor) || MAX, pageSize + 1);
      return { conversation: publicSession(record), turns: entries.slice(0, pageSize).reverse().map(renderTurn),
        before: entries.length > pageSize ? entries[pageSize - 1].sequence : null } satisfies RouterConversationPage;
    }
    if (parts.length === 1 && method === "POST") {
      requireFields(body, "title", "archived", "policy");
      if (Object.keys(body).length !== 1) throw new RouterError(400, "请一次修改一项会话设置。");
      if (typeof body.title === "string" && body.archived === undefined && body.title.trim() && body.title.length <= 100 && body.title.isWellFormed()) {
        db().rename(record.id, cleanMemory(body.title.trim(), await secrets()));
      } else if (typeof body.archived === "boolean" && body.title === undefined) db().archive(record.id, body.archived);
      else if (body.policy === "chat" || body.policy === "smart") {
        if (body.policy === "smart") {
          if (record.archived !== null) throw new RouterError(409, "请先恢复会话。");
          await project(record);
        }
        db().setPolicy(record.id, body.policy);
      } else throw new RouterError(400, "会话名称或归档状态无效。");
      return publicSession(session(record.id));
    }
    if (parts.length === 2 && method === "POST" && parts[1] === "messages") return message(record, body, signal);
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
      return control.review(record, requestId(parts[2]), body.approve, signal);
    }
    if (parts.length === 4 && parts[1] === "tasks" && parts[3] === "subscriptions") {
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
        return renderTurn(await settle(record, row, signal, true));
      }
    }
    throw new RouterError(404, "会话操作无效。");
  }

  return {
    eventKeys, secrets,
    receiveEvent: events.receive,
    eventSettings: events.settings,
    start() {
      events.initialize();
      if (existsSync(join(options.home, "router-memory", "router-memory.sqlite"))) control.start();
    },
    route(...args: Parameters<typeof handle>) {
      const result = handle(...args);
      active.add(result);
      return result.finally(() => active.delete(result));
    },
    async close() {
      await control.close();
      closing = true;
      await Promise.allSettled(active);
      store?.close();
    },
  };
}

function publicSession({ directoryIdentity: _identity, policyRevision: _revision, ...record }: MemorySession) {
  return record;
}

function formatTask(task: RouterTaskMemory) {
  const title = task.runId ? "Run #" + task.runId : "事件 #" + task.eventId;
  const status = taskLabels[task.status];
  return [title + " · " + status, task.detail || task.summary, ...task.approvals.map(({ id, title }) => "待确认 #" + id + " " + title)]
    .filter(Boolean).join("\n\n");
}
