import { randomUUID } from "node:crypto";
import { maintenance, upgradeFile, verifyNoLocalAgent } from "./maintenance.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { statSync, renameSync, rmSync, appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { loadHub } from "../server/hub.ts";
import { consoleIdentity, consoleIdentityHeader } from "../server/console-identity.ts";
import { bundledHubCommit } from "../scripts/hub-version.ts";
import { watchdogBody, watchdogReply } from "../watchdog/service.ts";
import { jsonResponse } from "../watchdog/monitor.ts";
import { readToken } from "../watchdog/settings.ts";
import type { State } from "../shared/types.ts";
import type { ConsoleSupervision, WatchdogPage } from "../shared/watchdog.ts";
import { address, components, directory, home, mac, makePrivate, ports, readLocal, root, sameSignature, settings, serviceEnvironment, token, version, writeLocal, type Component } from "./config.ts";

type RecordEntry = { since: number; exits: number[]; status: string; instance?: string; pid?: number; root?: string };
type StateFile = { [K in Component]?: RecordEntry };
type Options = { autostart?: boolean };
const serviceDir = join(directory, "logs");
const stateFile = join(directory, "recovery.json");
const windowMs = 15 * 60000;
const cooldownMs = 10 * 60000;
const MAX_FAILURES = 4;
const scripts = { hub: ["scripts/hub.ts", "up"], worker: ["services/worker.ts"], console: ["server/main.ts"], watchdog: ["watchdog/main.ts"] };
const pub = { hub: "Hub / Worker", worker: "独立 Worker", console: "Console", watchdog: "Watchdog" };
const active = ["claimed", "unknown"];
function errorCode(error: unknown) {
  return (error as { cause?: { code?: string } })?.cause?.code;
}
function log(name: string, level: string, message: string) {
  const file = join(serviceDir, name + ".log");
  if ((existsSync(file) ? statSync(file).size : 0) >= 256 * 1024) {
    rmSync(file + ".1", { force: true });
    renameSync(file, file + ".1");
  }
  appendFileSync(file, new Date().toISOString() + " " + level + " " + message + "\n", { mode: 0o600 });
}

export async function hubState() {
  const hub = await loadHub();
  const options = { signal: AbortSignal.timeout(2500), redirect: "error" as const };
  const health = await fetch(hub.url + "/healthz", options).then((res) => jsonResponse<{ ok: boolean; commit: string }>(res, 16384));
  if (!health.ok || typeof health.commit !== "string") throw Error("Hub 健康数据无效。");
  const state = await fetch(hub.url + "/v1/state", { ...options, headers: { authorization: "Bearer " + hub.owner } })
    .then((res) => jsonResponse<State>(res));
  if (!Number.isSafeInteger(state.seq) || !Array.isArray(state.runs) || !Array.isArray(state.agents)) throw Error("Hub 状态无效。");
  return { hub, state, commit: health.commit };
}
async function watchdogState() {
  const response = await fetch(address(ports.watchdog) + "/status", {
    redirect: "error", signal: AbortSignal.timeout(2500), headers: { authorization: "Bearer " + readToken(home) },
  });
  return jsonResponse<WatchdogPage>(response, 1024 * 1024);
}

async function probe(name: Component, readings?: { hub: ReturnType<typeof hubState>; watchdog: ReturnType<typeof watchdogState> }) {
  try {
    if (name === "hub") {
      await (readings?.hub ?? hubState());
    } else if (name === "worker") {
      const { hub, state } = await (readings?.hub ?? hubState());
      if (hub.localService || !hub.localWorker) return "disabled";
      return state.agents.some(({ worker, online }) => worker === hub.localWorker && online) ? "ready" : "down";
    } else if (name === "console") {
      const response = await fetch(address(ports.console) + "/api/session", { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(1500) });
      if (response.status !== 204 || response.headers.get(consoleIdentityHeader) !== consoleIdentity(root, home)) return "other";
    } else {
      const page = await (readings?.watchdog ?? watchdogState());
      if (!page.health || !("watchdog" in page.health) && Object.keys(page.health).length !== 0) return "other";
    }
    return "ready";
  } catch (error) {
    if (errorCode(error) === "ECONNREFUSED") return "down";
    if (name === "watchdog" && (error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        await fetch(address(ports.watchdog) + "/status", { signal: AbortSignal.timeout(1000), redirect: "error" });
        return "other";
      } catch (failure) { return errorCode(failure) === "ECONNREFUSED" ? "down" : "other"; }
    }
    return "other";
  }
}
export async function supervisionHealth(snapshot = watchdogState()) {
  const page = await snapshot;
  return Object.fromEntries(Object.entries(page.health).map(([name, item]) =>
    [name, Date.now() - item.at <= Math.max(30000, page.settings.interval * 3) ? item.state : "stale"]));
}

