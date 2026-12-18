import { usePolling } from "./live.ts";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Sparkles, X } from "lucide-react";
import type { GlobalOperation, GlobalScope, GlobalTaskPage, ProjectPolicy } from "../shared/router-global.ts";
import type { RouterProject } from "../shared/router.ts";
import { taskLabels } from "../shared/router-progress.ts";
import { api, messageOf } from "./data.ts";
import { Button } from "./ui.tsx";

export function useProjectPolicies(csrf: string, key: string) {
  const [policies, setPolicies] = useState<ProjectPolicy[]>([]);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const stop = new AbortController();
    void api<{ policies: ProjectPolicy[] }>("/router/conversations/project-policies", { csrf, signal: stop.signal })
      .then((result) => { if (!stop.signal.aborted) setPolicies(result.policies); })
      .catch(() => {});
    return () => stop.abort();
  }, [csrf, key, reload]);
  const refresh = useCallback(() => setReload((value) => value + 1), []);
  return { policies, refresh };
}

type PolicyDraft = { expected: number; action?: "grant" | "revoke"; projectId: string; visible: boolean; allowExecution: boolean; description: string };

export function ProjectPoliciesPanel({ csrf, projects, policies, focusProject, changed }: {
  csrf: string; projects: RouterProject[]; policies: ProjectPolicy[]; focusProject?: string; changed(): void;
}) {
  const valid = projects.filter(({ scope, error }) => scope && !error);
  const items = focusProject ? valid.filter(({ id }) => id === focusProject) : valid;
  const initial = (list: RouterProject[]) => Object.fromEntries(list.map(({ id }) => {
    const saved = policies.find((entry) => entry.projectId === id);
    return [id, { projectId: id, expected: saved?.updated ?? 0, visible: saved ? saved.visible : true, allowExecution: saved ? saved.executionValid : false, description: saved?.description ?? "" }];
  }));
  const [drafts, setDrafts] = useState<Record<string, PolicyDraft>>(() => initial(items));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const signature = items.map(({ id }) => id).join(",") + "|" + JSON.stringify(policies);
  useEffect(() => { setDrafts(initial(items)); }, [signature]);

  async function save(entries: PolicyDraft[]) {
    if (busy || !entries.length) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await api("/router/conversations/project-policies", { csrf, body: { items: entries.map(({ allowExecution: _, ...entry }) => entry) } });
      setNotice("项目授权已保存，所有全局统筹会话已即时生效。");
      changed();
    } catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }

  if (!items.length) return <p className="muted">添加可用项目后，可在此统一配置项目的可见性、执行权限和描述。</p>;
  return <div className="project-policies">
    <p className="muted">保存后，授权将应用于所有全局统筹会话。</p>
    {items.map((project) => {
      const saved = policies.find((entry) => entry.projectId === project.id);
      const draft = drafts[project.id] ?? { projectId: project.id, expected: 0, visible: true, allowExecution: false, description: "" };
      const update = (patch: Partial<PolicyDraft>) => setDrafts((old) => ({ ...old, [project.id]: { ...draft, ...patch } }));
      const staleGrant = !!saved?.allowExecution && !saved.executionValid;
      return <div className="policy-card" key={project.id}>
        <div className="policy-head">
          <strong>{project.name}</strong>
          <small className="muted">{project.id}</small>
          {staleGrant && <small className="task-state-amber">目录已变更，需重新授权</small>}
        </div>
        <div className="policy-toggles">
          <label><input type="checkbox" disabled={busy} checked={draft.visible} onChange={(e) => {
            const visible = e.target.checked;
            update({ visible, action: visible ? draft.action : "revoke", allowExecution: visible ? draft.allowExecution : false });
          }} />统筹可见</label>
          <label><input type="checkbox" disabled={busy || !draft.visible} checked={draft.allowExecution} onChange={(e) => {
            update({ action: e.target.checked ? "grant" : "revoke", allowExecution: e.target.checked });
          }} />允许统筹执行</label>
        </div>
        <label className="field">项目描述（可选）
          <input maxLength={300} disabled={busy} value={draft.description}
            placeholder="简述项目用途，帮助 AI 匹配任务"
            onChange={(e) => update({ description: e.target.value })} />
        </label>
      </div>;
    })}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status" className="muted">{notice}</p>}
    <div className="dialog-actions">
      <Button variant="primary" busy={busy} disabled={busy} onClick={() => void save(items.map(({ id }) => drafts[id]).filter((item) => {
        const saved = policies.find((entry) => entry.projectId === item?.projectId);
        return item && (item.action || item.description !== (saved?.description ?? "") || item.visible !== (saved?.visible ?? true));
      }))}>
        保存项目授权
      </Button>
    </div>
  </div>;
}

