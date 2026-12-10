import { useEffect, useState } from "react";
import type { InboxItem, ProactiveInput, ProactivePage, ProactivePolicy } from "../shared/router-proactive.ts";
import type { Card } from "../shared/types.ts";
import type { RouterProject } from "../shared/router.ts";
import { api, messageOf } from "./data.ts";

const endpoint = "/router/conversations/proactive";
const signalNames: Record<ProactiveInput["signal"], string> = {
  ci_failure: "GitHub CI 异常", timer: "定时项目汇总", failed: "任务失败", review: "任务需人工核对",
  approval: "等待审批超过 15 分钟", done: "任务完成", unknown: "结果未知超过 15 分钟",
};
const modeNames = { notify: "仅通知", propose: "提议 · 需确认", auto: "自动派发 · 只读" };
const states: Record<string, string> = {
  active: "已启用", paused: "已暂停", revoked: "已撤销", new: "已观察，待处理", deciding: "正在分类", unknown: "结果待核对",
  superseded: "精确订阅已认领 · 主动操作已撤回", notified: "已通知", proposed: "待确认", rejected: "已拒绝", ignored: "已忽略", blocked: "未能派发", cancelled: "已撤回",
  queued: "排队中", accepted: "已接收", claimed: "执行中", approval: "等待审批", done: "已完成", failed: "执行失败", review: "需人工核对",
  continuing: "等待审批续办", retry: "等待重试", stopping: "正在停止", nothing: "无需处理", unmatched: "事件未匹配",
};
const accessNames: Record<string, string> = { read: "只读", edit: "工作区写入", full: "完全访问" };
const cap = (form: FormData, name: string) => String(form.get(name) ?? "");

