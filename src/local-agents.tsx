import { useEffect, useRef, useState } from "react";
import type { AgentScan, LocalAgentKind, RouterProject } from "../shared/router.ts";
import { api, messageOf } from "./data.ts";
import type { Agent } from "../shared/types.ts";
import type { Act } from "./runs.tsx";
import { Badge, Button, ErrorLine, Notice, Panel } from "./ui.tsx";

const commands = { codex: "codex", claude: "claude", dsh: "dsh", antigravity: "agy" };

export function LocalAgents({ act, simple = false, agents, projects, addProject, onSaved, connected }: {
  act: Act; simple?: boolean; agents?: Agent[]; projects?: RouterProject[]; connected?: boolean;
  addProject?(id: string): void; onSaved?(id: string): void;
}) {
  const results = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [permission, setPermission] = useState("");
  const [result, setResult] = useState<AgentScan | null>(null);
  const [selected, setSelected] = useState<LocalAgentKind | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const candidates = result?.agents.filter((item) => item.adapter) ?? [];
  useEffect(() => {
    if (selected) {
      form.current?.scrollIntoView({ block: "nearest" });
      form.current?.querySelector("input")?.select();
    }
  }, [selected]);
  useEffect(() => {
    if (result && !notice) results.current?.scrollIntoView({ block: "nearest" });
  }, [result, notice]);
  async function scan() {
    setBusy(true);
    setError("");
    setNotice("");
    setSelected("");
    try { setResult(await api<AgentScan>("/router/agents/scan")); }
    catch (error) { setError(messageOf(error)); }
    finally { setBusy(false); }
  }
  return <Panel className="agent-setup" title={simple ? "执行助手" : "本机 Agent"} extra={<Button busy={busy} onClick={() => void scan()}>{simple ? "扫描本机助手" : "扫描本机 Agent"}</Button>}>
    {simple && <div className="agent-library">
      <strong>{agents ? "已添加 " + agents.length + " 个助手" : "暂时无法读取助手列表"}</strong>
      {!connected && <p role="status">服务未连接，在线状态待核对。</p>}
      {agents?.map(agent => {
        const bound = projects?.filter(project => project.execution?.agent === agent.id ||
          project.plans?.some(plan => plan.enabled && plan.execution.agent === agent.id) ||
          Object.values(project.profiles ?? {}).some(profile => profile.agent === agent.id)).map(project => project.name);
        return <div key={agent.id} className="saved-agent">
          <div><strong>{agent.name}</strong><small>{agent.use} · {agent.worker}</small>
            {bound && <small>{bound.length ? "负责项目 · " + bound.join("、") : "尚未关联项目"}</small>}
            <small>{agent.totals.done ? "有完成记录" : "首次执行待验证"}</small>
          </div>
          <div><Badge dot tone={connected && agent.online ? "green" : "neutral"}>{!connected ? "待核对" : agent.online ? "服务在线" : "服务离线"}</Badge>
            {addProject && <Button aria-label={"为 " + agent.name + " 添加项目"} onClick={() => addProject(agent.id)}>添加项目</Button>}
          </div>
        </div>;
      })}
      <small>在线表示执行服务已连接。助手的登录状态需要通过实际任务验证。</small>
    </div>}
    <details key={String(!!agents?.length)} className="agent-steps" open={!agents?.length}>
      <summary>如何添加并使用助手</summary>
      <ol>
        <li>安装助手的命令行工具，在终端打开并按提示登录。使用 Codex 时输入 <code>codex</code>，Antigravity 输入 <code>agy</code>。</li>
        <li>点上方「{simple ? "扫描本机助手" : "扫描本机 Agent"}」，选中工具，填写名称、选择权限并保存。扫描不会自动添加。</li>
        <li>添加项目时选中已保存的助手和项目文件夹。新建会话，选择项目，切换到「智能执行」。</li>
      </ol>
      <small>建议先试「只读查看 README.md，告诉我标题」。需指定模型时，在高级模式的执行方案中设置。</small>
    </details>
    {notice && <Notice>{notice}</Notice>}
    {busy && !selected && <p className="agent-feedback" role="status">正在检查本机工具，请稍候…</p>}
    {result && <div className="router-form" ref={results}>
      <strong>扫描结果</strong>
      <small>找到 {candidates.length} 个可添加的工具。{!candidates.length && "请确认终端能运行下列命令，再重新扫描。"}</small>
      <ul className="summary-list">{result.agents.map((item) => <li key={item.kind}>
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
      {selected && <form ref={form} key={selected} className="router-form" onSubmit={async (event) => {
        event.preventDefault();
        const body = Object.fromEntries(new FormData(event.currentTarget));
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const { agentId } = await act<{ agentId: string }>("/router/agents", { ...body, kind: selected });
          setSelected("");
          setNotice("已添加「" + body.name + "」。下一步，添加项目并选择这个助手。");
          results.current?.closest(".agent-setup")?.scrollIntoView({ block: "start" });
          onSaved?.(agentId);
          setResult(old => old && { ...old, agents: old.agents.map(item => item.kind === selected
            ? { ...item, registered: [...item.registered, agentId] } : item) });
        } catch (error) { setError(messageOf(error)); }
        finally { setBusy(false); }
      }}>
        <p>添加 {candidates.find((agent) => agent.kind === selected)?.name}</p>
        <div className="router-controls">
          <label className="field">{simple ? "助手名称" : "Agent 名称"}<input name="name" defaultValue={candidates.find(item => item.kind === selected && !item.registered.length)?.name} placeholder="例如 日常代码检查" maxLength={80} required /></label>
          <label className="field">{simple ? "执行位置" : "本机 Worker"}<select name="worker">{result.workers.map((worker) => <option key={worker}>{worker}</option>)}</select></label>
          <label className="field">执行权限<select name="access" value={permission} onChange={event => setPermission(event.target.value)} required>
            {selected === "antigravity" ? <option value="" disabled>请选择并确认权限</option> : <>
              <option value="read">只读</option><option value="edit">工作区可写</option>
            </>}
            <option value="full">完全访问本机</option>
          </select></label>
        </div>
        <small>名称用来区分助手。执行位置选当前电脑，保存后仍需在项目中选择此助手。</small>
        {permission === "read" && <p>只读适合检查和解答问题。要修改工程文件，请选择「工作区可写」。</p>}
        {permission === "edit" && <p>允许修改工作区文件。请先用测试项目确认效果。</p>}
        {permission === "full" && <p role="alert">完全访问可能影响项目外的文件。请确认你信任此助手。</p>}
        {selected === "antigravity" && <p>此权限允许 agy 按自己的设置访问本机，范围可能超过当前项目。命令启用 agy 的终端沙盒选项，原生审批仍有效。只读和工作区限写暂未验证。</p>}
        <div className="router-actions"><Button onClick={() => setSelected("")} disabled={busy}>取消</Button>
          <Button type="submit" variant="primary" busy={busy}>{simple ? "保存助手" : "注册 Agent"}</Button></div>
      </form>}
    </div>}
    {error && <ErrorLine>{error}</ErrorLine>}
  </Panel>;
}
