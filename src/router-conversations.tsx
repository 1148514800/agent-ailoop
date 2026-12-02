import { useCallback, useEffect, useState } from "react";
import type { RouterProject } from "../shared/router.ts";
import type { RouterConversation, RouterConversationPage, RouterTaskMemory, RouterTurn } from "../shared/router-memory.ts";
import { api, messageOf } from "./data.ts";
import { TaskMarkdown } from "./task-markdown.tsx";

const path = "/router/conversations";
type SessionList = { items: RouterConversation[]; before: string | null };
type Draft = { requestId: string; content: string; allowExecution: boolean };

export function useConversations(csrf: string, enabled: boolean) {
  const [items, setItems] = useState<RouterConversation[]>([]);
  const [search, setSearch] = useState("");
  const [archived, setArchived] = useState(false);
  const [before, setBefore] = useState<string | null>(null);
  const list = useCallback(async (cursor: string | null, signal?: AbortSignal) => {
    const query = new URLSearchParams({ search, archived: archived ? "1" : "0" });
    if (cursor) query.set("before", cursor);
    const result = await api<SessionList>(path + "?" + query, { csrf, signal });
    if (signal?.aborted) return;
    setItems((old) => cursor ? [...old, ...result.items.filter(({ id }) => !old.some((entry) => entry.id === id))] : result.items);
    setBefore(result.before);
  }, [csrf, search, archived]);
  useEffect(() => {
    if (!enabled) return;
    const stop = new AbortController();
    void list(null, stop.signal).catch(() => {});
    return () => stop.abort();
  }, [enabled, list]);
  return { items, search, setSearch, archived, setArchived, before,
    loadMore: () => list(before).catch(() => {}), refresh: () => list(null).catch(() => {}) };
}

export function ConversationSidebar({ list, active, projects, open }: {
  list: ReturnType<typeof useConversations>; active: string | null; projects: RouterProject[]; open(id: string): void;
}) {
  const groups = new Map<string, RouterConversation[]>();
  for (const item of list.items) {
    const label = item.projectId ? projects.find(({ id, scope }) => id === item.projectId && scope === item.projectScope)?.name ??
      item.projectId + "（原项目）" : "普通聊天";
    groups.set(label, [...(groups.get(label) ?? []), item]);
  }
  return <section className="conversation-rail" aria-label="历史会话">
    <input type="search" aria-label="搜索会话" placeholder="搜索会话" value={list.search} onChange={(event) => list.setSearch(event.target.value)} />
    <label><input type="checkbox" checked={list.archived} onChange={(event) => list.setArchived(event.target.checked)} /> 已归档</label>
    {[...groups].map(([title, entries]) => <div key={title} className="conversation-group">
      <small>{title}</small>
      {entries.map((item) => <button key={item.id} type="button" className="rail-command" aria-current={active === item.id ? "page" : undefined}
        title={item.title} onClick={() => open(item.id)}>{item.title}</button>)}
    </div>)}
    {list.before && <button type="button" onClick={list.loadMore}>更多会话</button>}
  </section>;
}

const taskLabels: Record<string, string> = {
  done: "已完成", claimed: "执行中", queued: "排队中", unknown: "执行状态待核对",
  nothing: "无需处理", cancelled: "已停止", paused: "规则已暂停", unmatched: "事件未匹配规则",
};

function TaskCard({ turn, root, csrf, revision }: { turn: RouterTurn; root: string; csrf: string; revision: number }) {
  const [task, setTask] = useState<RouterTaskMemory | null>();
  const [detail, setDetail] = useState(false);
  useEffect(() => {
    const stop = new AbortController();
    const url = root + "/tasks/" + turn.requestId + (detail ? "?detail=1" : "");
    void api<RouterTaskMemory | null>(url, { csrf, signal: stop.signal }).then(setTask, () => {
      if (!stop.signal.aborted) setTask(null);
    });
    return () => stop.abort();
  }, [csrf, root, turn.requestId, detail, revision]);
  return <section className="conversation-task" aria-label="Agent 任务">
    <strong>{task?.runId ? "Run #" + task.runId : "任务事件 #" + turn.eventId}</strong>
    <span role="status">{task === undefined ? "正在核对" : task === null ? "暂时无法核对" : task.approvals.length ? "待确认" : taskLabels[task.status] ?? "暂时无法核对"}</span>
    {task?.summary && <TaskMarkdown value={task.summary} />}
    {task?.approvals.length ? <a href="#approvals">查看待确认事项</a> : null}
    {task?.runId && <a href={"#router/" + task.runId}>打开任务详情</a>}
    {task && <button type="button" onClick={() => setDetail(!detail)}>{detail ? "收起详细结果" : "展开详细结果"}</button>}
    {detail && task && (task.detail ? <TaskMarkdown value={task.detail} /> : <p>暂无可核对的详细结果。</p>)}
  </section>;
}

