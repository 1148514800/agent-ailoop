import { ExecutionPicker, automaticLabel, tiers, executionLabel, pinnedLabel, projectChoices, type ManualChoice } from "./conversation-execution.tsx";
import { ArrowUp, Bot, ChevronDown, Folder, MessageCircle, Sparkles } from "lucide-react";
import { GlobalOperations, GlobalScopeFields } from "./router-global.tsx";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ExecutionPolicy, RouterTaskAction, TaskActionKind } from "../shared/router-controls.ts";
import type { RouterProject } from "../shared/router.ts";
import type { RouterConversation, RouterConversationPage, RouterTaskMemory, RouterTurn } from "../shared/router-memory.ts";
import { api, ApiError, messageOf } from "./data.ts";
import { taskLabels } from "../shared/router-progress.ts";
import { TaskSubscriptions } from "./task-subscriptions.tsx";
import { TaskMarkdown } from "./task-markdown.tsx";

const path = "/router/conversations";
type SessionList = { items: RouterConversation[]; before: string | null };
type Draft = { requestId: string; content: string; executionProfile?: string; executionRevision?: string };

async function postMessage(session: string, csrf: string, draft: Draft, preview: (value: string) => void): Promise<RouterTurn> {
  const response = await fetch("/api" + path + "/" + session + "/messages", {
    method: "POST", credentials: "same-origin", body: JSON.stringify(draft),
    headers: { "content-type": "application/json", "x-console-csrf": csrf, accept: localStorage.getItem("autoloop-stream") === "off" ? "application/json" : "application/x-ndjson" },
  });
  if (!response.ok) throw new ApiError(response.status, (await response.json()).error || "消息未发送。");
  if (!response.headers.get("content-type")?.includes("application/x-ndjson")) return response.json();
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("连接中断，尚未确认最终回复。重试将核对原消息。");
      const lines = (pending + value).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const frame = JSON.parse(line);
        if (frame.turn?.requestId === draft.requestId) return frame.turn;
        if (typeof frame.answer === "string") preview(frame.answer);
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export function useConversations(csrf: string, enabled: boolean) {
  const [items, setItems] = useState<RouterConversation[]>([]);
  const [search, setSearch] = useState("");
  const [archived, setArchived] = useState(false);
  const [before, setBefore] = useState<string | null>(null);
  const generation = useRef(0);
  const list = useCallback(async (cursor: string | null, signal?: AbortSignal) => {
    const request = ++generation.current;
    const query = new URLSearchParams({ search, archived: archived ? "1" : "0" });
    if (cursor) query.set("before", cursor);
    const result = await api<SessionList>(path + "?" + query, { csrf, signal });
    if (signal?.aborted || request !== generation.current) return;
    setItems((old) => {
      if (!cursor) return result.items;
      const seen = new Set(old.map(item => item.id));
      return [...old, ...result.items.filter(item => !seen.has(item.id))];
    });
    setBefore(result.before);
  }, [csrf, search, archived]);
  useEffect(() => {
    if (!enabled) return;
    const stop = new AbortController();
    const timer = window.setTimeout(() => void list(null, stop.signal).catch(() => {}), search ? 180 : 0);
    return () => { stop.abort(); clearTimeout(timer); };
  }, [enabled, list, search]);
  return { items, search, setSearch, archived, setArchived, before,
    async update(id: string, body: { title: string } | { remove: true } | { hidden: boolean }) {
      const result = await api<RouterConversation>(path + "/" + id, { csrf, body });
      generation.current++;
      setItems(old => "remove" in body || "hidden" in body ? old.filter(item => item.id !== id) :
        old.map(item => item.id === id ? { ...item, title: result.title } : item));
    },
    loadMore: () => list(before).catch(() => {}), refresh: () => list(null).catch(() => {}) };
}

const actionTitle: Record<TaskActionKind, string> = {
  follow_up: "补充要求", resume_task: "继续任务", cancel_task: "停止任务", restart_task: "从历史重新开始",
};
const actionStatus: Record<RouterTaskAction["status"], string> = {
  confirm: "等待确认", queued: "等待交付", posting: "正在提交", unknown: "结果待核对",
  accepted: "中台已接收", blocked: "操作未提交", discarded: "已撤回",
};

function ActionSummary({ entry, review, canApprove }: {
  entry: RouterTaskAction; review(approved?: boolean): void; canApprove: boolean;
}) {
  return <div className="conversation-control-item">
    <span>{actionTitle[entry.kind]} · {actionStatus[entry.status]}{entry.runId && " · Run #" + entry.runId}</span>
    {entry.instruction && <p>{entry.instruction}</p>}
    {entry.message && <small>{entry.message}</small>}
    {entry.status === "confirm" && canApprove && <div className="conversation-control-buttons">
      <button type="button" onClick={() => review(true)}>确认操作</button>
      <button type="button" onClick={() => review(false)}>撤回操作</button>
    </div>}
    {entry.status === "unknown" && <button type="button" onClick={() => review()}>核对操作</button>}
  </div>;
}

function TaskCard({ turn, project, root, csrf, revision, policy, related }: {
  turn: RouterTurn; project?: string; root: string; csrf: string; revision: number; policy: ExecutionPolicy; related(ref: string): void;
}) {
  const [task, setTask] = useState<RouterTaskMemory | null>();
  const [detail, setDetail] = useState(false);
  const [older, setOlder] = useState<string[]>([]);
  const [historyBefore, setHistoryBefore] = useState<number | null>();
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const cursor = historyBefore === undefined ? task?.historyBefore : historyBefore;

  async function loadOlder() {
    if (!cursor || loadingHistory) return;
    setLoadingHistory(true);
    setHistoryError("");
    try {
      const page = await api<RouterTaskMemory | null>(root + "/tasks/" + turn.requestId + "?detail=1&before=" + cursor, { csrf });
      if (!page || page.historyBefore === undefined) throw new Error("暂时无法读取更早的结果。");
      setOlder((reports) => [...reports, page.detail ?? "这一页暂无详细结果。"]);
      setHistoryBefore(page.historyBefore);
    } catch (failure) { setHistoryError(messageOf(failure)); }
    finally { setLoadingHistory(false); }
  }
  const [controlRevision, refresh] = useState(0);
  const [control, setControl] = useState<TaskActionKind | null>(null);
  const [instruction, setInstruction] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [request, setRequest] = useState<string | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    const url = root + "/tasks/" + turn.requestId + (detail ? "?detail=1" : "");
    void api<RouterTaskMemory | null>(url, { csrf, signal: stop.signal }).then((value) => {
      if (!stop.signal.aborted) setTask(value);
    }, () => {
      if (!stop.signal.aborted) setTask(null);
    });
    return () => stop.abort();
  }, [csrf, root, turn.requestId, detail, revision, controlRevision, policy]);
  const pending = task?.control?.actions.some(({ status }) => ["queued", "posting", "unknown"].includes(status));
  useEffect(() => {
    if (!pending && task !== null) return;
    const timer = window.setInterval(() => refresh((old) => old + 1), 3500);
    return () => clearInterval(timer);
  }, [pending, task === null]);
  const access = task?.control;

  async function update(path: string, body: object, sent = false) {
    if (sending) return;
    setSending(true);
    setError("");
    try {
      await api(root + path, { csrf, body });
      if (sent) { setControl(null); setInstruction(""); setRequest(null); }
      refresh((old) => old + 1);
    } catch (failure) { setError(messageOf(failure)); }
    finally { setSending(false); }
  }
  return <section className="conversation-task" aria-label="Agent 任务">
    <div className="task-line">
      <strong>{access?.ref ?? "任务"} · {access?.title || turn.content}</strong>
      <span role="status" data-state={task?.status}>{task === undefined ? "正在核对" : task === null ? "暂时无法核对" : taskLabels[task.status]}</span>
    </div>
    <small>{[project, access?.assistant].filter(Boolean).join(" · ")}
      {task?.runId ? <a href={"#router/" + task.runId} aria-label="打开任务详情">Run #{task.runId}</a> : "任务事件 #" + turn.eventId}
      {access?.stage && access.stage !== task?.runId && " · 当前阶段 #" + access.stage}</small>
    {task?.assignment && <small>{task.assignment.pickedUp ? "Worker 已领取" : "计划使用"} · {task.assignment.label}</small>}
    {task?.summary && <TaskMarkdown value={task.summary} />}
    {task?.approvals.length ? <a href="#approvals">查看待确认事项</a> : null}
    {task && <button type="button" onClick={() => {
      if (loadingHistory) return;
      setDetail(!detail); setOlder([]); setHistoryBefore(undefined); setHistoryError("");
    }}>{detail ? "收起详细结果" : "展开详细结果"}</button>}
    {detail && task && (task.detail ? <TaskMarkdown value={task.detail} /> : <p>暂无可核对的详细结果。</p>)}
    {detail && task?.historyIncomplete && <p>旧版中台只能读取部分历史。</p>}
    {detail && older.map((report, index) => <TaskMarkdown key={index} value={report} />)}
    {detail && historyError && <p role="alert">{historyError}</p>}
    {detail && cursor && <button type="button" disabled={loadingHistory} onClick={() => void loadOlder()}>加载更早的结果</button>}
    {access?.executionChanged && <p>原执行配置已改变。请用当前项目的执行方案创建关联的新任务。
      {policy === "smart" && <button type="button" onClick={() => related(access.ref)}>准备关联新任务</button>}</p>}
    {access && <TaskSubscriptions rootRun={task?.runId ?? null} currentStage={access.stage} currentStatus={task ? taskLabels[task.status] : undefined} route={root + "/tasks/" + access.id + "/subscriptions"} csrf={csrf} canSubscribe={access.canFollowUp} />}
    {access && policy === "smart" && !control && <div className="conversation-control-buttons">
      {taskActionKindsFor(access).map((kind) => <button type="button" key={kind} onClick={() => {
        setControl(kind); setInstruction(""); setRequest(crypto.randomUUID()); setError("");
      }}>{actionTitle[kind]}</button>)}
    </div>}
    {control && access && policy === "smart" && <form className="conversation-control-form" onSubmit={(event) => {
      event.preventDefault();
      void update("/tasks/" + access.id + "/actions", { kind: control, requestId: request, instruction: instruction.trim() }, true);
    }}>
      {control === "cancel_task" ? <p>停止 {access.ref}。已完成的修改会保留。</p> :
        <textarea aria-label={actionTitle[control]} placeholder="输入后续要求…" value={instruction} maxLength={4000}
          onChange={(event) => setInstruction(event.target.value)} disabled={sending} />}
      <div className="conversation-control-buttons"><button disabled={sending ||
        ((control === "restart_task" || control === "follow_up") && !instruction.trim())}>
        {control === "cancel_task" ? "确认停止" : "提交"}</button>
        <button type="button" disabled={sending} onClick={() => setControl(null)}>返回</button></div>
    </form>}
    {error && <p role="alert">{error}</p>}
    {access?.actions.map((entry) => <ActionSummary key={entry.requestId} entry={entry}
      canApprove={policy === "smart"} review={(approve) => void update("/actions/" + entry.requestId, { approve })} />)}
  </section>;
}

