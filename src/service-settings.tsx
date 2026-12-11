import { useEffect, useState } from "react";
import { api, messageOf } from "./data.ts";

type Settings = { recover: boolean; watchdog: boolean };
type Snapshot = { login: boolean; service: null | {
  settings: Settings;
  components: { name: string; health: string; ownership: string; recovery?: { status: string; since: number } }[];
} };
const names: Record<string,string> = { hub: "Hub / Worker", console: "Console", watchdog: "Watchdog", worker: "独立 Worker" };
const health: Record<string,string> = { ready: "已就绪", down: "未运行", other: "待核对", disabled: "随 Hub 运行或未配置" };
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
    {service?.components.map(({ name, health: state, ownership, recovery }) => <p key={name}>
      {names[name] ?? name} · {health[state] ?? state}{ownership === "external" && " · 外部进程"}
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
