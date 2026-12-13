import { Bot, CodeXml, Orbit, Terminal, Sparkles, ScanSearch } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { CODEX_EFFORTS, type AgentScan, type LocalAgentKind, type AntigravityCatalog, type ExecutionConfig, type DshCatalogEntry } from "../shared/router.ts";
import { api, messageOf } from "./data.ts";
import type { Agent } from "../shared/types.ts";
import type { Act } from "./runs.tsx";
import { Badge, Button, ErrorLine, Notice, Panel } from "./ui.tsx";

import { ModelPicker } from "./router-models.tsx";
import { AntigravityFields } from "./execution-plans.tsx";

export const AntigravityPending = createContext(false);

type Defaults = ExecutionConfig & { access?: "read" | "edit" | "full"; revision?: string };
type Options = AgentScan & { providerId?: string; currentCatalog?: AntigravityCatalog };
const accessLabel = { read: "只读", edit: "工作区可写", full: "完全访问本机" };

function LocalDshModel({ catalog, busy, editing, providerId }: {
  catalog: DshCatalogEntry[]; busy: boolean; editing?: Defaults; providerId?: string;
}) {
  const matches = catalog.filter(item => item.id === providerId && !item.reason &&
    item.models.some(m => m.id === editing?.model && !m.reason && (!editing.effort || m.efforts.some(e => e === editing.effort))));
  const initial = matches.length === 1 ? String(catalog.indexOf(matches[0])) : editing?.model ? "keep" : editing || !catalog.length ? "default" : "";
  const [selection, choose] = useState(initial);
  const [model, selectModel] = useState(editing?.model ?? "");
  const route = catalog[Number.parseInt(selection, 10)];
  const current = route?.models.find(item => item.id === model);
  return <>
    <label className="field">DSH 供应商
      <select required name="route" disabled={busy} value={selection} onChange={event => {
        choose(event.target.value); selectModel("");
      }}>
        <option disabled value="">选择本机供应商</option>
        {editing?.model && <option value="keep">保留当前配置 · {editing.model} · {editing.effort || "默认强度"}</option>}
        {catalog.map((item, index) => <option key={index} value={index} disabled={!!item.reason}>
          {item.profile} · {item.id}{item.reason ? "（不兼容）" : ""}
        </option>)}
        <option value="default">使用 DSH 后台默认配置</option>
      </select>
    </label>
    {route ? <>
      <label className="field">模型 ID<select name="model" required disabled={busy} value={model}
        onChange={event => selectModel(event.target.value)}>
        <option value="">选择模型</option>
        {route.models.map(item => <option key={item.id} disabled={!!item.reason}>{item.id}</option>)}
      </select></label>
      <label className="field">思考强度<select key={selection + model} defaultValue={selection === initial && model === editing?.model ? editing.effort ?? "" : ""} aria-label="思考强度" name="effort" disabled={busy || !current}>
        <option value="">使用模型默认设置</option>
        {current?.efforts.map(level => <option key={level}>{level}</option>)}
      </select></label>
      <input type="hidden" name="initialRoute" value={initial} />
      <small>更换供应商或模型时会在本机为助手保存一份供应商配置和密钥副本。桌面版配置不会被改动。</small>
    </> : <small>使用第三方 API 时，请选择已配置的供应商。后台默认配置可能没有桌面版的登录凭据。</small>}
  </>;
}

const commands = { codex: "codex", claude: "claude", dsh: "dsh", antigravity: "agy" };

