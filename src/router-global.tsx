import { useEffect, useState } from "react";
import type { GlobalOperation, GlobalScope, GlobalTaskPage } from "../shared/router-global.ts";
import type { RouterProject } from "../shared/router.ts";
import { taskLabels } from "../shared/router-progress.ts";
import { api, messageOf } from "./data.ts";

export function GlobalWorkbench({ csrf, projects, revision, scope, open, create }: {
  csrf: string; projects: RouterProject[]; revision: number; scope?: string; open(id: string, task?: string): void; create(): void;
}) {
  const [project, setProject] = useState("");
  const [state, setState] = useState("");
  const [history, setHistory] = useState(false);
  const [search, setSearch] = useState("");
  const [before, setBefore] = useState<string | null>(null);
  const [page, setPage] = useState<GlobalTaskPage | null>(null);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 3000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    const params = new URLSearchParams({ project, state, search, ...(history && { binding: "history" }), ...(before && { before }), ...(scope && { scope }) });
    const timer = window.setTimeout(() => {
      void api<GlobalTaskPage>("/router/conversations/global-tasks?" + params, { csrf, signal: abort.signal })
        .then((data) => { setPage(data); setError(""); }, (failure) => {
          if (!abort.signal.aborted) { setPage(null); setError(messageOf(failure)); }
        });
    }, 180);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [csrf, project, state, search, before, revision, scope, tick, history]);

  return <section className="conversation-panel" aria-label="全局任务工作台">
    <header><h1>全局任务</h1><button onClick={create}>新建全局会话</button></header>
    <div className="global-filters">
      <label>项目 <select value={project} onChange={(e) => { setProject(e.target.value); setBefore(null); }}>
        <option value="">全部项目</option>{projects.filter(({ id }) => !scope || page?.projectIds?.includes(id)).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>状态 <select value={state} onChange={(e) => { setState(e.target.value); setBefore(null); }}>
        <option value="">全部状态</option><option value="active">进行中</option><option value="attention">待确认</option>
        <option value="running">执行中</option><option value="event">等待外部事件</option><option value="unverified">状态待核对</option>
        {Object.entries(taskLabels).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
      </select></label>
      <label>项目绑定 <select value={history ? "history" : "current"} onChange={(e) => { setHistory(e.target.value === "history"); setBefore(null); }}><option value="current">当前绑定</option><option value="history">历史绑定</option></select></label>
      <label>搜索 <input value={search} onChange={(e) => { setSearch(e.target.value); setBefore(null); }} placeholder="任务目标、结果或 T 编号" /></label>
    </div>
    {error && <p role="alert">{error}</p>}
    {page && !page.connected && <p role="status">中台状态待同步，已保存的结果仅供参考。</p>}
    {page && <p aria-label="任务统计">
      可见项目 {scope ? page.stats.visibleProjects : projects.length} 个 · 匹配 {page.stats.total} 项任务 · 本页 {page.items.length} 项
      {page.next && " · 还有更多记录"}<br />
      {page.connected && <>执行中 {page.stats.running} · 排队或待执行 {page.stats.queued} · 待审批 {page.stats.approval}
        {" · 需人工核对 "}{page.stats.review}{" · 已完成 "}{page.stats.completed}{" · "}</>}
      状态待核对 {page.stats.unverified}<br />
      等待事件 {page.stats.event} 项任务，可与执行状态重叠 · 待确认事项 {page.stats.confirmationItems} 项
    </p>}
    <div className="global-task-list">
      {page?.items.map((task) => <article className="conversation-turn" key={task.id}>
        <button className="project-name" onClick={() => open(task.session, task.id)}>{task.ref} · {task.historicalBinding && "历史绑定 · "}{projects.find(({ id }) => id === task.project)?.name ?? task.project}</button>
        <p>{task.objective}</p>
        <small>{task.status === "unverified" ? "状态待核对 · 上次记录 " + new Date(task.updated).toLocaleString() : taskLabels[task.status]}
          {task.approvals > 0 && " · 等待审批 " + task.approvals}
          {task.waiting > 0 && " · 等待事件 " + task.waiting}
          {task.proposals > 0 && " · 待确认订阅 " + task.proposals}
          {task.assistant && " · " + task.assistant}
          {task.plan && " · " + task.plan}</small>
        {task.summary && <p>{task.stale && "上次核对摘要："}{task.summary}</p>}
      </article>)}
      {page && !page.items.length && <p>没有匹配的任务。</p>}
    </div>
    {(page?.next || before) && <div className="global-filters">
      {before && <button onClick={() => setBefore(null)}>回到最新</button>}
      {page?.next && <button onClick={() => setBefore(page.next)}>下一页</button>}
    </div>}
  </section>;
}

export function GlobalScopeFields({ projects, value, save, busy }: {
  projects: RouterProject[]; value: GlobalScope; save(value: GlobalScope): void; busy: boolean;
}) {
  const [scope, setScope] = useState(value);
  const [editing, setEditing] = useState(false);
  const current = editing ? scope : value;
  return <div className="global-scope">
    {!editing ? <button onClick={() => { setScope(value); setEditing(true); }}>项目范围与执行授权</button> :
      <fieldset disabled={busy}>
        <legend>项目范围与执行授权</legend>
        {projects.filter(({ scope: binding, error }) => binding && !error).map(({ id, name }) => <div className="global-filters" key={id}>
          <label><input type="checkbox" checked={current.projects.includes(id)} onChange={(event) => {
            const checked = event.target.checked;
            setScope((old) => ({ projects: checked ? [...old.projects, id] : old.projects.filter((item) => item !== id),
              execution: checked ? old.execution : old.execution.filter((item) => item !== id) }));
          }} />可见 · {name}</label>
          <label><input type="checkbox" checked={current.execution.includes(id)} disabled={!current.projects.includes(id)} onChange={(event) => {
            const checked = event.target.checked;
            setScope((old) => ({ ...old, execution: checked ? [...old.execution, id] : old.execution.filter((item) => item !== id) }));
          }} />允许智能执行</label>
        </div>)}
        <button onClick={() => { save(current); setEditing(false); }}>保存项目范围</button>{" "}
        <button onClick={() => setEditing(false)}>取消</button>
      </fieldset>}
  </div>;
}

const operationLabel: Record<string, string> = {
  proposed: "等待确认", approved: "已确认，等待自动提交", queued: "等待提交", posting: "等待中台回执", unknown: "结果待核对",
  accepted: "中台已接收", cancelled: "已撤回", discarded: "已撤回", blocked: "暂不能执行", confirm: "待确认",
};

export function GlobalOperations({ items, projects, busy, archived, submit, reconsider }: {
  items: GlobalOperation[]; projects: RouterProject[]; busy: boolean; archived: boolean; submit(selected?: string[]): void; reconsider(objective: string): void;
}) {
  const [removed, setRemoved] = useState<string[]>([]);
  const proposed = items.filter(({ status }) => status === "proposed");
  return <div className="global-operations">
    {items.map((op) => <article key={op.id}>
      <strong>{projects.find(({ id }) => id === op.project)?.name ?? op.project} · {
        { execute: "新任务", resume_task: "继续任务", follow_up: "补充要求", cancel_task: "停止任务" }[op.kind]}</strong>
      <p>{op.objective}</p>
      <small>{op.plan} · {operationLabel[op.status] ?? op.status}</small>
      {op.reason && <p>{op.reason}</p>}
      {op.status === "blocked" && !archived && <button type="button" disabled={busy}
        onClick={() => reconsider("请重新生成项目 " + op.project + " 的协调方案。原操作：" +
          ({ execute: "新任务", resume_task: "继续任务", follow_up: "补充要求", cancel_task: "停止任务" }[op.kind]) +
          (op.taskRef ? " " + op.taskRef : "") + "。目标：" + op.objective)}>准备重新确认</button>}
      {op.conversation && op.taskRef && <a href={"#router?conversation=" + encodeURIComponent(op.conversation) + "&ref=" + op.taskRef}>{op.taskRef} 原任务</a>}
      {op.status === "proposed" && <label><input type="checkbox" disabled={busy || archived} checked={!removed.includes(op.id)}
        onChange={(event) => {
          const checked = event.target.checked;
          setRemoved((old) => checked ? old.filter((id) => id !== op.id) : [...old, op.id]);
        }} />包含此操作</label>}
    </article>)}
    {proposed.length > 0 && !archived && <button disabled={busy} onClick={() => submit(proposed.filter(({ id }) => !removed.includes(id)).map(({ id }) => id))}>
      确认所选操作
    </button>}
    {items.some(({ status }) => ["approved", "queued", "posting", "unknown"].includes(status)) &&
      <button disabled={busy} onClick={() => submit()}>核对协调结果</button>}
  </div>;
}
