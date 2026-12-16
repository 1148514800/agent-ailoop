import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { RouterField, RouterSettings, RouterSettingsDraft } from "../shared/router-settings.ts";
import { api, ApiError, messageOf } from "./data.ts";
import { Button, ErrorLine, Notice } from "./ui.tsx";

type Snapshot = { settings: RouterSettings; revision: string };
type Operation = "test" | "save" | "test-and-save";
const fieldNames: Record<RouterField, string> = { enabled: "是否启用", baseUrl: "API Base URL", apiKey: "API Key", model: "模型 ID" };

export function useAiConnection(csrf: string, expired: () => void) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState("");
  const version = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const generation = ++version.current;
    try {
      let revision = "";
      const settings = await api<RouterSettings>("/router/config", {
        signal, onResponse: (response) => { revision = response.headers.get("etag") ?? ""; },
      });
      if (!signal?.aborted && version.current === generation) {
        setSnapshot({ settings, revision });
        setError("");
      }
    } catch (failure) {
      if (signal?.aborted || version.current !== generation) return;
      if (failure instanceof ApiError && failure.status === 401) expired();
      setSnapshot(undefined);
      setError(messageOf(failure));
    }
  }, [expired]);

  useEffect(() => {
    const controller = new AbortController();
    const read = () => void refresh(controller.signal);
    read();
    const interval = window.setInterval(read, 15_000);
    window.addEventListener("focus", read);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener("focus", read);
    };
  }, [refresh]);

  async function apply(draft: RouterSettingsDraft, revision: string, operation: Operation, signal?: AbortSignal) {
    const generation = ++version.current;
    try {
      let nextRevision = "";
      const route = "/router/config" + (operation === "save" ? "" : "/" + operation);
      const { settings } = await api<{ settings: RouterSettings }>(route, {
        body: draft, csrf, revision, signal, onResponse: (response) => { nextRevision = response.headers.get("etag") ?? ""; },
      });
      if (!signal?.aborted && version.current === generation) {
        setSnapshot({ settings, revision: nextRevision });
        setError("");
      } else if (!signal?.aborted) await refresh();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) expired();
      void refresh();
      throw failure;
    }
  }

  return { snapshot, error, refresh, apply };
}

export type AiConnectionState = ReturnType<typeof useAiConnection>;

const sourceLabel = { none: "未配置", file: "本机配置文件", environment: "进程环境变量", mixed: "本机配置文件和进程环境变量" };