function taskActionKindsFor(access: NonNullable<RouterTaskMemory["control"]>): TaskActionKind[] {
  const actions: TaskActionKind[] = [];
  if (access.canFollowUp) actions.push("follow_up");
  if (access.canResume) actions.push("resume_task");
  if (access.canStop) actions.push("cancel_task");
  if (access.canRestart) actions.push("restart_task");
  return actions;
}

export function ConversationPanel({ csrf, id, sidebarTitle, task, projects, reloadProjects, selected, revision, open, changed }: {
  task?: string | null; reloadProjects(): void;
  csrf: string; id: string | null; projects: RouterProject[]; selected: string; revision: number;
  sidebarTitle?: string; open(id: string): void; changed(): void;
}) {
  const [page, setPage] = useState<RouterConversationPage | null>(null);
  const [target, setTarget] = useState(() => projects.find(({ id, scope, error }) => id === selected && scope && !error));
  const [message, setMessage] = useState("");
  const [choice, setChoice] = useState<ManualChoice>();
  const [picker, setPicker] = useState(false);
  const [policy, setPolicy] = useState<ExecutionPolicy>("chat");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [recheck, setRecheck] = useState(0);
  const root = path + "/" + id;
  useEffect(() => {
    if (!id || draft) return;
    const stop = new AbortController();
    void api<RouterConversationPage>(root + (task ? "?focus=" + encodeURIComponent(task) : ""), { csrf, signal: stop.signal }).then(setPage, (failure) => {
      if (!stop.signal.aborted) setError(messageOf(failure));
    });
    return () => stop.abort();
  }, [csrf, id, root, recheck, task, draft]);
  const conversation = page?.conversation;
  const currentProject = conversation
    ? projects.find(({ id, scope, error }) => id === conversation.projectId && scope === conversation.projectScope && !error)
    : projects.find(({ id, scope, error }) => id === target?.id && scope === target.scope && !error);
  const staleTarget = !id && !!target && !currentProject;

  const mode = conversation?.policy ?? policy;
  const smart = mode === "smart" && !conversation?.global;
  const selectedChoice = currentProject && projectChoices(currentProject).find(item => item.id === choice?.executionProfile);
  const revisionForChoice = choice && currentProject?.executionRevisions?.[choice.executionProfile];
  const staleChoice = smart && !!choice && (!selectedChoice || !revisionForChoice ||
    choice.executionRevision !== revisionForChoice);
  const tier = choice?.tier && tiers[choice.tier];
  const ChoiceIcon = tier ? tier.icon : choice ? Bot : Sparkles;
  const modeLabel = tier ? tier.label : choice ? "自选" : "自动匹配";
  const selectionLabel = choice ? staleChoice ? "请重新选择执行组合" : selectedChoice ? executionLabel(selectedChoice.config) : ""
    : currentProject ? automaticLabel(currentProject) : "";
  const summary = modeLabel + " · " + selectionLabel;

  async function action(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await work(); }
    catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }

  const [preview, setPreview] = useState("");
  const created = useRef<RouterConversation | null>(null);
  const mounted = useRef(true);
  const composer = useRef<HTMLFormElement>(null);
  const follow = useRef(false);
  useEffect(() => {
    mounted.current = true;
    function scroll() { follow.current = document.documentElement.scrollHeight - innerHeight - scrollY < 120; }
    window.addEventListener("scroll", scroll);
    return () => { mounted.current = false; window.removeEventListener("scroll", scroll); };
  }, []);
  useLayoutEffect(() => {
    if (follow.current) composer.current?.scrollIntoView({ block: "nearest" });
  }, [preview, draft, page]);

  function send(again?: Draft) {
    if (!again && !draft && staleChoice) return;
    const next = again ?? draft ?? { requestId: crypto.randomUUID(), content: message.trim(),
      ...(smart && choice && { executionProfile: choice.executionProfile, executionRevision: choice.executionRevision }) };
    if (busy || staleTarget || !next.content) return;
    follow.current = true;
    composer.current?.querySelector("textarea")?.focus({ preventScroll: true });
    setDraft(next);
    setPreview("");
    if (!again && !draft) setMessage("");
    void action(async () => {
      try {
        if (!id && !created.current) {
          const record = await api<RouterConversation>(path, { csrf, body: {
            projectId: currentProject?.id ?? null, projectScope: currentProject?.scope ?? null, policy: currentProject ? policy : "chat",
          } });
          created.current = record;
          if (mounted.current) {
            setPage({ conversation: record, turns: [], before: null });
            open(record.id);
          }
        }
        const sessionId = id ?? created.current!.id;
        const turn = await postMessage(sessionId, csrf, next, setPreview);
        changed();
        if (!mounted.current) return;
        setPage(old => old && { ...old, turns: [...old.turns.filter(t => t.requestId !== turn.requestId), turn] });
        setDraft(null);
        setPreview("");
      } catch (failure) {
        setPreview("");
        if (failure instanceof ApiError && [400, 401, 403, 404].includes(failure.status)) {
          setDraft(null);
          if (!again && !failure.message.includes("凭据")) setMessage(old => old || next.content);
        }
        throw failure;
      }
    });
  }

  function edit(body: { title: string } | { archived: boolean } | { policy: ExecutionPolicy }) {
    void action(async () => {
      await api(root, { csrf, body });
      setTitle(null);
      setRecheck((value) => value + 1);
      changed();
    });
  }

  const pending = page?.turns.some(({ status }) => status === "thinking") ?? false;
  const recovering = page?.turns.some(({ operations }) => operations?.some(({ status }) =>
    ["approved", "queued", "posting", "unknown"].includes(status))) ?? false;
  useEffect(() => {
    if ((!pending && !recovering) || busy) return;
    const timer = window.setInterval(() => setRecheck((value) => value + 1), 2500);
    return () => clearInterval(timer);
  }, [pending, recovering, busy]);

  const ModeIcon = mode === "smart" ? Sparkles : MessageCircle;
  const strategy = <label className="compose-choice mode-choice" data-smart={mode === "smart"}
    title={!currentProject ? "选择项目后可开启智能执行" : mode === "smart" ? "根据需要交给助手执行" : "仅聊天，不执行任务"}>
    <ModeIcon size={15} aria-hidden="true" />
    <span aria-hidden="true">{mode === "smart" ? "智能执行" : "仅聊天"}</span>
    <ChevronDown size={13} aria-hidden="true" />
    <select aria-label="执行策略" value={mode}
      disabled={busy || !!draft || staleTarget || conversation?.archived != null || (!currentProject && mode === "chat")}
      onChange={(event) => {
        const next = event.target.value as ExecutionPolicy;
        setChoice(undefined);
        if (conversation) edit({ policy: next }); else setPolicy(next);
      }}>
      <option value="chat">仅聊天</option><option value="smart">智能执行</option>
    </select>
  </label>;
  return <section className={"conversation-panel " + (id || draft ? "chat-thread" : "chat-start")} aria-label="持续会话工作台">
    {(id || !draft) && <header>
      {!id && <img src="/mark.svg" alt="" width="44" height="44" />}
      <h1>{sidebarTitle ?? conversation?.title ?? (id ? "正在读取会话…" : "今天想做什么？")}</h1>
      {!id && <p className="muted">直接聊天，或选择项目后交给助手执行。</p>}
      {conversation ? <>
        <span>{currentProject?.name ?? (conversation.global ? "全局会话" : conversation.projectId ? conversation.projectId + "（原项目）" : "普通聊天")}</span>
        {title === null ? <button type="button" onClick={() => setTitle(sidebarTitle ?? conversation.title)}>重命名</button> :
          <form onSubmit={(event) => { event.preventDefault(); edit({ title }); }}>
            <input aria-label="会话名称" maxLength={100} value={title} onChange={(event) => setTitle(event.target.value)} />
            <button disabled={busy || !title.trim()}>保存名称</button>
          </form>}
        <button type="button" disabled={busy} onClick={() => edit({ archived: conversation.archived === null })}>
          {conversation.archived === null ? "归档会话" : "恢复会话"}
        </button>
      </> : null}
      {id && conversation && !conversation.global && strategy}
    </header>}
    {conversation?.global && conversation.archived === null && <GlobalScopeFields projects={projects} value={conversation.global} busy={busy}
      save={(scope) => void action(async () => {
        await api(root + "/scope", { csrf, body: scope });
        setRecheck((value) => value + 1);
        changed();
      })} />}
    {error && <p role="alert">{error}</p>}
    {page?.before && <button type="button" disabled={busy} onClick={() => void action(async () => {
      const previous = await api<RouterConversationPage>(root + "?before=" + page.before, { csrf });
      setPage({ ...previous, turns: [...previous.turns, ...page.turns] });
    })}>更早的消息</button>}
    <div className="conversation-messages">
      {page?.turns.filter(turn => turn.requestId !== draft?.requestId).map((turn) => <article key={turn.requestId} data-request-id={turn.requestId} className="conversation-turn">
        <div className="conversation-user"><p>{turn.content}</p></div>
        {turn.relatedRef && <small>关联原任务 {turn.relatedRef}</small>}
        {turn.answer && <div className="conversation-answer"><small><Bot size={16} />Autoloop</small><TaskMarkdown value={turn.answer} /></div>}
        {conversation?.global && conversation.archived === null && turn.answer?.includes("还有更多记录") &&
          <a href={"#router?global=tasks&scope=" + encodeURIComponent(conversation.id)}>打开此会话的全局任务</a>}
        {!!turn.sources?.length && <details><summary>召回来源</summary>
          <ul>{turn.sources.slice(0, 12).map(({ project, session, ref, at, kind }) =>
            <li key={session + ref + at}>
              <a href={"#router?conversation=" + encodeURIComponent(session) + (kind === "task" ? "&ref=" + ref : "")}>{project} · {ref}</a>
              {" · "}{new Date(at).toLocaleString()}
            </li>)}</ul>
        </details>}
        {turn.autoTier && <small className="tier-decision"><Sparkles size={14} />
          自动匹配 · {turn.autoTier === "fast" ? "简单任务" : "复杂任务"} · {tiers[turn.autoTier].label}
        </small>}
        {turn.eventId !== null && <TaskCard turn={turn} project={currentProject?.name ?? conversation?.projectId ?? undefined} root={root} csrf={csrf} revision={revision + recheck}
          policy={conversation?.archived === null ? conversation.policy : "chat"}
          related={(ref) => { setChoice(undefined); setMessage("请发起独立新任务，关联任务 " + ref + "。新的执行目标："); }} />}
        {turn.operations && <GlobalOperations items={turn.operations} projects={projects} busy={busy} archived={conversation?.archived !== null} reconsider={setMessage}
          submit={(selected) => void action(async () => {
            await api(root + "/coordinate/" + turn.requestId, { csrf, body: selected ? { selected } : {} });
            setRecheck((value) => value + 1);
            changed();
          })} />}
        {turn.action && <ActionSummary entry={turn.action} canApprove={conversation?.policy === "smart" && conversation.archived === null}
          review={(approve) => void action(async () => {
            await api(root + "/actions/" + turn.action!.requestId, { csrf, body: { approve } });
            setRecheck((value) => value + 1);
          })} />}
        {turn.executionProfile && turn.executionRevision && ["ready", "cancelled", "blocked", "error"].includes(turn.status) &&
          <p className="muted">{pinnedLabel(currentProject, turn.executionProfile, turn.executionRevision)}</p>}
        {turn.status === "thinking" && <p role="status">正在处理消息</p>}
        {["ready", "checking", "unknown", "blocked", "cancelled"].includes(turn.status) && <button type="button" disabled={busy}
          onClick={() => void action(async () => {
            await api(root + "/tasks/" + turn.requestId, { csrf, body: {} });
            setRecheck((value) => value + 1);
          })}>{turn.status === "ready" ? (turn.answer ? "确认并派发" : "继续原请求") : turn.status === "blocked" || turn.status === "cancelled" ? "重试原派发" : "核对原任务"}</button>}
        {turn.status === "error" && turn === page.turns.at(-1) && conversation?.archived === null && <button type="button" disabled={busy || !!draft}
          onClick={() => send({ requestId: turn.requestId, content: turn.content, executionProfile: turn.executionProfile, executionRevision: turn.executionRevision })}>重试原消息</button>}
      </article>)}
      {draft && <div className="conversation-turn" aria-busy={busy}>
        <div className="conversation-user"><p>{draft.content}</p></div>
        <div className="conversation-answer" role="status">
          <small><Bot size={16} />Autoloop</small>
          {busy ? <p className="live-answer">{preview || "正在思考…"}</p> :
            <p>发送未确认。可以用原请求重试。</p>}
        </div>
      </div>}
    </div>
    {(!id || conversation?.archived === null) && <form className="conversation-compose" ref={composer} onSubmit={(event) => { event.preventDefault(); send(); }}>
      {smart && currentProject && !draft && <button type="button" className="execution-summary"
        data-stale={staleChoice} disabled={busy} title={summary} aria-label={"选择执行助手 · " + summary}
        onClick={() => setPicker(true)}>
        <ChoiceIcon size={16} /><strong>{modeLabel}</strong><span>{selectionLabel}</span><ChevronDown size={14} />
      </button>}
      <textarea aria-label="会话消息" placeholder={id ? "继续对话…" : "输入问题或任务，Shift + Enter 换行"} maxLength={4000} value={message}
        onChange={(event) => setMessage(event.target.value)}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          if (!pending && !draft && !event.repeat) send();
        }} />

      {staleTarget && <small role="alert" className="workspace-warning">项目工作区已变更或暂不可用，请重新选择项目。</small>}
      {!id && !draft && <div className="compose-options">
        <label className="compose-choice workspace-choice" data-bound={!!currentProject} title={currentProject?.name ?? "选择项目工作区"}>
          <Folder size={16} aria-hidden="true" />
          <span aria-hidden="true">{currentProject?.name ?? "选择项目"}</span>
          <ChevronDown size={13} aria-hidden="true" />
          <select aria-label="会话项目" value={staleTarget ? "!" : currentProject?.id ?? ""} onChange={(event) => {
            setChoice(undefined);
            setTarget(projects.find(project => project.id === event.target.value));
            setPolicy("chat");
          }}>
            {staleTarget && <option value="!" disabled>请重新选择工作区</option>}
            <option value="">普通聊天（不绑定项目）</option>
            {projects.filter(({ scope, error }) => !!scope && !error).map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
          </select>
        </label>
        {strategy}
      </div>}
      <button type="submit" aria-label={draft && !busy ? "重试发送" : "发送消息"}
        disabled={busy || pending || staleTarget || (staleChoice && !draft) || (!message.trim() && !draft)}>{draft && !busy ? "重试发送" : <ArrowUp size={19} />}</button>
    </form>}
    {smart && currentProject && picker && <ExecutionPicker key={currentProject.scope} project={currentProject}
      act={(path, body) => api(path, { csrf, body })} changed={reloadProjects} selected={choice}
      choose={value => { setChoice(value); setPicker(false); }} close={() => setPicker(false)} />}
  </section>;
}