export function LocalAgents({ act, simple = false, agents, onSaved, connected, revision, standalone }: {
  standalone?: { id: string; close(): void };
  act: Act; simple?: boolean; agents?: Agent[]; connected?: boolean; revision?: string;
  onSaved?(id: string): void;
}) {
  const needsApproval = useContext(AntigravityPending);
  const results = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [permission, setPermission] = useState("");
  const [result, setResult] = useState<Options | null>(null);
  const [loadingId, setLoadingId] = useState("");
  const [editing, setEditing] = useState<Defaults>();
  const [reload, refresh] = useState(0);
  const [selected, setSelected] = useState<LocalAgentKind | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [defaults, setDefaults] = useState<Record<string, Defaults>>({});
  const agentIds = agents?.map(item => item.id).join(",");
  useEffect(() => {
    if (!agentIds) return;
    const controller = new AbortController();
    void api<{ agents: Record<string, Defaults> }>("/router/agent-models", { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setDefaults(data.agents); })
      .catch(() => { if (!controller.signal.aborted) setDefaults({}); });
    return () => controller.abort();
  }, [agentIds, revision, reload]);
  // Saved assistants already have their own editable row above the scan.
  const scanRows = result?.agents.filter(item => !simple || !item.adapter || !item.registered.length) ?? [];
  const candidates = scanRows.filter(item => item.adapter);
  const available = candidates.filter(item => !item.registered.length).length;
  useEffect(() => {
    if (selected && !editing) {
      form.current?.scrollIntoView({ block: "nearest" });
      form.current?.querySelector<HTMLInputElement>('input[name="name"]')?.select();
    }
  }, [selected, editing]);
  useEffect(() => {
    if (result && !editing && !notice && !selected) results.current?.scrollIntoView({ block: "nearest" });
  }, [result, notice, editing, selected]);
  async function edit(config: Defaults) {
    setEditing(undefined); setLoadingId(config.agent); setBusy(true); setError(""); setNotice(""); setSelected(""); setResult(null);
    try {
      const options = await act<Options>("/router/agents/options", { id: config.agent, revision: config.revision });
      setResult(options); setEditing(config); setPermission(config.access ?? "read"); setSelected(config.use as LocalAgentKind);
    } catch (error) { setError(messageOf(error)); refresh(value => value + 1); }
    finally { setLoadingId(""); setBusy(false); }
  }
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!standalone || !element) return;
    element.showModal();
    const controller = new AbortController();
    void api<{ agents: Record<string, Defaults> }>("/router/agent-models", { signal: controller.signal })
      .then(({ agents }) => {
        if (controller.signal.aborted) return;
        const config = agents[standalone.id];
        if (!config?.revision) throw new Error("此助手不支持本机编辑。请通过新增组合单独设置模型。");
        return edit(config);
      }).catch(error => { if (!controller.signal.aborted) setError(messageOf(error)); });
    return () => { controller.abort(); element.close(); };
  }, [standalone?.id]);
  async function scan(authorize = false) {
    setEditing(undefined);
    setBusy(true);
    setError("");
    setNotice("");
    setSelected("");
    try {
      const found = await api<AgentScan>("/router/agents/scan");
      setResult(found);
      if (authorize && found.agents.some(a => a.kind === "antigravity" && a.adapter && !a.registered.length)) {
        setSelected("antigravity"); setPermission("");
      }
    }
    catch (error) { setError(messageOf(error)); }
    finally { setBusy(false); }
  }
  const editor = result && selected && <form ref={form} key={editing?.agent ?? selected} className="router-form" onSubmit={async (event) => {
        event.preventDefault();
        const { route, initialRoute, ...body } = Object.fromEntries(new FormData(event.currentTarget));
        const provider = route && route !== "default" ? result.dshCatalog?.[Number(route)] : undefined;
        const keep = route === "keep" || (editing?.model && route === initialRoute && body.model === editing.model &&
          (body.effort ?? "") === (editing.effort ?? "") && selected === "dsh");
        if (keep) { delete body.model; delete body.effort; }
        const source = keep ? "keep" : provider && { profile: provider.profile, id: provider.id };
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const { agentId } = await act<{ agentId: string }>("/router/agents", { ...body, kind: selected, source,
            ...(editing && { editId: editing.agent, revision: editing.revision }) });
          setSelected("");
          refresh(value => value + 1);
          if (editing) {
            setNotice("已更新「" + editing.name + "」。");
            setEditing(undefined); setResult(null); if (standalone) onSaved?.(agentId); return;
          }
          setNotice("已添加「" + body.name + "」。");
          results.current?.closest(".agent-setup")?.scrollIntoView({ block: "start" });
          onSaved?.(agentId);
          setResult(old => old && { ...old, agents: old.agents.map(item => item.kind === selected
            ? { ...item, registered: [...item.registered, agentId] } : item) });
        } catch (error) { setError(messageOf(error)); }
        finally { setBusy(false); }
      }}>
        <strong>{editing ? "编辑 " + editing.name : "添加 " + candidates.find(a => a.kind === selected)?.name}</strong>
        {editing && <small>更改会应用到新任务和排队中的任务，旧会话可能需要重启。</small>}
        <div className="router-controls">
          {editing ? <>
            <input type="hidden" name="name" value={editing.name} />
            <input type="hidden" name="worker" value={editing.worker} />
          </> : <>
          <label className="field">{simple ? "助手名称" : "Agent 名称"}<input name="name" defaultValue={candidates.find(item => item.kind === selected && !item.registered.length)?.name} placeholder="例如 日常代码检查" maxLength={80} required /></label>
          <label className="field">{simple ? "执行位置" : "本机 Worker"}<select name="worker">{result.workers.map((worker) => <option key={worker}>{worker}</option>)}</select></label>
          </>}
          <label className="field">执行权限<select name="access" value={permission} onChange={event => setPermission(event.target.value)} required>
            {selected === "antigravity" ? <option value="" disabled>请选择并确认权限</option> : <>
              <option value="read">只读</option><option value="edit">工作区可写</option>
            </>}
            <option value="full">完全访问本机</option>
          </select></label>
        </div>
        <fieldset className="assistant-model">
          <legend>默认模型与思考强度</legend>
          {selected === "dsh" ? <LocalDshModel editing={editing} providerId={result.providerId} catalog={result.dshCatalog ?? []} busy={busy} /> :
            selected === "antigravity" ? <AntigravityFields busy={busy} plan={editing && { model: editing.model ?? "", effort: editing.effort ?? "" }} catalog={result.currentCatalog ?? candidates.find(a => a.kind === selected)?.catalog} /> :
            <>
              <ModelPicker initial={editing?.model ?? ""} models={selected === "codex" ? result.codexModels ?? [] : ["sonnet", "opus", "haiku"]}
                disabled={busy} defaultLabel={selected === "claude" ? "继承 Claude Code 默认" : undefined}
                catalogLabel={selected === "claude" ? "Claude Code 模型别名，也可以填写模型 ID。" : undefined} />
              <label className="field">思考强度<select aria-label="思考强度" name="effort" defaultValue={editing?.effort ?? ""} disabled={busy}>
                <option value="">使用工具默认设置</option>
                {(selected === "codex" ? CODEX_EFFORTS : ["low", "medium", "high", "xhigh", "max"]).map(level => <option key={level}>{level}</option>)}
              </select></label>
            </>}
          <small>项目单独指定的执行方案优先。</small>
        </fieldset>
        {permission === "read" && <p>只读适合检查和解答问题。要修改工程文件，请选择「工作区可写」。</p>}
        {permission === "edit" && <p>允许修改工作区文件。请先用测试项目确认效果。</p>}
        {permission === "full" && <p role="alert">完全访问可能影响项目外的文件。请确认你信任此助手。</p>}
        {selected === "antigravity" && <p>此权限允许 agy 按自己的设置访问本机，范围可能超过当前项目。命令启用 agy 的终端沙盒选项，原生审批仍有效。只读和工作区限写暂未验证。</p>}
        {error && <ErrorLine>{error}</ErrorLine>}
        <div className="router-actions"><Button onClick={() => { if (standalone) return standalone.close(); setSelected(""); if (editing) { setResult(null); setEditing(undefined); } }} disabled={busy}>取消</Button>
          <Button type="submit" variant="primary" busy={busy}>{editing ? "保存修改" : simple ? "保存助手" : "注册 Agent"}</Button></div>
      </form>;
  if (standalone) return <dialog ref={dialog} className="dialog" aria-label="编辑助手默认值"
    onCancel={event => { event.preventDefault(); if (!busy || loadingId) standalone.close(); }}>
    <h2>编辑助手默认值</h2>
    <p>更改会影响所有使用此助手的项目。</p>
    {editor || <>{error ? <ErrorLine>{error}</ErrorLine> : <p role="status">正在读取助手配置…</p>}
      <Button onClick={standalone.close}>返回</Button></>}
  </dialog>;
  return <Panel icon={Bot} className="agent-setup" title={simple ? "执行助手" : "本机 Agent"} extra={<Button icon={ScanSearch} disabled={busy} onClick={() => void scan()}>{simple ? "扫描本机助手" : "扫描本机 Agent"}</Button>}>
    {agents && <div className="agent-library">
      <span className="sr-only">已添加 {agents.length} 个助手</span>
      {!connected && <p role="status">服务未连接，在线状态待核对。</p>}
      {agents.map(agent => {
        const config = defaults[agent.id];
        const expanded = editing?.agent === agent.id;
        const Icon = agent.use === "codex" ? CodeXml : agent.use === "dsh" ? Terminal : agent.use === "antigravity" ? Orbit : Sparkles;
        const subtitle = [agent.use, config?.model ?? "默认模型", config?.effort].filter(Boolean).join(" · ");
        return <div key={agent.id} className="saved-agent" data-expanded={expanded}>
          <div className="assistant-row">
            <span className="assistant-avatar" data-kind={agent.use}><Icon size={18} /></span>
            <div className="assistant-label"><strong>{agent.name}</strong><small title={subtitle}>{subtitle}</small></div>
            {config?.access && <span className="assistant-permission">{accessLabel[config.access]}</span>}
            <span className="assistant-online" data-online={!!connected && agent.online}
              title={connected && agent.online ? "执行服务在线，登录状态以实际任务为准" : "执行服务未连接"}>
              {!connected ? "待核对" : agent.online ? "在线" : "离线"}
            </span>
            {config?.revision && <Button disabled={busy} aria-expanded={expanded} aria-label={(expanded ? "收起 " : "编辑 ") + agent.name}
              onClick={() => {
                if (!expanded) return void edit(config);
                setEditing(undefined); setSelected(""); setResult(null); setError("");
              }}>{loadingId === agent.id ? "读取中…" : expanded ? "收起" : "编辑"}</Button>}
          </div>
          {expanded && editor}
        </div>;
      })}
      {needsApproval && !agents.some(agent => agent.use === "antigravity" && defaults[agent.id]?.revision) &&
        <div className="assistant-row"><div className="assistant-label"><strong>Google Antigravity</strong><small>已检测到，需要完全访问权限，尚未添加。</small></div>
          <Button disabled={busy} onClick={() => void scan(true)}>配置权限</Button></div>}
    </div>}
    <details key={String(!!agents?.length)} className="agent-steps" open={!agents?.length}>
      <summary>如何添加并使用助手</summary>
      <ol>
        <li>安装助手的命令行工具，在终端打开并按提示登录。使用 Codex 时输入 <code>codex</code>，Antigravity 输入 <code>agy</code>。</li>
        <li>打开控制台时自动添加支持只读的工具。点「编辑」调整权限和模型。需要完全访问的 Antigravity 请点「配置权限」并手动授权。</li>
        <li>添加项目时选中已保存的助手和项目文件夹。新建会话，选择项目，切换到「智能执行」。</li>
      </ol>
      <small>建议先试「只读查看 README.md，告诉我标题」。可以在添加助手时选模型和思考强度。</small>
    </details>
    {notice && <Notice>{notice}</Notice>}
    {busy && !loadingId && !selected && <p className="agent-feedback" role="status">正在检查本机工具，请稍候…</p>}
    {result && !editing && <div className="router-form" ref={results}>
      <strong>扫描结果</strong>
      <small>{available ? "发现 " + available + " 个未添加的工具。" : "没有发现新的可用工具。"}
        {simple && result.agents.some(item => item.registered.length > 0) && "已添加的助手可在上方直接编辑。"}</small>
      <ul className="summary-list">{scanRows.map((item) => <li key={item.kind}>
        <div><strong>{item.name}</strong>
          {simple && <small>{item.registered.length ? "已添加 · " + item.registered.map(id => agents?.find(a => a.id === id)?.name ?? id).join("、") : item.program && "尚未添加此工具"}</small>}
          <small>终端命令 <code>{commands[item.kind]}</code></small>
          {!simple && item.program && <small className="local-agent-path">{item.program} · {item.version ?? "版本未知"}</small>}
          {!simple && item.registered.length > 0 && <small>已注册 {item.registered.join("、")}</small>}
          {item.reason && <small>{item.reason}</small>}
          {item.authentication === "required" && <small>请在终端运行 agy，完成 Google 登录或配置官方认证。</small>}
          {item.authentication === "unverified" && !item.executionVerified && <small>实际执行时确认 CLI 授权。</small>}
          {!simple && item.capabilities.length > 0 && <small>已确认 CLI 选项 {item.capabilities.join("、")}</small>}
          {item.program && <small>{item.executionVerified ? "已有成功执行记录" : "真实任务待验证"}</small>}
        </div>
        <Badge tone={item.adapter ? "green" : "neutral"}>
          {!item.program ? "未发现" : item.adapter ? simple ? "已检测到" : "适配器检查通过" : "已安装，检查未通过"}
        </Badge>
        {item.adapter && <Button disabled={busy || !result.workers.length} onClick={() => { setSelected(item.kind); setPermission(item.kind === "antigravity" ? "" : "read"); setNotice(""); setError(""); }}>{item.registered.length ? "另加一个" : simple ? "添加助手" : "添加 Agent"}</Button>}
      </li>)}</ul>
      {!result.workers.length && <p className="muted">{simple ? "本机执行服务尚未配置。请先启动本机服务。" : "本机配置中没有已登记的 Worker。"}</p>}
      {editor}
    </div>}
    {error && !editor && <ErrorLine>{error}</ErrorLine>}
  </Panel>;
}