export async function pendingState(snapshot = hubState()) {
  const supervision = async () => {
    const response = await fetch(address(ports.console) + "/api/internal/watchdog/sample", {
      signal: AbortSignal.timeout(2500), redirect: "error", headers: { authorization: "Bearer " + readToken(home) },
    });
    return jsonResponse<ConsoleSupervision>(response, 1024 * 1024);
  };
  const [execution, work] = await Promise.allSettled([snapshot, supervision()]);
  const verified = work.status === "fulfilled" && work.value.database && work.value.complete ? work.value : null;
  return {
    running: execution.status === "fulfilled" ? execution.value.state.runs.filter(({ state }) => state === "claimed").length : null,
    unknownRuns: execution.status === "fulfilled" ? execution.value.state.runs.filter(({ state }) => state === "unknown").length : null,
    pending: verified?.operations.length ?? null,
    proactive: verified?.active.filter(({ state }) => state === "ready").length ?? null,
  };
}
export function createManager(options: Options = {}) {
  makePrivate(serviceDir);
  const secret = token(true);
  const lock = new DatabaseSync(join(directory, "instance.sqlite"));
  try { lock.exec("BEGIN EXCLUSIVE"); } catch { lock.close(); throw Error("此数据目录已有服务管理器。"); }
  const prior = readLocal<StateFile>(stateFile, {});
  const children = new Map<Component, ChildProcess>();
  const desired = new Set<Component>();
  const timers = new Map<Component, ReturnType<typeof setTimeout>>();
  const used = new Map<string, number>();
  let serial = Promise.resolve();
  let closing = false;
  const started = Date.now();
  const instance = randomUUID();
  const serialized = <T>(execute: () => Promise<T>) => {
    const request = serial.then(execute);
    serial = request.then(() => {}, () => {});
    return request;
  };
  function mark(name: Component, status: string, failed = false) {
    const now = Date.now();
    const previous = prior[name];
    const exits = (previous?.exits ?? []).filter((at) => now - at < windowMs);
    if (failed) exits.push(now);
    const child = children.get(name);
    prior[name] = { ...previous, status, exits: exits.slice(-MAX_FAILURES), since: now,
      ...(child && { instance, pid: child.pid, root }) };
    writeLocal(stateFile, prior);
    log("manager", failed ? "WARN" : "INFO", name + " " + status);
  }
  async function down(name: Component) {
    desired.delete(name);
    clearTimeout(timers.get(name));
    const child = children.get(name);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    mark(name, "stopping");
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { child.off("exit", finish); reject(Error(pub[name] + " 尚未退出。")); }, 8000);
      const finish = () => { clearTimeout(timeout); resolve(); };
      child.once("exit", finish);
      child.kill("SIGTERM");
    });
  }
  function failed(name: Component) {
    const config = settings();
    mark(name, "exited", true);
    // A failed Hub can have an orphaned Agent. Leave restart to the original recovered state and the user.
    if (name === "hub" || name === "worker" || !config.recover) return;
    const attempts = prior[name]!.exits.length;
    if (attempts >= MAX_FAILURES) { mark(name, "circuit-open"); return; }
    const timer = setTimeout(() => {
      void serialized(async () => {
        if (desired.has(name) && settings().recover) await up(name, false);
      }).catch(() => {});
    }, Math.min(60000, 2000 * 2 ** (attempts - 1)));
    timers.set(name, timer);
  }
  async function up(name: Component, manual: boolean) {
    if (closing || children.has(name)) return;
    const previous = prior[name];
    if (!manual && previous?.status === "circuit-open" && Date.now() - previous.since < cooldownMs) return;
    const available = await probe(name);
    if (available === "other") {
      mark(name, "port-conflict");
      throw Error(pub[name] + " 端口被占用或身份无法核对。");
    }
    if (available === "ready") { mark(name, "external"); return; }
    if (available === "disabled") {
      if (manual) throw Error("本机 Worker 由 Hub 进程承载，或尚未登记。");
      return;
    }
    if (previous?.instance && previous.instance !== instance && previous.pid &&
        !["stopped", "exited", "circuit-open"].includes(previous.status)) {
      try {
        process.kill(previous.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw Error(pub[name] + " 原进程身份待人工核对。");
        if (name === "hub" || name === "worker") await verifyNoLocalAgent();
        previous.pid = undefined;
      }
      if (previous.pid) throw Error(pub[name] + " 原进程仍可能存活，请用原启动方式处理。");
    }
    if (name === "worker") {
      const snapshot = await hubState();
      const agents = new Set(snapshot.state.agents.filter(({ worker }) => worker === snapshot.hub.localWorker).map(({ id }) => id));
      if (snapshot.state.runs.some(({ agent, state }) => agents.has(agent) && active.includes(state))) {
        throw Error("原 Worker 存在执行中或待核对任务，请先核对。");
      }
    }
    if (name === "hub") {
      const hub = await loadHub();
      if (!hub.localService || process.env.AUTOLOOP_HUB_URL?.trim()) throw Error("配置指向外部 Hub，请从原位置启动。");
      // Refuse to start an explicitly non-loopback listener with the bundled launcher.
      const configuration = readLocal<{ hub?: { listen?: string } }>(join(home, "config.json"));
      if (!/^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(configuration.hub?.listen ?? "")) throw Error("本机 Hub 必须使用回环地址。");
    }
    if (name === "console" && !existsSync(join(root, "dist", "index.html"))) throw Error("请先构建 Console。");
    if (manual) clearTimeout(timers.get(name));
    desired.add(name);
    const upgrade = readLocal<{ token?: string }>(upgradeFile, {});
    const env: NodeJS.ProcessEnv = serviceEnvironment();
    if (name === "hub" && upgrade.token) env.AGENT_AUTOLOOP_EXPECT_MAINTENANCE = upgrade.token;
    const child = spawn(process.execPath, scripts[name].map((part, i) => i === 0 ? join(root, part) : part), {
      cwd: root, env, stdio: process.platform === "win32" ? "ignore" : ["ignore","pipe","pipe"],
      detached: process.platform === "win32", windowsHide: true,
    });
    children.set(name, child);
    let lastNotice = 0;
    for (const [source, severity] of [[child.stdout,"INFO"],[child.stderr,"WARN"]] as const) source?.on("data", (chunk: Buffer) => {
      // Child output can contain project content or secrets. Record only which stream produced output.
      if (Date.now() - lastNotice < 2000) return;
      lastNotice = Date.now();
      const tagged = name === "hub" && /\[worker\]/.test(chunk.toString("utf8").slice(0, 8192)) ? "worker" : name;
      log(tagged, severity, "进程产生运行消息");
    });
    const exited = () => {
      if (children.get(name) !== child) return;
      children.delete(name);
      if (desired.has(name) && !closing) failed(name);
      else mark(name, "stopped");
    };
    child.once("exit", exited);
    child.once("error", exited);
    mark(name, "starting");
    for (let n = 0; n < 40 && children.get(name) === child; n++) {
      if (await probe(name) === "ready") { mark(name, "ready"); return; }
      await delay(250);
    }
    if (children.get(name) === child) await down(name);
    throw Error(pub[name] + " 未能完成健康检查。");
  }
  async function status() {
    // Share reads only within this response. Control and upgrade checks always probe afresh.
    const readings = { hub: hubState(), watchdog: watchdogState() };
    const componentsStatus = components.map(async (name) => {
      const health = await probe(name, readings);
      return { name, health, ownership: children.has(name) ? "managed" : health === "ready" ? "external" : "none",
        previousInstance: !children.has(name) && health === "ready" && !!prior[name]?.instance,
        pid: children.get(name)?.pid ?? null, recovery: prior[name] ?? null };
    });
    const [observed, hub, monitored, work] = await Promise.all([
      Promise.all(componentsStatus), readings.hub.catch(() => null),
      supervisionHealth(readings.watchdog).catch(() => ({})), pendingState(readings.hub),
    ]);
    const upgrade = readLocal<{ phase?: string }>(upgradeFile, {});
    return { version: version(), milestone: "1.0.0-rc2", maintenance: hub?.state.maintenance ?? "unknown",
      upgrade: upgrade.phase ?? null, lastBackup: readLocal<{ at?: string }>(join(directory, "last-backup.json"), {}).at ?? null,
      work, monitored, platform: process.platform, root, started, components: observed,
      settings: settings(), autoStart: options.autostart === true, expectedHub: bundledHubCommit,
      hub: hub && { commit: hub.commit, sequence: hub.state.seq, workers: [...new Set(hub.state.agents.filter(({ online }) => online).map(({ worker }) => worker))].length } };
  }
  async function start(name?: Component, resume = false, manual = true) {
    const errors: string[] = [];
    const tryUp = async (target: Component) => { try { await up(target, manual); } catch (error) { errors.push((error as Error).message); } };
    if (!name || name === "hub") await tryUp("hub");
    if (name === "worker") await tryUp("worker");
    if (!name && await probe("worker") === "down") await tryUp("worker");
    if (name === "console" || !name && await probe("hub") === "ready") await tryUp("console");
    if (name === "watchdog" || !name && settings().watchdog) await tryUp("watchdog");
    if (errors.length) throw Error(errors.join(" "));
    if (resume && !existsSync(upgradeFile) && children.has("hub") && (!name || name === "hub")) {
      const gate = await maintenance();
      if (gate.phase === "frozen" && gate.token) {
        const state = await hubState();
        if (!state.state.hubIdentity || state.commit !== bundledHubCommit) throw Error("Hub 身份尚未验证，维护门禁保持关闭。");
        await maintenance("normal", gate.token);
      }
    }
  }
  async function stop(name?: Component, force = false) {
    const impact = await pendingState();
    const stopsExecution = (["hub", "worker"] as const).some(target => (!name || target === name) && children.has(target));
    if (stopsExecution && !force) {
      const gate = await maintenance("draining");
      await verifyNoLocalAgent();
      await maintenance("frozen", gate.token!);
    }
    log("manager", "INFO", "已确认停止范围 " + (name ?? "全部") + " " + JSON.stringify(impact));
    for (const target of [...components].reverse()) if (!name || name === target) {
      await down(target);
    }
    return impact;
  }
  const server = createServer(async (request, response) => {
    try {
      if (request.socket.remoteAddress !== "127.0.0.1" || request.headers.host !== "127.0.0.1:" + ports.manager ||
          request.headers.origin || request.headers["sec-fetch-site"]) return watchdogReply(response, 403, {});
      const at = String(request.headers["x-autoloop-at"] ?? "");
      const nonce = String(request.headers["x-autoloop-nonce"] ?? "");
      const signature = String(request.headers["x-autoloop-signature"] ?? "");
      const now = Date.now();
      for (const [key, until] of used) if (until < now) used.delete(key);
      if (!/^\d{13}$/.test(at) || Math.abs(now - Number(at)) > 15000 || !/^[a-f0-9]{32}$/.test(nonce) || used.has(nonce) || used.size > 1024) {
        return watchdogReply(response, 403, {});
      }
      const body = request.method === "POST" ? await watchdogBody(request) : undefined;
      if (!sameSignature(signature, mac(secret, request.method ?? "", request.url ?? "", at, nonce, JSON.stringify(body ?? null)))) {
        return watchdogReply(response, 403, {});
      }
      used.set(nonce, now + 15000);
      if (request.method === "GET" && request.url === "/status") return watchdogReply(response, 200, await status());
      if (request.method === "GET" && request.url === "/impact") return watchdogReply(response, 200, {
        ...await pendingState(), stopping: [...children.keys()].map((component) => pub[component]),
      });
      if (request.method !== "POST" || request.url !== "/command" || !body) return watchdogReply(response, 404, {});
      const target = body.component;
      if (target !== undefined && !components.some((component) => component === target)) throw Error("组件名称无效。");
      const name = target as Component | undefined;
      const result = await serialized(async () => {
        if (body.action === "start") await start(name, body.resume !== false);
        else if (body.action === "drain") {
          const gate = await maintenance("draining");
          await verifyNoLocalAgent();
          await maintenance("frozen", gate.token!);
        }
        else if (body.action === "resume") {
          if (existsSync(upgradeFile)) throw Error("升级尚待核对，请保持维护模式。");
          if (!children.has("hub")) throw Error("请由 Hub 所有者恢复运行。");
          const gate = await maintenance();
          if (gate.token) await maintenance("normal", gate.token);
        }
        else if (body.action === "stop") await stop(name, body.force === true);
        else if (body.action === "restart" && name) { await stop(name, body.force === true); await start(name, true); }
        else if (body.action === "shutdown") { await stop(undefined, body.force === true); closing = true; }
        else if (body.action === "settings" && typeof body.recover === "boolean" && typeof body.watchdog === "boolean") {
          writeLocal(join(directory,"settings.json"), { recover: body.recover, watchdog: body.watchdog });
        } else throw Error("服务操作无效。");
        return { ok: true };
      });
      watchdogReply(response, 200, result);
      if (closing) { server.close(); server.closeAllConnections(); }
    } catch (error) {
      watchdogReply(response, 409, { error: (error as Error).message.slice(0, 512) });
    }
  });
  server.once("close", () => lock.close());
  server.requestTimeout = 6000;
  return { server, async initialize() { if (options.autostart) await serialized(() => start(undefined, false, false)).catch(() => {}); },
    async shutdown() {
      await serialized(async () => {
        if (closing) return;
        try { await stop(); }
        catch {
          log("manager", "WARN", "保留正在执行或待核对的 Hub / Worker");
          return;
        }
        closing = true;
        server.close();
        server.closeAllConnections();
      });
    } };
}