function PolicyEditor({ csrf, page, projects, existing, close, saved }: {
  csrf: string; page: ProactivePage; projects: RouterProject[]; existing?: ProactivePolicy; close(): void; saved(): void;
}) {
  const [project, setProject] = useState(existing?.project ?? "");
  const [session, setSession] = useState(existing?.session ?? "");
  const [signal, setSignal] = useState<ProactiveInput["signal"]>(existing?.signal ?? "ci_failure");
  const [mode, setMode] = useState<ProactiveInput["mode"]>(existing?.mode ?? "notify");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const plans = projects.find(({ id }) => id === project)?.plans?.filter(({ enabled, execution }) =>
    enabled && (mode === "auto" ? execution?.use === "codex-proactive" : execution?.use !== "codex-proactive")) ?? [];
  const visible = page.sessions.find(({ id }) => id === session)?.projects ?? [];

  return <form className="conversation-turn conversation-control-form" onSubmit={(event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const draft = {
      name: cap(form, "name"), goal: cap(form, "goal"), session, project, signal, mode,
      repo: cap(form, "repo"), workflow: form.get("workflow") ? Number(form.get("workflow")) : null,
      branch: cap(form, "branch"), interval: Number(form.get("interval") ?? existing?.interval ?? 1440),
      timezone: cap(form, "timezone"), models: Number(form.get("models")), tasks: Number(form.get("tasks")),
      cooldown: Number(form.get("cooldown")), profile: cap(form, "profile"),
      expires: new Date(cap(form, "expires") + "T23:59:59").getTime(), authorize: form.get("authorize") === "on",
      ...(existing && { id: existing.id, revision: existing.revision }),
    };
    setBusy(true);
    void api(endpoint + "/policy", { csrf, body: draft }).then(() => { saved(); close(); }, (failure) => setError(messageOf(failure)))
      .finally(() => setBusy(false));
  }}>
    <h2>{existing ? "编辑主动策略" : "新增主动策略"}</h2>
    <div className="global-filters">
      <label>策略名称<input name="name" required maxLength={80} defaultValue={existing?.name} /></label>
      <label>全局会话<select aria-label="全局会话" required value={session} onChange={(e) => { setSession(e.target.value); setProject(""); }}>
        <option value="">选择会话</option>{page.sessions.map(({ id, title }) => <option key={id} value={id}>{title} · {id.slice(0, 8)}</option>)}
      </select></label>
      <label>项目<select aria-label="项目" required value={project} onChange={(e) => setProject(e.target.value)}>
        <option value="">选择项目</option>{projects.filter(({ id, scope, error }) => scope && !error && visible.includes(id))
          .map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>关注条件<select value={signal} onChange={(e) => {
        const next = e.target.value as ProactiveInput["signal"];
        setSignal(next);
        if (next !== "ci_failure") setMode("notify");
      }}>{Object.entries(signalNames).map(([id, title]) => <option key={id} value={id}>{title}</option>)}</select></label>
      <label>授权模式<select aria-label="授权模式" value={mode} onChange={(e) => setMode(e.target.value as ProactiveInput["mode"])}>
        {Object.entries(modeNames).filter(([id]) => signal === "ci_failure" || id === "notify")
          .map(([id, title]) => <option key={id} value={id}>{title}</option>)}
      </select></label>
      {signal === "ci_failure" && <>
        <label>GitHub 仓库<input name="repo" required placeholder="owner/repo" defaultValue={existing?.repo} /></label>
        <label>工作流 ID<input name="workflow" type="number" min={1} defaultValue={existing?.workflow ?? ""} /></label>
        <label>分支<input name="branch" placeholder="全部已授权分支" defaultValue={existing?.branch} /></label>
      </>}
      {signal === "timer" && <label>周期（分钟）<input name="interval" type="number" min={15} max={43200} defaultValue={existing?.interval ?? 1440} required /></label>}
      {mode !== "notify" && <label>执行方案<select name="profile" required key={project + mode} defaultValue={existing?.profile ?? ""}>
        {mode === "auto" ? <option value="">选择只读方案</option> : <option value="default">项目默认</option>}
        {plans.map(({ id, name }) => <option value={"plan:" + id} key={id}>{name}</option>)}
      </select></label>}
      <label>预算时区<input name="timezone" required defaultValue={existing?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} /></label>
      <label>每日模型判断次数<input name="models" type="number" min={0} max={100} required defaultValue={existing?.models ?? 0} /></label>
      <label>每日自动任务数<input name="tasks" type="number" min={0} max={20} required defaultValue={existing?.tasks ?? 3} /></label>
      <label>自动派发冷却（分钟）<input name="cooldown" type="number" min={1} max={1440} required defaultValue={existing?.cooldown ?? 10} /></label>
      <label>有效至<input name="expires" type="date" required defaultValue={new Date(existing?.expires ?? Date.now() + 30 * 86400000).toISOString().slice(0, 10)} /></label>
    </div>
    <label>长期目标<textarea name="goal" required maxLength={600} defaultValue={existing?.goal} /></label>
    {mode === "auto" && <label><input type="checkbox" name="authorize" required />授权此策略自动创建固定 CI 分析任务，使用所选只读方案。</label>}
    {error && <p role="alert">{error}</p>}
    <div className="global-filters"><button disabled={busy}>保存策略</button><button type="button" onClick={close}>取消</button></div>
  </form>;
}

export function ProactiveWork({ csrf, projects, open }: { csrf: string; projects: RouterProject[]; open(id: string, task?: string): void }) {
  const [page, setPage] = useState<ProactivePage>();
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const refresh = () => setTick((current) => current + 1);
  useEffect(() => {
    const controller = new AbortController();
    void api<ProactivePage>(endpoint, { csrf, signal: controller.signal }).then(setPage, (failure) => {
      if (!controller.signal.aborted) setError(messageOf(failure));
    });
    return () => controller.abort();
  }, [csrf, tick]);
  useEffect(() => {
    const interval = window.setInterval(() => setTick((value) => value + 1), 4000);
    return () => clearInterval(interval);
  }, []);
  const post = (path: string, body: object) => {
    setError("");
    void api(endpoint + path, { csrf, body }).then(refresh, (failure) => setError(messageOf(failure)));
  };
  return <section className="conversation-panel" aria-label="主动工作">
    <header><h1>主动工作</h1><a href="#router?global=inbox">待处理事项</a></header>
    {error && <p role="alert">{error}</p>}
    {page && <>
      <form className="global-filters" key={String(page.enabled) + page.parallel} onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        post("/settings", { enabled: page.enabled, parallel: Number(form.get("parallel")) });
      }}>
        <p role="status">主动工作{page.enabled ? "已启用" : "已暂停"}</p>
        <button type="button" onClick={() => post("/settings", { enabled: !page.enabled, parallel: page.parallel })}>
          {page.enabled ? "暂停全部主动工作" : "启用主动工作"}
        </button>
        <label>全局并发上限<input name="parallel" type="number" min={1} max={8} defaultValue={page.parallel} /></label>
        <button>保存并发上限</button>
      </form>
      <h2>策略</h2>
      <button onClick={() => setEditing("new")}>新增主动策略</button>
      {page.sessions.length === 0 && <p>请先<a href="#router?global=tasks">创建全局会话</a>并加入要关注的项目。</p>}
      {editing !== null && <PolicyEditor key={editing} csrf={csrf} page={page} projects={projects}
        existing={page.policies.find(({ id }) => id === editing)}
        close={() => setEditing(null)} saved={refresh} />}
      {page.policies.map((policy) => <article key={policy.id} className="conversation-turn">
        <h3>{policy.name}</h3><p>{policy.goal}</p>
        <small>{policy.project} · {signalNames[policy.signal]} · {modeNames[policy.mode]} · {policy.expires <= Date.now() && policy.status !== "revoked" ? "已过期" : states[policy.status]} · 代次 {policy.revision}</small>
        <p>每日模型 {policy.models} 次 · 每日自动任务 {policy.tasks} 个 · 冷却 {policy.cooldown} 分钟
          {policy.next && <> · 下次 {new Date(policy.next).toLocaleString(undefined, { timeZone: policy.timezone })} {policy.timezone}</>}</p>
        {policy.status !== "revoked" && <div className="global-filters">
          <button onClick={() => setEditing(policy.id)}>编辑</button>
          <button onClick={() => post("/policy/" + policy.id, { status: policy.status === "active" ? "paused" : "active", revision: policy.revision })}>
            {policy.status === "active" ? "暂停" : "恢复"}
          </button>
          <button onClick={() => post("/policy/" + policy.id, { status: "revoked", revision: policy.revision })}>撤销</button>
        </div>}
      </article>)}
      <h2>活动记录</h2>
      {page.activity.length === 0 && <p>暂无主动活动。</p>}
      {page.activity.map((item) => <article key={item.id} className="conversation-turn">
        <h3>{signalNames[item.signal]} · {states[item.status] ?? item.status}</h3>
        <p>{item.reason}</p>
        {item.recovering === 1 && <p>临时故障，等待恢复</p>}
        {item.exactSession && item.exactTask && <button onClick={() => open(item.exactSession!, item.exactTask)}>查看原订阅任务</button>}
        {!!item.sources?.length && <details><summary>模型召回来源</summary><ul>
          {item.sources.map((source, index) => <li key={index}>
            <button onClick={() => open(source.session)}>{source.ref}</button>
          </li>)}
        </ul></details>}{item.objective && <p>{item.objective}</p>}
        <small>{new Date(item.created).toLocaleString()} · 模型 {item.model} 次 · 自动任务 {item.automatic} 个</small>
        {item.status === "proposed" && <div className="global-filters">
          <p>{(() => {
            const policy = page.policies.find(({ id }) => id === item.policy);
            return "执行方案 " + (policy?.planName ?? "待核对") + " · 权限 " + (accessNames[policy?.access ?? ""] ?? "待核对");
          })()}</p>
          <button onClick={() => post("/activity/" + item.id, { approved: true })}>确认派发</button>
          <button onClick={() => post("/activity/" + item.id, { approved: false })}>拒绝</button>
        </div>}
        {item.conversation && item.task && <button onClick={() => open(item.conversation!, item.task)}>查看任务{item.run ? " · Run #" + item.run : ""}</button>}
      </article>)}
    </>}
  </section>;
}