export function ProjectPolicyDialog({ csrf, projects, policies, focusProject, changed, close }: {
  csrf: string; projects: RouterProject[]; policies: ProjectPolicy[]; focusProject?: string; changed(): void; close(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="dialog policy-dialog" aria-labelledby="policy-dialog-title" onCancel={(e) => { e.preventDefault(); close(); }}>
    <div className="dialog-head">
      <h2 id="policy-dialog-title">{focusProject ? "项目授权与描述" : "全局项目授权"}</h2>
      <Button className="icon-button" icon={X} aria-label="关闭" onClick={close} />
    </div>
    <ProjectPoliciesPanel csrf={csrf} projects={projects} policies={policies} focusProject={focusProject} changed={changed} />
  </dialog>;
}

export function GlobalWorkbench({ projects, revision, scope, open, create }: {
  projects: RouterProject[]; revision: number; scope?: string; open(id: string, task?: string): void; create(): void;
}) {
  const [project, setProject] = useState("");
  const [state, setState] = useState("");
  const [history, setHistory] = useState(false);
  const [search, setSearch] = useState("");
  const [before, setBefore] = useState<string | null>(null);
  const params = new URLSearchParams({ project, state, search, ...(history && { binding: "history" }), ...(before && { before }), ...(scope && { scope }) });
  const { data: page, error } = usePolling<GlobalTaskPage>("/router/conversations/global-tasks?" + params, 6000, revision, 180);

  return <section className="conversation-panel task-index" aria-label="全局任务工作台">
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
    {!page && !error && <p className="muted" role="status">正在读取任务…</p>}
    {page && <section className="task-stats" aria-label="任务统计">
      <strong>可见项目 {scope ? page.stats.visibleProjects : projects.length} 个 · 匹配 {page.stats.total} 项任务 · 本页 {page.items.length} 项</strong>
      {page.next && " · 还有更多记录"}
      <dl>
        {page.connected && <>
          <div><dt>执行中</dt><dd>{page.stats.running}</dd></div>
          <div><dt>排队或待执行</dt><dd>{page.stats.queued}</dd></div>
          <div><dt>待审批</dt><dd>{page.stats.approval}</dd></div>
          <div><dt>需人工核对</dt><dd>{page.stats.review}</dd></div>
          <div><dt>已完成</dt><dd>{page.stats.completed}</dd></div>
        </>}
        <div><dt>状态待核对</dt><dd>{page.stats.unverified}</dd></div>
      </dl>
      <small>待确认事项 {page.stats.confirmationItems} 项 · 等待事件 {page.stats.event} 项任务，可能同时处于其他状态</small>
    </section>}
    <div className="global-task-list">
      {page?.items.map((task) => <article className="conversation-task" key={task.id}>
        <div className="task-line"><button className="project-name" onClick={() => open(task.session, task.id)}>{task.ref} · {task.historicalBinding && "历史绑定 · "}{projects.find(({ id }) => id === task.project)?.name ?? task.project}</button>
          <span data-state={task.status}>{task.status === "unverified" ? "状态待核对" : taskLabels[task.status]}</span></div>
        <strong>{task.objective}</strong>
        <small>{[task.status === "unverified" && "上次记录 " + new Date(task.updated).toLocaleString("zh-CN"),
          task.approvals > 0 && "等待审批 " + task.approvals, task.waiting > 0 && "等待事件 " + task.waiting,
          task.proposals > 0 && "待确认订阅 " + task.proposals, task.assistant, task.plan].filter(Boolean).join(" · ")}</small>
        {task.summary && <p>{task.stale && "上次核对摘要："}{task.summary}</p>}
      </article>)}
      {page && !page.items.length && <div className="empty-list">
        <strong>没有匹配的任务。</strong>
        {project || state || search || history ? <button onClick={() => {
          setProject(""); setState(""); setSearch(""); setHistory(false); setBefore(null);
        }}>清除筛选</button> : <p>在会话中交给助手的任务会显示在这里。</p>}
      </div>}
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

export function GlobalOperations({ items, projects, busy, archived, submit, reconsider, renderTask }: {
  items: GlobalOperation[]; projects: RouterProject[]; busy: boolean; archived: boolean; submit(selected?: string[]): void; reconsider(objective: string): void;
  renderTask?(op: GlobalOperation): ReactNode;
}) {
  const [removed, setRemoved] = useState<string[]>([]);
  const proposed = items.filter(({ status }) => status === "proposed");
  return <div className="global-operations">
    {items.map((op) => <article key={op.id} className="global-operation-card">
      <div className="global-operation-head">
        <strong>{projects.find(({ id }) => id === op.project)?.name ?? op.project} · {
          { execute: "新任务", resume_task: "继续任务", follow_up: "补充要求", cancel_task: "停止任务" }[op.kind]}</strong>
        <small>{operationLabel[op.status] ?? op.status}</small>
      </div>
      <p>{op.objective}</p>
      <small className="global-operation-meta">
        {(op.autoTier || op.requestedAgent) && <span className="tier-decision"><Sparkles size={13} />
          自动匹配 · {op.requestedAgent === "codex" ? "已指定 Codex" : op.autoTier === "fast" ? "简单任务" : "复杂任务"}
        </span>}
        <span>{op.plan}</span>
      </small>
      {op.reason && <p>{op.reason}</p>}
      {op.status === "blocked" && !archived && <button type="button" disabled={busy}
        onClick={() => reconsider("请重新生成项目 " + op.project + " 的协调方案。原操作：" +
          ({ execute: "新任务", resume_task: "继续任务", follow_up: "补充要求", cancel_task: "停止任务" }[op.kind]) +
          (op.taskRef ? " " + op.taskRef : "") + (op.requestedAgent === "codex" ? "。请用 Codex" : "") + "。目标：" + op.objective)}>准备重新确认</button>}
      {op.status === "accepted" && op.kind === "execute" && op.conversation && op.taskRef && renderTask
        ? renderTask(op)
        : op.conversation && op.taskRef && <a href={"#router?conversation=" + encodeURIComponent(op.conversation) + "&ref=" + op.taskRef}>{op.taskRef} 原任务</a>}
      {op.status === "proposed" && <label><input type="checkbox" disabled={busy || archived} checked={!removed.includes(op.id)}
        onChange={(event) => {
          const checked = event.target.checked;
          setRemoved((old) => checked ? old.filter((id) => id !== op.id) : [...old, op.id]);
        }} />包含此操作</label>}
    </article>)}
    {proposed.length > 0 && !archived && <button type="button" disabled={busy} onClick={() => submit(proposed.filter(({ id }) => !removed.includes(id)).map(({ id }) => id))}>
      {proposed.length > 1 ? "确认所选操作" : "确认派发"}
    </button>}
    {items.some(({ status }) => ["approved", "queued", "posting", "unknown"].includes(status)) &&
      <button type="button" disabled={busy} onClick={() => submit()}>核对协调结果</button>}
  </div>;
}
