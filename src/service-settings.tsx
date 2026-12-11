import { useEffect, useState } from "react";
import { api, messageOf } from "./data.ts";

type Settings = { recover: boolean; watchdog: boolean };
type Snapshot = { login: boolean; service: null | {
  settings: Settings;
  maintenance?: string;
  upgrade?: string | null;
  lastBackup?: string | null;
  work?: { running: number | null; unknownRuns: number | null };
  monitored?: Record<string, string>;
  hub?: { workers: number } | null;
  components: { name: string; health: string; ownership: string; previousInstance?: boolean; recovery?: { status: string; since: number } }[];
} };
const names: Record<string,string> = { hub: "Hub / Worker", console: "Console", watchdog: "Watchdog", worker: "独立 Worker" };
const health: Record<string,string> = { ready: "已就绪", down: "未运行", other: "待核对", disabled: "随 Hub 运行或未配置" };
const maintenance: Record<string,string> = {
  normal: "正常运行", draining: "禁止领取，等待已有任务结束", frozen: "已冻结执行", unknown: "待核对",
};
const upgrades: Record<string,string> = {
  draining: "等待静止", upgrading: "备份并启动目标版本", verifying: "核对事实与服务", releasing: "恢复任务领取", needs_review: "待人工核对",
};
const monitored: Record<string,string> = {
  healthy: "健康", degraded: "部分能力异常", unreachable: "无法连接", stale: "数据过期", unknown: "待核对",
};
export function ServiceSettingsPanel({ csrf }: { csrf: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState("");
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    if (!csrf) return;
    const stop = new AbortController();
    const update = () => void api<Snapshot>("/services", { signal: stop.signal }).then((result) => {
      if (!stop.signal.aborted) { setSnapshot(result); setError(""); }
    }, (failure) => { if (!stop.signal.aborted) setError(messageOf(failure)); });
    update();
    const timer = setInterval(update, 15000);
    return () => { stop.abort(); clearInterval(timer); };
  }, [csrf, epoch]);
  const service = snapshot?.service;
  return <section className="conversation-turn" aria-label="后台运行">
    <h2>后台运行</h2>
    {error && <p role="alert">{error}</p>}
    {snapshot && <p>{service ? "服务管理器在线" : "服务管理器未连接"} · 登录后自动启动{snapshot.login ? "已启用" : "未启用"}</p>}
    {service?.maintenance && <p>维护 · {maintenance[service.maintenance]}{service.work &&
      <> · 执行中 {service.work.running ?? "待核对"} · 结果未知 {service.work.unknownRuns ?? "待核对"}</>}</p>}
    {service?.upgrade && <p>升级 · {upgrades[service.upgrade] ?? "待核对"}</p>}
    {service?.lastBackup && <p>最近完整备份 · {new Date(service.lastBackup).toLocaleString("zh-CN")}</p>}
    {service?.hub && <p>Hub 已登记在线 Worker · {service.hub.workers}</p>}
    {service?.components.map(({ name, health: state, ownership, previousInstance, recovery }) => <p key={name}>
      {names[name] ?? name} · {health[state] ?? state}{ownership === "external" && " · 外部进程"}
      {service.monitored?.[name] && <> · 监督{monitored[service.monitored[name]] ?? "待核对"}</>}
      {previousInstance && <> · 原进程待人工核对，请使用原启动方式处理。</>}
      {recovery && <> · 最近状态更新于 {new Date(recovery.since).toLocaleString("zh-CN")}{recovery.status === "circuit-open" && " · 自动恢复已熔断"}</>}
    </p>)}
    {service && <form key={JSON.stringify(service.settings)} onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      void api("/services", { csrf, body: { recover: form.has("recover"), watchdog: form.has("watchdog") } })
        .then(() => setEpoch((value) => value + 1), (failure) => setError(messageOf(failure)));
    }}>
      <label><input name="recover" type="checkbox" defaultChecked={service.settings.recover} /> 自动恢复 Console 和 Watchdog</label>{" "}
      <label><input name="watchdog" type="checkbox" defaultChecked={service.settings.watchdog} /> 启动时运行 Watchdog</label>{" "}
      <button type="submit">保存后台设置</button>
    </form>}
    <details><summary>安装、诊断及备份</summary>
      <p>启动 <code>npm run service -- start</code></p>
      <p>登录自启动 <code>npm run service -- autostart enable</code></p>
      <p>环境诊断 <code>npm run service -- doctor</code></p>
      <p>备份或升级 <code>npm run service -- backup</code> · <code>npm run service -- upgrade</code></p>
    </details>
  </section>;
}
