import { useEffect, useState } from "react";
import type { Incident, WatchdogPage, WatchdogSettings } from "../shared/watchdog.ts";
import { api, messageOf } from "./data.ts";

const components: Record<string, string> = { watchdog: "Watchdog", console: "控制台", router: "Router", hub: "Hub", "hub-stream": "Hub 事实流",
  coordinator: "任务协调", proactive: "主动工作", "console-facts": "控制台事实消费者" };
const statuses: Record<string, string> = { healthy: "正常", degraded: "部分异常", unreachable: "不可连接", stale: "信息过期",
  unknown: "待核对", idle: "空闲", busy: "执行中", offline: "离线", open: "未解决", acknowledged: "已知晓",
  recovering: "正在核对", resolved: "已解决", suppressed: "已静默", completed: "已完成", checking: "待核对", declined: "未获授权",
  critical: "严重", warning: "警告", info: "提示" };
const kinds: Record<string, string> = {
  "console-unavailable": "控制台不可用", "console-database": "会话数据库不可用", "hub-unavailable": "Hub 状态不可核对",
  "hub-continuity": "Hub 身份或事实变化", "hub-stream": "事实流待同步", "loop-stale": "循环长时间未完成",
  "execution-timeout": "超过登记执行时限", "worker-timeout-reported": "Worker 已报告超时停止", heartbeat: "Worker 心跳异常", "run-unknown": "Run 结果未知", "progress-unverified": "疑似无进展", "session-overlap": "原生会话并行冲突",
  "duplicate-delivery": "事件关联多个执行", "approval-wait": "等待用户审批", "unknown-receipt": "操作回执待核对",
  "recovery-wait": "提交前长期等待", backlog: "队列积压", "budget-exceeded": "预算超过当前额度", "parallel-exceeded": "达到并发上限",
  "invalid-authorization": "主动权限失效", "unsafe-access": "自动任务权限异常", cooldown: "自动任务冷却期异常",
  "proactive-recursion": "主动任务递归", "repeated-classification": "事件重复分类",
  "event-claim": "事件认领异常", "event-conflict": "事件认领待核对", "retries-stalled": "重试未推进",
};
const modes = { monitor: "仅监测", notify: "本地网页提醒", intervene: "允许安全暂停主动工作" };
const stamp = (time: number | null) => time ? new Date(time).toLocaleString("zh-CN") : "—";
const controls: [keyof Omit<WatchdogSettings, "mode" | "enabled">, string, number, number][] = [
  ["interval", "检查间隔（秒）", 1, 300], ["failures", "连续异常次数", 1, 10], ["recovery", "连续恢复次数", 1, 10],
  ["heartbeat", "心跳过期（秒）", 60, 3600], ["progress", "疑似无进展（秒）", 60, 86400],
  ["unknown", "未知回执（秒）", 1, 86400], ["waiting", "恢复等待（秒）", 1, 86400],
  ["approval", "审批提醒（秒）", 60, 86400], ["backlog", "队列数量", 1, 256], ["cooldown", "告警冷却（秒）", 1, 86400],
];
function Settings({ page, save }: { page: WatchdogPage; save(settings: WatchdogSettings): Promise<void> }) {
  return <details>
    <summary>监督设置</summary>
    <form key={JSON.stringify(page.settings)} className="conversation-control-form" onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const draft = { ...page.settings, enabled: form.has("enabled"), mode: String(form.get("mode")) as WatchdogSettings["mode"] };
      for (const [key, , ,] of controls) draft[key] = Number(form.get(key)) * (["recovery","failures","backlog"].includes(key) ? 1 : 1000);
      void save(draft);
    }}>
      <label><input name="enabled" type="checkbox" defaultChecked={page.settings.enabled} /> 启用监测</label>
      <label>监督模式 <select name="mode" defaultValue={page.settings.mode}>
        {Object.entries(modes).map(([value, label]) => <option key={value} value={value} disabled={value === "intervene" && !page.allowPause}>{label}</option>)}
      </select></label>
      {controls.map(([key, label, min, max]) => <label key={key}>{label}
        <input name={key} type="number" required min={min} max={max} defaultValue={page.settings[key] / (["recovery","failures","backlog"].includes(key) ? 1 : 1000)} />
      </label>)}
      <button type="submit">保存监督设置</button>
    </form>
  </details>;
}
export function WatchdogDashboard({ csrf }: { csrf: string }) {
  const [data, setData] = useState<WatchdogPage>();
  const [error, setError] = useState("");
  const [filters, setFilters] = useState({ state: "", severity: "", project: "", kind: "" });
  const [before, setBefore] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [confirm, setConfirm] = useState<string>();
  const query = new URLSearchParams({ ...filters, before }).toString();
  useEffect(() => {
    if (!csrf) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const page = await api<WatchdogPage>("/watchdog?" + query, { signal: stop.signal });
        if (!stop.signal.aborted) { setData(page); setError(""); }
      } catch (fail) {
        if (!stop.signal.aborted) { setData(undefined); setError(messageOf(fail)); }
      } finally {
        if (!stop.signal.aborted) timer = setTimeout(update, 5000);
      }
    };
    void update();
    return () => { stop.abort(); clearTimeout(timer); };
  }, [csrf, query, refresh]);
  async function write(path: string, body: object) {
    try { await api("/watchdog" + path, { csrf, body }); setConfirm(undefined); setRefresh((value) => value + 1); }
    catch (failure) { setError(messageOf(failure)); }
  }
  function item(incident: Incident) {
    const { id, evidence, first, last, count, operation, run, state, severity, threshold, kind } = incident;
    return <details key={id} className="conversation-turn">
      <summary>{kinds[kind] ?? kind} · {statuses[severity]} · {statuses[state]}</summary>
      <p>{evidence}</p>
      <p>首次 {stamp(first)} · 最近 {stamp(last)} · 共 {count} 次 · 阈值 {threshold >= 1000 ? threshold / 1000 + " 秒" : threshold}</p>
      {incident.project && <p>项目 {incident.project}</p>}
      {run && <a href={"#router/" + run}>Run #{run}</a>}
      {operation && <p>原操作 <code>{operation}</code></p>}
      {state !== "resolved" && <div className="conversation-control-buttons">
        <button type="button" onClick={() => void write("/incidents/" + id + "/acknowledge", {})}>标记已知晓</button>
        <button type="button" onClick={() => void write("/incidents/" + id + "/suppress", {})}>暂时静默</button>
        {incident.component === "operation" && <button type="button" onClick={() => setConfirm(id)}>核对原操作</button>}
      </div>}
      {confirm === id && <p>由原协调器核对该操作，并按已有授权处理提交前等待。
        {" "}<button type="button" onClick={() => void write("/incidents/" + id + "/review", { confirm: true })}>确认核对</button>
        {" "}<button type="button" onClick={() => setConfirm(undefined)}>取消</button>
      </p>}
    </details>;
  }
  return <section className="conversation-panel" aria-label="系统监督">
    <h1>系统监督</h1>
    {error && <p role="alert">{error}</p>}
    {data && <>
      <p>{modes[data.settings.mode]} · 最近检查 {stamp(data.at)}</p>
      {data.settings.mode !== "monitor" && data.incidents.some(({ state, severity }) => state === "open" && severity !== "info") &&
        <p role="status">有新的异常需要核对</p>}
      <div className="watchdog-grid">
        {Object.entries(data.health).map(([id, health]) => <article key={id} className="conversation-turn">
          <h2>{components[id] ?? id}</h2><p>{statuses[health.state]} · {health.evidence}</p><small>{health.source}</small>
        </article>)}
      </div>
      {data.workload && <p>在线 Worker {data.workers.filter(({ state }) => ["busy","idle"].includes(state)).length} · 执行 {data.workload.running} · 排队 {data.workload.queued} · 审批 {data.workload.approval} · 未知 {data.workload.unknown}</p>}
      {data.workers.map(({ id, state, seen, agents, runs }) => <p key={id}>{id} · {statuses[state]} · {agents.join("、")} · {stamp(seen)}
        {runs.map((run) => <a key={run} href={"#router/" + run}> Run #{run}</a>)}</p>)}
      {data.supervision && <p>{data.supervision.queues.map(({ name, size }) => name + " " + size).join(" · ")}</p>}
      {!!data.supervision?.policies.length && <details><summary>主动工作预算</summary>
        {data.supervision.policies.map((policy) => <p key={policy.id}>{policy.project} · 模型 {policy.model}/{policy.modelLimit}
          {" · 自动任务 "}{policy.tasks}/{policy.taskLimit} · 待核对模型 {policy.unknownModels} · 待核对执行 {policy.unknownTasks}</p>)}
      </details>}
      <Settings page={data} save={(settings) => write("/settings", settings)} />
      <h2>异常中心</h2>
      <div className="conversation-control-buttons">
        <select aria-label="异常状态" value={filters.state} onChange={(event) => { setBefore(""); setFilters({ ...filters, state: event.target.value }); }}>
          <option value="">全部状态</option>{["open","acknowledged","suppressed","resolved"].map((state) => <option key={state} value={state}>{statuses[state]}</option>)}
        </select>
        <select aria-label="严重程度" value={filters.severity} onChange={(event) => { setBefore(""); setFilters({ ...filters, severity: event.target.value }); }}>
          <option value="">全部程度</option>{["critical","warning","info"].map((value) => <option key={value} value={value}>{statuses[value]}</option>)}
        </select>
        <select aria-label="异常类型" value={filters.kind} onChange={(event) => { setBefore(""); setFilters({ ...filters, kind: event.target.value }); }}>
          <option value="">全部类型</option>{Object.entries(kinds).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <input aria-label="按项目编号筛选" placeholder="项目编号" value={filters.project} onChange={(event) => { setBefore(""); setFilters({ ...filters, project: event.target.value }); }} />
      </div>
      {data.incidents.length ? data.incidents.map(item) : <p>没有符合条件的异常记录。</p>}
      {before && <button type="button" onClick={() => setBefore("")}>回到最新</button>}
      {data.next && <button type="button" onClick={() => setBefore(data.next!)}>下一页</button>}
      {!!data.recoveries.length && <details><summary>处置记录</summary>{data.recoveries.map((row) =>
        <p key={row.operation}>{stamp(row.at)} · {row.reason} · {statuses[row.state] ?? row.state} · {row.authorization} · {row.attempts} 次</p>)}</details>}
    </>}
  </section>;
}
