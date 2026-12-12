import { GitBranch } from "lucide-react";
import { useEffect, useState } from "react";
import type { RouterProject } from "../shared/router.ts";
import { api, messageOf } from "./data.ts";

type Source = {
  repo: string; project: string; enabled: boolean; slow: boolean; auto: boolean;
  managed: boolean; revision?: string; received: number | null; problem: string | null;
};
const endpoint = "/router/event-sources";
const empty = { repo: "", project: "", enabled: true, slow: false, auto: false };
export function EventSourceSettings({ csrf, projects }: { csrf: string; projects: RouterProject[] }) {
  const [sources, setSources] = useState<Source[]>([]);
  const [editing, setEditing] = useState<Source>();
  const [draft, setDraft] = useState(empty);
  const [secret, setSecret] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const valid = projects.filter((project) => project.scope && !project.error);
  const refresh = () => api<Source[]>(endpoint, { csrf }).then(setSources);
  useEffect(() => {
    void refresh().catch((error) => setMessage(messageOf(error)));
  }, [csrf]);

  async function submit(body: object, test = false) {
    setBusy(true);
    setMessage("");
    try {
      const result = await api<{ ok: boolean }>(endpoint, { csrf, body });
      if (test) setMessage(result.ok ? "本机签名验证通过。请用真实转发链路核对 GitHub 投递。" : "本机签名验证未通过。");
      else {
        setSecret("");
        setEditing(undefined);
        setDraft(empty);
        setMessage("已保存事件来源。");
      }
      await refresh();
    } catch (error) { setMessage(messageOf(error)); }
    finally { setBusy(false); }
  }
  function edit(source: Source) {
    setEditing(source);
    setDraft({ repo: source.repo, project: source.project, enabled: source.enabled, slow: source.slow, auto: source.auto });
    setSecret("");
    setMessage("");
  }

  return <section className="panel" aria-label="GitHub 事件来源">
    <h2><GitBranch size={17} aria-hidden="true" />GitHub 事件来源</h2>
    <p>环境变量配置优先。自动订阅只适用于此仓库和所选项目，默认关闭。</p>
    {sources.map((source) => <div className="conversation-control-form" key={source.repo}>
      <strong>{source.repo}</strong>
      <span>{valid.find((project) => project.id === source.project)?.name ?? source.project}
        {" · "}{source.enabled ? "已启用" : "已停用"}{source.managed && " · 环境变量管理"}</span>
      <small>{source.received ? "最近接收 " + new Date(source.received).toLocaleString() : "尚无接收记录"}{source.problem && " · " + source.problem}</small>
      {!source.managed && <button type="button" disabled={busy} onClick={() => edit(source)}>编辑来源</button>}
      <button type="button" disabled={busy || !source.enabled} onClick={() => void submit({ repo: source.repo, test: true }, true)}>测试本机签名</button>
    </div>)}
    <form className="conversation-control-form" onSubmit={(event) => {
      event.preventDefault();
      void submit({ ...draft, expected: editing?.revision ?? null, ...(secret && { secret }) });
    }}>
      <label>仓库 <input required readOnly={!!editing} placeholder="owner/repo" value={draft.repo}
        onChange={(event) => setDraft({ ...draft, repo: event.target.value.trim().toLowerCase() })} /></label>
      <label>关联项目 <select required value={draft.project} onChange={(event) => setDraft({ ...draft, project: event.target.value })}>
        <option value="">选择项目</option>{valid.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
      </select></label>
      <label>签名密钥 <input type="password" autoComplete="new-password" required={!editing} minLength={32} maxLength={256}
        placeholder={editing ? "留空保留原密钥" : "至少 32 个字符"} value={secret} onChange={(event) => setSecret(event.target.value)} /></label>
      <label><input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} /> 启用来源</label>
      <label><input type="checkbox" checked={draft.slow} onChange={(event) => setDraft({ ...draft, slow: event.target.checked })} /> 允许语义关联建议</label>
      <label><input type="checkbox" checked={draft.auto} onChange={(event) => setDraft({ ...draft, auto: event.target.checked })} /> 允许此项目的 Agent 自动建立本仓库 CI 订阅</label>
      <button disabled={busy}>{editing ? "保存来源" : "添加来源"}</button>
      {editing && <button type="button" onClick={() => { setEditing(undefined); setDraft(empty); setSecret(""); }}>取消编辑</button>}
    </form>
    {message && <p role="status">{message}</p>}
  </section>;
}
