import { pauseKinds, type PauseEvidence } from "../shared/watchdog.ts";
import { rotateRunIds, duplicateDeliveries } from "./monitor.ts";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { closeSync, lstatSync, openSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { privateDirectory } from "../agent-autoloop/host/files.ts";
import { loadHub, hubSecrets } from "../server/hub.ts";
import { redactData } from "../server/router-context.ts";
import type { ComponentHealth, ConsoleSupervision, Finding, WatchdogPage } from "../shared/watchdog.ts";
import type { Fact, State } from "../shared/types.ts";
import { health, inspectConsole, inspectHub, jsonResponse, watchStream, type Cursor } from "./monitor.ts";
import { authorized, parseSettings, readToken, watchdogDirectory } from "./settings.ts";
import { openIncidents } from "./store.ts";

export function watchdogReply(res: ServerResponse, code: number, value: unknown) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" })
    .end(JSON.stringify(value));
}
export async function watchdogBody(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/json") throw Error("请使用 JSON 请求。");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16000) throw Error("请求过大。");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}
const fresh = (interval: number) => Math.max(60000, interval * 3);
const dangerous = new Set<string>(pauseKinds);
const idPattern = /^[a-f0-9-]{36}$/;

export function createWatchdog(options: { home: string; consolePort: number; allowPause: boolean; load?: typeof loadHub; log?(message: string): void }) {
  const directory = watchdogDirectory(options.home);
  const directoryInfo = lstatSync(directory, { throwIfNoEntry: false });
  if (directoryInfo && !directoryInfo.isDirectory()) throw Error("监督目录无效。");
  privateDirectory(directory);
  function privateFile(name: string) {
    const path = join(directory, name);
    try { closeSync(openSync(path, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = lstatSync(path);
    if (!info.isFile() || (process.platform !== "win32" && info.mode & 0o077)) throw Error("监督文件权限无效。");
    return path;
  }
  const lock = new DatabaseSync(privateFile("instance.sqlite"));
  try { lock.exec("BEGIN EXCLUSIVE"); }
  catch { lock.close(); throw Error("此数据目录已有运行中的 Watchdog。"); }
  let db: ReturnType<typeof openIncidents>;
  let token: string;
  try {
    const tokenPath = privateFile("token");
    if (lstatSync(tokenPath).size === 0) writeFileSync(tokenPath, randomBytes(32).toString("hex"));
    token = readToken(options.home);
    db = openIncidents(privateFile("incidents.sqlite"));
  } catch (error) { lock.close(); throw error; }
  const stop = new AbortController();
  const stream = watchStream((value) => db.write("cursor", value), db.read<Cursor>("cursor"));
  type Snapshot = Omit<WatchdogPage,"incidents"|"next"|"recoveries"|"settings"|"allowPause">;
  let current: Snapshot;
  function empty(): Snapshot {
    return { at: Date.now(), health: {}, identities: { hub: null, sequence: null, streamed: null }, workers: [], workload: null, supervision: null };
  }
  current = empty();
  let tick: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = Date.now();
  let revision = 0;
  let lastDeadline = 0;
  let deadlineIdentity: string | undefined;
  let privateValues = [token];
  const requests = new Set<Promise<void>>();
  const queues = new Map<string, { marker: string; size: number; since: number }>();
  const consoleURL = "http://127.0.0.1:" + options.consolePort;
  const load = options.load ?? loadHub;
  const internal = <T>(name: string, body?: object) => fetch(consoleURL + "/api/internal/watchdog/" + name, {
    redirect: "error", signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
    headers: { authorization: "Bearer " + token, ...(body && { "content-type": "application/json" }) },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  }).then((response) => jsonResponse<T>(response, 1024 * 1024));
  async function sample() {
    const settings = db.settings();
    const selectedRevision = revision;
    const at = Date.now();
    if (!settings.enabled) {
      stream.invalidate();
      current = { ...empty(), health: { watchdog: health("healthy", at, "watchdog", "监测已暂停。") } };
      return;
    }
    const results = await Promise.allSettled([internal<ConsoleSupervision>("sample"), (async () => {
      const hub = await load();
      privateValues = [token, ...hubSecrets(hub)];
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
      const [ping, state] = await Promise.all([
        fetch(hub.url + "/healthz", { signal, redirect: "error" }).then((response) => jsonResponse<{ok: boolean}>(response, 65536)),
        fetch(hub.url + "/v1/state", { signal, redirect: "error", headers: { authorization: "Bearer " + hub.owner } })
          .then((response) => jsonResponse<State>(response)).catch(() => null),
      ]);
      if (!ping.ok) throw Error("Hub 未通过健康检查");
      if (!state || !Number.isSafeInteger(state.seq) || state.seq < 0 || !Array.isArray(state.runs) ||
        !Array.isArray(state.agents) || !Array.isArray(state.cards) || !state.totals) return null;
      const feed = stream.observe(hub, state, stop.signal);
      return { state, feed, async deadlines() {
        if (!feed.verified || feed.changed) return [];
        if (deadlineIdentity !== feed.cursor.identity) { deadlineIdentity = feed.cursor.identity; lastDeadline = 0; }
        const active = state.runs.filter((run) => run.state === "claimed" && !run.stopping &&
          run.claimedAt && at - Date.parse(run.claimedAt) >= 60000);
        const ids = rotateRunIds([...active.map(({ id }) => id), ...db.deadlines(feed.cursor.identity)], lastDeadline);
        if (ids.length) lastDeadline = ids.at(-1)!;
        return (await Promise.all(ids.map(async (id) => {
          const since = AbortSignal.any([stop.signal, AbortSignal.timeout(3500)]);
          try {
            const observed = state.runs.find((run) => run.id === id);
            if (observed && !["claimed","unknown"].includes(observed.state)) return { run: id, limit: 0 };
            const facts = await fetch(hub.url + "/v1/runs/" + id + "/why", { redirect: "error", signal: since,
              headers: { authorization: "Bearer " + hub.owner } }).then((response) => jsonResponse<Fact[]>(response, 2 * 1024 * 1024));
            const rows = facts.flatMap(({ changes }) => changes);
            const saved = rows.findLast(({ table, row }) => table === "runs" && row?.id === id)?.row;
            if (!saved || saved.state === "unknown") return null;
            if (saved.state !== "claimed") return { run: id, limit: 0 };
            const started = facts.findLast(({ type, changes }) => type === "started" && changes.some(({ table, row }) => table === "runs" && row?.id === id));
            const config = rows.find(({ table, row }) => table === "config" && row?.version === saved.rules_version)?.row?.value as
              { agents?: Record<string, { timeout?: number }> } | undefined;
            const agent = config?.agents?.[String(saved.agent)];
            if (!agent || !started) return null;
            const minutes = agent.timeout ?? 180;
            const elapsed = at - new Date(started.at).getTime();
            if (!Number.isFinite(elapsed) || !Number.isFinite(minutes) || minutes <= 0) return null;
            return { run: id, limit: elapsed > minutes * 60000 ? minutes * 60000 : 0 };
          } catch { return null; }
        }))).filter((entry) => entry !== null);
      } };
    })()]);
    if (selectedRevision !== revision || stop.signal.aborted) return;
    const [consoleResult, hubResult] = results;
    const findings: Finding[] = [];
    const coverage = new Set(["console", "hub"]);
    const verified = new Set<string>();
    let hubAnchor: PauseEvidence["hub"] | undefined;
    const panel = empty();
    panel.at = at;
    function status(component: string, state: ComponentHealth["state"], source: string, evidence: string) {
      panel.health[component] = health(state, at, source, evidence);
    }
    function alert(component: string, kind: string, evidence: string, reference = component, threshold = settings.failures) {
      findings.push({ component, kind, reference, severity: "warning", evidence, threshold });
    }
    status("watchdog", "healthy", "watchdog", "监督周期已完成。");
    if (hubResult.status !== "fulfilled" || !hubResult.value) {
      stream.invalidate();
      const state = hubResult.status === "fulfilled" ? "degraded" : "unreachable";
      status("hub", state, "Hub /healthz 与 /v1/state", "无法核对最新 Hub 快照。");
      status("hub-stream", "unknown", "Hub SSE", "最新 Hub 快照不可用。");
      alert("hub", "hub-unavailable", "无法核对最新 Hub 快照。");
    } else {
      const { state, feed, deadlines } = hubResult.value;
      panel.identities = { hub: feed.cursor.identity, sequence: state.seq, streamed: feed.connected ? feed.cursor.sequence : null };
      status("hub", feed.changed ? "degraded" : "healthy", "Hub /v1/state", feed.changed ? "Hub 身份或事实连续性变化，正在验证。" : "已读取可信快照。");
      status("hub-stream", feed.verified ? "healthy" : "stale", "Hub SSE", feed.verified ? "流已核对至当前快照，允许空闲。" : "等待连接或追上当前事实。");
      if (feed.changed) alert("hub", "hub-continuity", "Hub 身份变更、序号回退或上一条事实已变化。");
      if (!feed.verified) alert("hub", "hub-stream", "未确认 SSE 已追上快照。");
      if (!feed.changed) {
        const view = inspectHub(state, feed.cursor.identity, at, settings, findings);
        Object.assign(panel, view);
        if (feed.verified && feed.cursor.fingerprint) {
          hubAnchor = { config: feed.cursor.config, sequence: feed.cursor.sequence, fingerprint: feed.cursor.fingerprint };
        }
        for (const { event, rule, run } of duplicateDeliveries(state.runs, feed.deliveries)) {
          findings.push({ component: "run", kind: "duplicate-delivery", reference: event + ":" + rule,
            run, hub: feed.cursor.identity, severity: "critical", evidence: "同一 Hub 事件在同一规则下同时有多个已领取 Run。", threshold: 1 });
        }
        for (const { run, limit } of await deadlines()) {
          if (limit) findings.push({ component: "deadline", kind: "execution-timeout", reference: String(run), run,
            hub: feed.cursor.identity, severity: "warning", evidence: "Hub 开始时间超过该轮绑定的 Agent 执行时限。", threshold: limit });
          else verified.add(["deadline",feed.cursor.identity,run].join(":"));
        }
        ["run", "worker", "approval"].forEach((group) => coverage.add(group));
      }
    }
    if (consoleResult.status === "fulfilled") {
      const value = consoleResult.value;
      const loopAge = fresh(settings.interval);
      status("console", value.database ? "healthy" : "degraded", "Console 监督接口", value.database ? "HTTP 与 SQLite 可用。" : "HTTP 可用，SQLite 无法读取。");
      status("router", value.router === "configured" ? "healthy" : "unknown", "本机 Router 配置", value.router === "configured" ? "配置可解析，本轮未调用模型。" : "模型尚未配置或配置无效。");
      for (const [name, stamp] of [["coordinator",value.coordinator],["proactive",value.proactive]] as const) {
        const recent = stamp !== null && at - stamp <= loopAge;
        const needed = value.database && (name === "proactive" ? !!value.master.enabled : value.queues.some(({ size }) => size > 0) || !!value.master.enabled);
        const stale = needed && at - started > loopAge && !recent;
        status(name, recent || value.database && !needed ? "healthy" : stale ? "stale" : "unknown",
          "Console 循环", recent ? "最近周期已完成。" : value.database && !needed ? "当前没有需要处理的工作。" : "等待循环完成时间。");
        if (stale) alert("console", "loop-stale", "循环长时间没有完成周期。", name, loopAge);
      }
      status("console-facts", value.facts.active ? "healthy" : "stale", "Console 事实消费者",
        value.facts.active ? "消费者已追上所见的事实。" : "消费者未同步。");
      if (!value.database) alert("console", "console-database", "Console 无法核对 SQLite。");
      else {
        panel.supervision = value;
        inspectConsole(value, null, settings, findings, queues, at);
        if (value.complete) ["operation","budget","queue","conflict"].forEach((group) => coverage.add(group));
      }
    } else {
      status("console", "unreachable", "Console 监督接口", "Console 当前不可访问。");
      for (const name of ["router","coordinator","proactive","console-facts"]) status(name, "unknown", "Console", "缺少最新 Console 快照。");
      alert("console", "console-unavailable", "Console 当前不可访问。");
    }
    if (selectedRevision !== revision || stop.signal.aborted) return;
    const safe = redactData(findings, privateValues);
    const incidents = db.observe(safe, coverage, at, settings, verified);
    for (const [name, value] of Object.entries(panel.health)) {
      if (current.health[name]?.state !== value.state) options.log?.(new Date(at).toISOString() + " " + name + " " + value.state);
    }
    current = redactData(panel, privateValues);
    const target = incidents.find(({ kind, reference, last }) => last === at && dangerous.has(kind) &&
      safe.some((item) => item.kind === kind && item.reference === reference));
    const evidenceVersion = panel.supervision?.active.find(({ id }) => id === target?.reference)?.version;
    if (target && evidenceVersion && hubAnchor && settings.mode === "intervene" && options.allowPause && panel.supervision?.master.enabled &&
        panel.health.hub?.state === "healthy" && panel.health["hub-stream"]?.state === "healthy") {
      const { generation } = panel.supervision.master;
      const operation = "pause:" + generation;
      const evidence: PauseEvidence = { incident: target.id, kind: target.kind, reference: target.reference,
        observed: target.last, generation, version: evidenceVersion, hub: hubAnchor };
      if (db.reserve(operation, target.id, at, settings.cooldown, "保护主动工作", "本机启动授权及监督设置", evidence)) {
        try {
          const result = await internal<{ state: string }>("pause", { operation, evidence });
          db.finish(operation, result.state === "paused" ? "completed" : "declined");
        } catch { /* The request may have arrived. Reconcile against the next observed master state. */ }
      }
    }
    if (panel.supervision && panel.health["hub-stream"]?.state === "healthy") {
      const pending = incidents.find((incident) => incident.last === at && incident.kind === "unknown-receipt" && panel.supervision!.operations
        .some(({ id, state }) => id === incident.reference && state !== "model-unknown"));
      if (pending && selectedRevision === revision) {
        const operation = "receipt:" + pending.id;
        if (db.reserve(operation, pending.id, at, settings.cooldown, "只读核对原回执", "默认只读监督")) {
          try {
            const receipt = await internal<{ state: string }>("receipt", { id: pending.reference, operation });
            db.finish(operation, receipt.state);
          } catch { /* The existing coordinator keeps checking the same key. */ }
        }
      }
    }
    if (panel.supervision) {
      for (const entry of db.recoveries()) {
        if (entry.state !== "checking" && entry.state !== "receipt-unknown") continue;
        if (!String(entry.operation).startsWith("pause:")) {
          if (panel.supervision.complete && (entry.incidentState === "resolved" ||
            !panel.supervision.operations.some(({ id, key }) => id === entry.reference && key === entry.original))) {
            db.finish(String(entry.operation), "no-longer-pending");
          } else if (entry.state === "checking" && at - Number(entry.at) >= Math.max(30000, settings.interval * 2)) {
            db.finish(String(entry.operation), "receipt-unknown");
          }
          continue;
        }
        const generation = Number(String(entry.operation).slice(6));
        if (!panel.supervision.master.enabled && panel.supervision.master.generation === generation + 1) {
          db.finish(String(entry.operation), "observed-paused");
        } else if (panel.supervision.master.generation !== generation) db.finish(String(entry.operation), "superseded");
      }
    }
  }
  function schedule(delay: number) {
    if (stop.signal.aborted) return;
    timer = setTimeout(() => {
      tick = sample().catch(() => {
        current = { ...empty(), health: { watchdog: health("degraded", Date.now(), "watchdog", "监督周期未完成，请检查本机服务。") } };
      }).finally(() => { tick = undefined; schedule(db.settings().interval); });
    }, delay);
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const origin = "http://127.0.0.1:" + ((server.address() as { port: number }).port);
    if (req.headers.host !== new URL(origin).host || req.headers.origin || req.headers["sec-fetch-site"] ||
        req.socket.remoteAddress !== "127.0.0.1" || !req.url?.startsWith("/") || req.url.startsWith("//")) {
      return watchdogReply(res, 403, { error: "监督接口仅接受受保护的本机请求。" });
    }
    if (!authorized(req.headers.authorization, token)) return watchdogReply(res, 401, { error: "监督凭据无效。" });
    const url = new URL(req.url, origin);
    if (req.method === "GET" && url.pathname === "/status") {
      const at = Date.now();
      const settings = db.settings();
      const value = at - current.at <= fresh(settings.interval) ? current : {
        ...empty(), health: { watchdog: health("stale", current.at, "watchdog", "最后一次检查已过期。") },
      };
      return watchdogReply(res, 200, { ...value, settings, allowPause: options.allowPause, ...db.page(url.searchParams), recoveries: db.recoveries() });
    }
    if (req.method === "POST" && url.pathname === "/settings") {
      const next = parseSettings(await watchdogBody(req));
      if (next.mode === "intervene" && !options.allowPause) return watchdogReply(res, 403, { error: "请先通过本机启动配置显式授权暂停。" });
      db.configure(next);
      if (!next.enabled) stream.invalidate();
      revision++;
      started = Date.now();
      if (!tick) { clearTimeout(timer); schedule(0); }
      return watchdogReply(res, 200, { ok: true });
    }
    const match = /^\/incidents\/([a-f0-9-]{36})\/(acknowledge|suppress|review)$/.exec(url.pathname);
    if (req.method === "POST" && match) {
      const [ , id, action] = match;
      const data = await watchdogBody(req);
      if (action !== "review") {
        const ok = db.acknowledge(id, action === "suppress", Date.now(), db.settings().cooldown);
        return watchdogReply(res, ok ? 200 : 409, { ok });
      }
      const incident = db.item(id);
      if (data.confirm !== true || !incident || incident.state === "resolved" || incident.component !== "operation" ||
          !idPattern.test(incident.reference) || incident.kind === "unknown-receipt" && !incident.operation) {
        return watchdogReply(res, 409, { error: "请确认一条可核对的原操作。" });
      }
      const operation = "review:" + id;
      if (!db.reserve(operation, id, Date.now(), db.settings().cooldown, "核对原操作", "网页人工确认")) {
        return watchdogReply(res, 409, { error: "原核对已提交或正在冷却。" });
      }
      try {
        const result = await internal<{ state: string }>("review", { id: incident.reference, operation });
        db.finish(operation, result.state);
      } catch { /* The coordinator may have received it. */ }
      return watchdogReply(res, 200, { ok: true });
    }
    return watchdogReply(res, 404, { error: "找不到监督接口。" });
  }
  const server = createServer((req, res) => {
    const response = handle(req, res).catch(() => {
      if (!res.headersSent) watchdogReply(res, 400, { error: "监督请求无法处理。" });
    });
    requests.add(response);
    void response.finally(() => requests.delete(response));
  });
  server.requestTimeout = 5000;
  return { server, start: () => schedule(0), async close() {
    if (stop.signal.aborted) return;
    stop.abort();
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    await Promise.allSettled([tick, stream.close(), ...requests]);
    db.close();
    lock.close();
  } };
}