export function ConversationPanel({ csrf, id, projects, selected, revision, open, changed }: {
  csrf: string; id: string | null; projects: RouterProject[]; selected: string; revision: number;
  open(id: string): void; changed(): void;
}) {
  const [page, setPage] = useState<RouterConversationPage | null>(null);
  const [target, setTarget] = useState(projects.some(({ id, scope, error }) => id === selected && scope && !error) ? selected : "");
  const [message, setMessage] = useState("");
  const [permit, setPermit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [recheck, setRecheck] = useState(0);
  const root = path + "/" + id;
  useEffect(() => {
    if (!id) return;
    const stop = new AbortController();
    void api<RouterConversationPage>(root, { csrf, signal: stop.signal }).then(setPage, (failure) => {
      if (!stop.signal.aborted) setError(messageOf(failure));
    });
    return () => stop.abort();
  }, [csrf, id, root, recheck]);
  const conversation = page?.conversation;
  const currentProject = conversation
    ? projects.find(({ id, scope, error }) => id === conversation.projectId && scope === conversation.projectScope && !error)
    : projects.find(({ id, scope, error }) => id === target && scope && !error);

  async function action(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await work(); }
    catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }

  function send(again?: Draft) {
    const next = again ?? draft ?? { requestId: crypto.randomUUID(), content: message.trim(), allowExecution: permit };
    if (!next.content) return;
    setDraft(next);
    void action(async () => {
      const record = id ? null : await api<RouterConversation>(path, { csrf, body: {
        projectId: currentProject?.id ?? null, projectScope: currentProject?.scope ?? null,
      } });
      const sessionId = record?.id ?? id;
      if (!sessionId) return;
      try { await api(path + "/" + sessionId + "/messages", { csrf, body: next }); }
      finally { if (record) open(record.id); }
      setDraft(null);
      setMessage("");
      setPermit(false);
      setRecheck((value) => value + 1);
      changed();
    });
  }

  function edit(body: { title: string } | { archived: boolean }) {
    void action(async () => {
      await api(root, { csrf, body });
      setTitle(null);
      setRecheck((value) => value + 1);
      changed();
    });
  }

  const pending = page?.turns.some(({ status }) => status === "thinking") ?? false;
  useEffect(() => {
    if (!pending || busy) return;
    const timer = window.setInterval(() => setRecheck((value) => value + 1), 2500);
    return () => clearInterval(timer);
  }, [pending, busy]);

  return <section className="conversation-panel" aria-label="持续会话工作台">
    <header>
      <h1>{conversation?.title ?? "新建会话"}</h1>
      {conversation ? <>
        <span>{currentProject?.name ?? (conversation.projectId ? conversation.projectId + "（原项目）" : "普通聊天")}</span>
        {title === null ? <button type="button" onClick={() => setTitle(conversation.title)}>重命名</button> :
          <form onSubmit={(event) => { event.preventDefault(); edit({ title }); }}>
            <input aria-label="会话名称" maxLength={100} value={title} onChange={(event) => setTitle(event.target.value)} />
            <button disabled={busy || !title.trim()}>保存名称</button>
          </form>}
        <button type="button" disabled={busy} onClick={() => edit({ archived: conversation.archived === null })}>
          {conversation.archived === null ? "归档会话" : "恢复会话"}
        </button>
      </> : !id && <label>会话项目 <select value={target} onChange={(event) => { setTarget(event.target.value); setPermit(false); }}>
        <option value="">普通聊天（不绑定项目）</option>
        {projects.filter(({ scope, error }) => !!scope && !error).map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
      </select></label>}
    </header>
    {error && <p role="alert">{error}</p>}
    {page?.before && <button type="button" disabled={busy} onClick={() => void action(async () => {
      const previous = await api<RouterConversationPage>(root + "?before=" + page.before, { csrf });
      setPage({ ...previous, turns: [...previous.turns, ...page.turns] });
    })}>更早的消息</button>}
    <div className="conversation-messages">
      {!page?.turns.length && !id && <p className="muted">在这里继续对话，或为项目发起任务并查询结果。</p>}
      {page?.turns.map((turn) => <article key={turn.requestId} className="conversation-turn">
        <div className="conversation-user"><small>你</small><p>{turn.content}</p></div>
        {turn.answer && <div className="conversation-answer"><small>Router</small><TaskMarkdown value={turn.answer} /></div>}
        {turn.eventId !== null && <TaskCard turn={turn} root={root} csrf={csrf} revision={revision} />}
        {turn.status === "thinking" && <p role="status">正在处理消息</p>}
        {["ready", "checking", "unknown"].includes(turn.status) && <button type="button" disabled={busy}
          onClick={() => void action(async () => {
            await api(root + "/tasks/" + turn.requestId, { csrf, body: {} });
            setRecheck((value) => value + 1);
          })}>{turn.status === "ready" ? (turn.answer ? "确认并派发" : "继续原请求") : "核对原任务"}</button>}
        {turn.status === "error" && turn === page.turns.at(-1) && conversation?.archived === null && <button type="button" disabled={busy || !!draft}
          onClick={() => send({ requestId: turn.requestId, content: turn.content, allowExecution: turn.allowExecution })}>重试原消息</button>}
      </article>)}
    </div>
    {(!id || conversation?.archived === null) && <form className="conversation-compose" onSubmit={(event) => { event.preventDefault(); send(); }}>
      <textarea aria-label="会话消息" placeholder="输入下一条消息…" maxLength={4000} value={message} disabled={busy || !!draft}
        onChange={(event) => setMessage(event.target.value)} />
      <label><input type="checkbox" checked={permit} disabled={!currentProject || busy || !!draft} onChange={(event) => setPermit(event.target.checked)} /> 允许本条消息发起新的项目任务</label>
      <button type="submit" disabled={busy || pending || (!message.trim() && !draft)}>{draft && !busy ? "重试发送" : "发送消息"}</button>
    </form>}
  </section>;
}
