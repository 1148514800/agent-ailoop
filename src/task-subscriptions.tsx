import { useEffect, useState } from "react";
import type { RouterEventRecord, TaskSubscription } from "../shared/router-events.ts";
import { api, messageOf } from "./data.ts";

const states: Record<string, string> = {
  active: "等待 CI 完成", consumed: "已消费", revoked: "已撤销", expired: "已过期", waiting: "等待交付",
  queued: "排队等待原任务", accepted: "中台已接收", posting: "正在提交", unknown: "等待核对回执",
  blocked: "交付受阻", discarded: "已撤回", ignored: "已过滤", confirm: "等待确认",
  notified: "仅通知", model_unknown: "模型结果未确认", model_error: "模型分类失败", unclassified: "等待分类",
  handed_off: "已转任务协调器",
};

export function TaskSubscriptions({ route, csrf, canSubscribe, rootRun, currentStage, currentStatus }: {
  route: string; csrf: string; canSubscribe: boolean; rootRun: number | null; currentStage: number | null; currentStatus?: string;
}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ available: string[]; subscriptions: TaskSubscription[]; events: RouterEventRecord[] }>();
  const [repo, setRepo] = useState("");
  const [sha, setSha] = useState("");
  const [hours, setHours] = useState(24);
  const [issue, setIssue] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    const load = () => void api<NonNullable<typeof data>>(route, { csrf, signal: abort.signal }).then((value) => {
      if (!abort.signal.aborted) setData(value);
    }, (error) => { if (!abort.signal.aborted) setIssue(messageOf(error)); });
    load();
    const timer = window.setInterval(load, 4000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [open, csrf, route, revision]);
  async function submit(body: object, clear = false) {
    setBusy(true);
    setIssue("");
    try {
      await api(route, { csrf, body });
      if (clear) setSha("");
      refresh((old) => old + 1);
    } catch (error) { setIssue(messageOf(error)); }
    finally { setBusy(false); }
  }
  return <details onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>事件订阅</summary>
    {data && !data.available.length && <p>此项目尚未配置签名事件来源。</p>}
    {canSubscribe && !!data?.available.length && <form className="conversation-control-form" onSubmit={(event) => {
      event.preventDefault();
      void submit({ repo: repo || data.available[0], sha: sha.trim().toLowerCase(), hours }, true);
    }}>
      <label>GitHub 仓库 <select value={repo || data.available[0]} onChange={(event) => setRepo(event.target.value)}>
        {data.available.map((item) => <option key={item}>{item}</option>)}
      </select></label>
      <label>提交 SHA <input required pattern="[a-fA-F0-9]{40}" value={sha} onChange={(event) => setSha(event.target.value)} /></label>
      <label>有效期（小时） <input type="number" min={1} max={168} required value={hours} onChange={(event) => setHours(event.target.valueAsNumber)} /></label>
      <button disabled={busy}>创建一次性订阅</button>
    </form>}
    {data?.subscriptions.map((sub) => <div key={sub.id} className="conversation-control-form">
      <p>{sub.repo} · {sub.sha.slice(0, 12)} · {states[sub.status]} · {new Date(sub.expires).toLocaleString()} 到期</p>
      {["active", "consumed"].includes(sub.status) &&
        <button type="button" disabled={busy} onClick={() => void submit({ revoke: sub.id })}>撤销订阅</button>}
    </div>)}
    {data?.events.map((event) => <div key={event.id} className="conversation-control-form">
      <p>GitHub CI · {event.repo} · {event.sha.slice(0, 12)} · {event.conclusion}</p>
      <small>{event.path === "fast" ? "Fast Path" : event.path === "slow" ? "Slow Path" : "确定性过滤"}
        {" · "}{event.modelCalled ? "已调用模型" : "无模型调用"} · {states[event.status] ?? event.status}</small>
      <p>{event.reason}{event.runId && <> · <a href={"#router/" + rootRun + "?details=" + event.runId}>Run #{event.runId}</a>
        {event.runId === currentStage && currentStatus && " · " + currentStatus}</>}</p>
      {event.status === "confirm" && canSubscribe && <div className="conversation-control-buttons">
        <button type="button" disabled={busy} onClick={() => void submit({ event: event.id, approve: true })}>确认交付给本任务</button>
        <button type="button" disabled={busy} onClick={() => void submit({ event: event.id, approve: false })}>忽略事件</button>
      </div>}
    </div>)}
    {issue && <p role="alert">{issue}</p>}
  </details>;
}