export function RouterInbox({ csrf, cards }: { csrf: string; cards: Card[] }) {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    const refresh = () => void api<InboxItem[]>("/router/conversations/inbox", { csrf, signal: abort.signal }).then((rows) => {
      setItems(rows);
      setError("");
    }, (failure) => { if (!abort.signal.aborted) setError(messageOf(failure)); });
    refresh();
    const interval = window.setInterval(refresh, 5000);
    return () => { abort.abort(); clearInterval(interval); };
  }, [csrf]);
  const labels: Record<InboxItem["group"], string> = { confirm: "待确认", exception: "执行异常", unknown: "结果待核对", notification: "通知" };
  return <section className="conversation-panel" aria-label="待处理事项">
    <header><h1>待处理事项</h1><a href="#router?global=proactive">主动工作</a></header>
    {error && <p role="alert">{error}</p>}
    {Object.entries(labels).map(([group, label]) => <div key={group}>
      <h2>{label}</h2>
      {cards.filter((card) => card.state === "open" && (group === "confirm" ? card.kind === "ask" : group === "notification" && card.kind === "notice"))
        .map((card) => <p key={card.id}><a href={"#approvals/" + card.id}>{card.title}</a></p>)}
      {items.filter((item) => item.group === group).map((item) => <p key={item.id}><a href={item.href}>{item.title}</a></p>)}
    </div>)}
  </section>;
}