function HttpWarning({ address }: { address: string }) {
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  if (url.protocol !== "http:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
  return <Notice>HTTP 会明文传输 API Key 和对话内容。请仅在可信网络中使用，公网建议使用 HTTPS。</Notice>;
}

export function AiConnection({ connection, guided = false, saved }: { connection: AiConnectionState; guided?: boolean; saved(): void }) {
  const { snapshot, error } = connection;
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState("");
  const [editVersion, setEditVersion] = useState(0);
  const settings = snapshot?.settings;
  const showForm = !!snapshot && (editing || guided);
  const label = !settings ? "正在检查 AI 配置…" :
    !settings.enabled ? "AI 未启用" : !settings.valid ? "AI 配置不完整或无效" :
    settings.connection === "verified" ? "连接已验证" : settings.connection === "failed" ? "AI 连接失败" : "已配置，待验证";
  return <div className="setup-copy ai-connection">
    {guided && <p>连接负责阅读任务、回答问题和选择执行方式的 AI。</p>}
    {error ? <><ErrorLine>{error}</ErrorLine><Button onClick={() => void connection.refresh()}>重新读取配置</Button></> : <>
      <div className="connection-summary">
        <div className="connection-model">
          {settings?.valid && settings.model && <strong>{settings.model}</strong>}
          <span className="ai-connection-state" data-status={settings?.enabled && settings.valid ? settings.connection : "unset"}>{label}</span>
        </div>
        {!guided && <label className="stream-toggle" title="仅对当前浏览器生效，供应商不支持流式输出时可关闭">
          流式回答<input type="checkbox" defaultChecked={localStorage.getItem("autoloop-stream") !== "off"}
            onChange={event => localStorage.setItem("autoloop-stream", event.target.checked ? "on" : "off")} />
        </label>}
        {settings && !showForm && <Button onClick={() => { setNotice(""); setEditing(true); }}>{settings.valid ? "更换模型" : "配置 AI"}</Button>}
      </div>
      {settings?.source.overrides.length ? <Notice>启动环境已锁定以下字段：{settings.source.overrides.map((field) => fieldNames[field]).join("、")}。</Notice> : null}
      {settings && !showForm && <HttpWarning address={settings.baseUrl} />}
      {notice && <Notice>{notice}</Notice>}
      {snapshot && showForm && <AiForm key={editVersion} initial={snapshot} connection={connection} guided={guided} cancel={() => setEditing(false)}
        reload={() => setEditVersion((value) => value + 1)}
        saved={(verified) => {
          setNotice(verified ? "连接测试通过，配置已生效。" : "配置已生效，连接尚未验证。");
          setEditing(false);
          saved();
        }} />}
    </>}
  </div>;
}

function AiForm({ initial, connection, guided, cancel, saved, reload }: {
  initial: Snapshot; connection: AiConnectionState; guided: boolean; cancel(): void; reload(): void; saved(verified: boolean): void;
}) {
  const starting = useRef(initial).current;
  const [enabled, setEnabled] = useState(starting.settings.source.kind === "none" ? true : starting.settings.enabled);
  const [baseUrl, setBaseUrl] = useState(starting.settings.baseUrl);
  const [model, setModel] = useState(starting.settings.model);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState<Operation>();
  const operationController = useRef<AbortController | null>(null);
  useEffect(() => () => operationController.current?.abort(), []);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const locked = (field: RouterField) => starting.settings.source.overrides.includes(field);
  const stale = connection.snapshot?.revision !== starting.revision;
  const addressChanged = baseUrl.trim().replace(/\/+$/, "") !== starting.settings.baseUrl.replace(/\/+$/, "");
  const needsExplicitKey = addressChanged && starting.settings.hasApiKey;

  function change<T>(set: (value: T) => void, value: T) {
    set(value);
    setNotice("");
    setError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || stale) return;
    const operation = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") as Operation | undefined;
    if (!operation) return;
    const draft = { enabled, baseUrl, model, ...(apiKey.trim() && { apiKey }) };
    const controller = new AbortController();
    operationController.current = controller;
    setBusy(operation);
    setError("");
    setNotice("");
    try {
      await connection.apply(draft, starting.revision, operation, controller.signal);
      if (controller.signal.aborted) return;
      if (operation === "test") setNotice("连接测试通过。点击「测试并保存」应用这份配置。");
      else {
        setApiKey("");
        saved(operation === "test-and-save");
      }
    } catch (failure) {
      if (controller.signal.aborted) setNotice("已取消等待测试结果。");
      else setError(messageOf(failure));
    } finally { operationController.current = null; setBusy(undefined); }
  }

  return <form className="ai-config-form" autoComplete="off" onSubmit={(event) => void submit(event)}>
    <fieldset disabled={!!busy}>
      <label className="option-check"><input type="checkbox" checked={enabled} disabled={locked("enabled")}
        onChange={(event) => change(setEnabled, event.target.checked)} />启用 AI Router</label>
      <label className="field">API Base URL<input value={baseUrl} type="url" maxLength={2048} disabled={locked("baseUrl")}
        placeholder="https://api.example.com/v1" onChange={(event) => change(setBaseUrl, event.target.value)} /></label>
      <HttpWarning address={baseUrl} />
      <label className="field">模型 ID<input value={model} maxLength={256} disabled={locked("model")} placeholder="服务提供的模型名称"
        onChange={(event) => change(setModel, event.target.value)} /></label>
      <label className="field">API Key<input type="password" value={apiKey} autoComplete="new-password" maxLength={8192} disabled={locked("apiKey")}
        placeholder={starting.settings.hasApiKey ? "已配置密钥" : "输入服务提供的密钥"} onChange={(event) => change(setApiKey, event.target.value)} />
        {locked("apiKey") ? <small>密钥来自启动环境。</small> : needsExplicitKey ? <small>更换 API 地址需要重新输入密钥。</small> :
          starting.settings.hasApiKey ? <small>留空可保留现有密钥。</small> : null}
      </label>
    </fieldset>
    <p className="muted">来源 {sourceLabel[starting.settings.source.kind]}</p>
    {error && <ErrorLine>{error}</ErrorLine>}
    {stale && <><ErrorLine>配置已在别处修改。</ErrorLine><Button disabled={!!busy} onClick={reload}>重新加载表单</Button></>}
    {notice && <Notice>{notice}</Notice>}
    <div className="ai-config-actions">
      {(busy === "test" || busy === "test-and-save") && <Button type="button" onClick={() => operationController.current?.abort()}>取消测试</Button>}
      {!guided && <Button disabled={!!busy} onClick={cancel}>取消</Button>}
      {!guided && <Button type="submit" value="save" disabled={stale || !!busy} busy={busy === "save"}>仅保存</Button>}
      <Button type="submit" value="test" disabled={stale || !!busy} busy={busy === "test"}>测试连接</Button>
      <Button type="submit" value="test-and-save" variant="primary" disabled={stale || !!busy || (guided && !enabled)} busy={busy === "test-and-save"}>测试并保存</Button>
    </div>
  </form>;
}
