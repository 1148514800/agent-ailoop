import { useState } from "react";
import type { AgentScan, LocalAgentKind } from "../shared/router.ts";
import { api, messageOf } from "./data.ts";
import type { Act } from "./runs.tsx";
import { Badge, Button, ErrorLine, Notice, Panel } from "./ui.tsx";

export function LocalAgents({ act, simple = false }: { act: Act; simple?: boolean }) {
  const [result, setResult] = useState<AgentScan | null>(null);
  const [selected, setSelected] = useState<LocalAgentKind | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const candidates = result?.agents.filter((item) => item.adapter) ?? [];
  async function scan() {
    setBusy(true);
    setError("");
    setNotice("");
    try { setResult(await api<AgentScan>("/router/agents/scan")); }
    catch (error) { setError(messageOf(error)); }
    finally { setBusy(false); }
  }
  return <Panel title={simple ? "添加执行助手" : "本机 Agent"} extra={<Button busy={busy} onClick={() => void scan()}>{simple ? "扫描本机助手" : "扫描本机 Agent"}</Button>}>
    {result && <div className="router-form">
      <ul className="summary-list">{result.agents.map((item) => <li key={item.kind}>
        <div><strong>{item.name}</strong>
          {item.program && <small className="local-agent-path">{item.program} · {item.version ?? "版本未知"}</small>}
          {item.registered.length > 0 && <small>已注册 {item.registered.join("、")}</small>}
          {item.reason && <small>{item.reason}</small>}
          {item.authentication === "required" && <small>请在终端运行 agy，完成 Google 登录或配置官方认证。</small>}
          {item.authentication === "unverified" && !item.executionVerified && <small>实际执行时确认 CLI 授权。</small>}
          {!simple && item.capabilities.length > 0 && <small>已确认 CLI 选项 {item.capabilities.join("、")}</small>}
          {item.program && <small>{item.executionVerified ? "已有成功执行记录" : "真实任务待验证"}</small>}
        </div>
        <Badge tone={item.adapter ? "green" : "neutral"}>
          {!item.program ? "未发现" : item.adapter ? "适配器检查通过" : "已安装，检查未通过"}
        </Badge>
        {item.adapter && <Button disabled={busy || !result.workers.length} onClick={() => setSelected(item.kind)}>{simple ? "添加助手" : "添加 Agent"}</Button>}
      </li>)}</ul>
      {!result.workers.length && <p className="muted">{simple ? "本机执行服务尚未配置。请先启动本机服务。" : "本机配置中没有已登记的 Worker。"}</p>}
      {selected && <form key={selected} className="router-form" onSubmit={async (event) => {
        event.preventDefault();
        const body = Object.fromEntries(new FormData(event.currentTarget));
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const { agentId } = await act<{ agentId: string }>("/router/agents", { ...body, kind: selected });
          setSelected("");
          setNotice(simple ? "助手已添加，可以为项目选择它。" : "中台已加载 " + agentId + "。");
          setResult(await api<AgentScan>("/router/agents/scan"));
        } catch (error) { setError(messageOf(error)); }
        finally { setBusy(false); }
      }}>
        <p>添加 {candidates.find((agent) => agent.kind === selected)?.name}</p>
        <div className="router-controls">
          <label className="field">{simple ? "助手名称" : "Agent 名称"}<input name="name" maxLength={80} required /></label>
          <label className="field">{simple ? "执行位置" : "本机 Worker"}<select name="worker">{result.workers.map((worker) => <option key={worker}>{worker}</option>)}</select></label>
          <label className="field">执行权限<select name="access" defaultValue={selected === "antigravity" ? "" : "read"} required>
            {selected === "antigravity" ? <option value="" disabled>请选择并确认权限</option> : <>
              <option value="read">只读</option><option value="edit">工作区可写</option>
            </>}
            <option value="full">完全访问本机</option>
          </select></label>
        </div>
        {selected === "antigravity" && <Notice>此权限允许 agy 按自己的设置访问本机，范围可能超过当前项目。命令启用 agy 的终端沙盒选项，原生审批仍有效。只读和工作区限写暂未验证。</Notice>}
        <div className="router-actions"><Button onClick={() => setSelected("")} disabled={busy}>取消</Button>
          <Button type="submit" variant="primary" busy={busy}>{simple ? "保存助手" : "注册 Agent"}</Button></div>
      </form>}
    </div>}
    {error && <ErrorLine>{error}</ErrorLine>}
    {notice && <Notice>{notice}</Notice>}
  </Panel>;
}
