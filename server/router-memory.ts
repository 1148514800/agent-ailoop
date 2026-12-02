import { createHash } from "node:crypto";
import type { RouterConversation, RouterConversationPage, RouterTaskMemory, RouterTurn } from "../shared/router-memory.ts";
import { ROUTER_MESSAGE_LIMIT } from "../shared/router.ts";
import type { ExecuteDecision } from "../shared/router.ts";
import type { Hub } from "./hub.ts";
import { buildRouterContext, cleanMemory, mentionedRuns, relevantTasks } from "./router-context.ts";
import { openRouterMemory } from "./router-memory-store.ts";
import type { StoredTurn } from "./router-memory-store.ts";
import { DispatchUnknown, type RouterHandler } from "./router-dispatch.ts";
import { taskLabels } from "../shared/router-progress.ts";
import { classify, RouterError } from "./router.ts";
import type { RouterModelConfig } from "./router.ts";
import { validProject } from "./router-rule-config.ts";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX = Number.MAX_SAFE_INTEGER;
type Prepared = { execution: ExecuteDecision; proposal?: string };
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
}) {
  let store: ReturnType<typeof openRouterMemory> | undefined;
  let closing = false;
  const db = () => {
    if (closing) throw new RouterError(503, "控制台正在关闭。");
    try { return store ??= openRouterMemory(options.home); }
    catch { throw new RouterError(503, "无法打开会话数据库，请检查本机数据目录及权限。"); }
  };
  const active = new Set<Promise<unknown>>();
  async function secrets(modelKey?: string) {
    const hub = await options.loadHub().catch(() => null);
    return [modelKey, hub?.owner, hub?.source?.key, ...(hub?.secrets ?? []), ...await options.modelKeys()]
      .filter((key): key is string => !!key);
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
  const task = (record: ReturnType<typeof session>, row: StoredTurn, signal: AbortSignal, detailed: boolean) =>
    record.projectScope && row.hubIdentity ? options.router.memoryTask(
      { requestId: row.dispatchId, projectScope: record.projectScope, hubIdentity: row.hubIdentity, eventId: row.eventId, runId: row.runId },
      signal, detailed,
    ).catch(() => null) : Promise.resolve(null);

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
          if (database.session(record.id)?.archived !== null) throw new RouterError(409, "会话已归档。");
          await project(record);
        };
        await authorize();
        const result = await options.router.memorySubmit(
          { ...await project(record), requestId: row.dispatchId, message: prepared.proposal ?? row.content, executionProfile: "auto" },
          signal, prepared.execution, row.hubIdentity!, authorize, () => {
            if (!database.startDispatch(row.requestId)) throw new DispatchUnknown();
            posted = true;
          },
        );
        if (result.action !== "execute") throw new Error("Unexpected Router decision");
        accepted = true;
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
    return confirmed
      ? database.complete(row.requestId, confirmed.eventId, confirmed.runId, null)
      : database.complete(row.requestId, null, null, "中台尚未确认提交结果。可再次核对原请求。");
  }

  async function message(record: ReturnType<typeof session>, body: Record<string, unknown>, signal: AbortSignal) {
    requireFields(body, "requestId", "content", "allowExecution");
    const id = requestId(body.requestId);
    if (typeof body.content !== "string" || !body.content.trim() || !body.content.isWellFormed() ||
        [...body.content].length > ROUTER_MESSAGE_LIMIT || typeof body.allowExecution !== "boolean") {
      throw new RouterError(400, "请输入 1 到 4000 字的消息。");
    }
    const allowed = body.allowExecution;
    const original = body.content.trim();
    const privateValues = await secrets();
    const content = cleanMemory(original, privateValues);
    if (content !== original) throw new RouterError(400, "消息包含可能的凭据，请移除后重试。");
    const digest = createHash("sha256").update(JSON.stringify([content, allowed])).digest("hex");
    const database = db();
    let { entry, claimed } = database.begin(record.id, id, digest, content, allowed);
    if (claimed) {
      try {
        const config = await options.config();
        if (content.includes(config.key)) throw new RouterError(400, "消息包含本机凭据，请移除后重试。");
        privateValues.push(config.key);
        const previous = database.page(record.id, entry.sequence, 12).reverse();
        const candidates = database.linked(record.id, entry.sequence);
        for (const id of mentionedRuns(content)) {
          if (candidates.some(({ runId }) => runId === id)) continue;
          const mentioned = database.byRun(record.id, id, entry.sequence);
          if (mentioned) candidates.push(mentioned);
        }
        const linked = relevantTasks(content, candidates);
        const tasks = await Promise.all(linked.map(async (turn) => ({ turn, task: await task(record, turn, signal, false) })));
        const context = buildRouterContext({ turns: previous, tasks, secrets: privateValues, model: config.model, allowExecution: allowed && !!record.projectId });
        const decision = await (options.model ?? classify)(config, content, signal, fetch, undefined, [], true, context);
        signal.throwIfAborted();
        let answer: string | null = null;
        let stored: Prepared | null = null;
        let identity: string | null = null;
        if (decision.action === "reply") answer = cleanMemory(decision.answer, privateValues);
        else if (decision.action === "query_task") {
          const chosen = linked.find((turn) => "T" + turn.sequence === decision.task_ref);
          const result = chosen && await task(record, chosen, signal, true);
          answer = result ? cleanMemory(formatTask(result), privateValues) : "目前无法核对该任务的真实状态或结果。请检查中台连接和历史记录。";
        } else if (!allowed || !record.projectId) {
          answer = "发起新任务需要绑定项目，并明确勾选允许本条消息派发。";
        } else {
          await project(record);
          identity = await options.router.memoryTarget();
          const { task: description, ...execution } = decision;
          if (description && cleanMemory(description, privateValues) !== description) {
            throw new RouterError(400, "任务描述包含可能的凭据，请改写为单条明确任务。");
          }
          const proposal = description && description !== content ? description : undefined;
          stored = { execution, proposal };
          if (proposal) answer = "请确认是否派发以下任务描述：\n\n" + proposal;
        }
        entry = database.decide(id, entry.lease, stored ? "ready" : "done", answer, stored && JSON.stringify(stored), identity);
      } catch (error) {
        entry = database.decide(id, entry.lease, "error", error instanceof RouterError
          ? cleanMemory(error.message, privateValues) : "暂时无法完成本次会话请求，可重试原消息。", null, null);
      }
    }
    return publicTurn(await settle(record, entry, signal));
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
      requireFields(body, "projectId", "projectScope");
      if (body.projectId === null || body.projectId === undefined) {
        if (body.projectScope != null) throw new RouterError(400, "无项目会话不能指定项目身份。");
        return publicSession(db().create(null, null, null));
      }
      if (!validProject(body.projectId) || typeof body.projectScope !== "string" || !/^[a-f0-9]{64}$/.test(body.projectScope)) {
        throw new RouterError(400, "项目身份不正确。");
      }
      const identity = await options.router.memoryProject(body.projectId, body.projectScope);
      return publicSession(db().create(body.projectId, body.projectScope, identity));
    }
    const record = session(requestId(parts[0]));
    if (parts.length === 1 && method === "GET") {
      const entries = db().page(record.id, Number(cursor) || MAX, pageSize + 1);
      return { conversation: publicSession(record), turns: entries.slice(0, pageSize).reverse().map(publicTurn),
        before: entries.length > pageSize ? entries[pageSize - 1].sequence : null } satisfies RouterConversationPage;
    }
    if (parts.length === 1 && method === "POST") {
      requireFields(body, "title", "archived");
      if (typeof body.title === "string" && body.archived === undefined && body.title.trim() && body.title.length <= 100 && body.title.isWellFormed()) {
        db().rename(record.id, cleanMemory(body.title.trim(), await secrets()));
      } else if (typeof body.archived === "boolean" && body.title === undefined) db().archive(record.id, body.archived);
      else throw new RouterError(400, "会话名称或归档状态无效。");
      return publicSession(session(record.id));
    }
    if (parts.length === 2 && method === "POST" && parts[1] === "messages") return message(record, body, signal);
    if (parts.length === 3 && parts[1] === "tasks") {
      const row = db().turn(requestId(parts[2]));
      if (!row || row.sessionId !== record.id) throw new RouterError(404, "该任务不属于当前会话。");
      if (method === "GET" && row.eventId !== null) {
        const result = await task(record, row, signal, url.searchParams.get("detail") === "1");
        if (!result) return null;
        const privateValues = await secrets();
        return { ...result, summary: cleanMemory(result.summary, privateValues),
          ...(result.detail && { detail: cleanMemory(result.detail, privateValues) }),
          approvals: result.approvals.map((approval) => ({ ...approval, title: cleanMemory(approval.title, privateValues) })) };
      }
      if (method === "POST" && ["ready", "checking", "unknown", "blocked", "cancelled"].includes(row.status)) {
        requireFields(body);
        return publicTurn(await settle(record, row, signal, true));
      }
    }
    throw new RouterError(404, "会话操作无效。");
  }

  return {
    route(...args: Parameters<typeof handle>) {
      const result = handle(...args);
      active.add(result);
      return result.finally(() => active.delete(result));
    },
    async close() {
      closing = true;
      await Promise.allSettled(active);
      store?.close();
    },
  };
}

function publicSession({ directoryIdentity: _identity, ...record }: RouterConversation & { directoryIdentity: string | null }) {
  return record;
}

function formatTask(task: RouterTaskMemory) {
  const title = task.runId ? "Run #" + task.runId : "事件 #" + task.eventId;
  const status = taskLabels[task.status];
  return [title + " · " + status, task.detail || task.summary, ...task.approvals.map(({ id, title }) => "待确认 #" + id + " " + title)]
    .filter(Boolean).join("\n\n");
}
