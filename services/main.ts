import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createManager, hubState, pendingState, supervisionHealth } from "./manager.ts";
import { address, components, directory, home, ports, readLocal, root, serviceEnvironment, settings, version, writeLocal } from "./config.ts";
import { managerRequest } from "./client.ts";
import { bundledHubCommit } from "../scripts/hub-version.ts";
import { captureContinuity, maintenance, maintenanceProtocol, upgradeFile, verifyContinuity } from "./maintenance.ts";
import { autoStart, autoStartInstalled } from "./autostart.ts";
import { cleanBackupSnapshots, createBackup, restoreBackup } from "./backup.ts";
import { createRouterSettings } from "../server/router-settings.ts";
import { loadRules } from "../server/router-rule-config.ts";
import { scanAgents } from "../server/local-agents.ts";

const output = (data: unknown) => console.log(JSON.stringify(data, null, 2));
const backupPassphrase = process.env.AUTOLOOP_BACKUP_PASSPHRASE;
delete process.env.AUTOLOOP_BACKUP_PASSPHRASE;
const passphrase = () => backupPassphrase;
const signed = (body: object) => managerRequest("/command", body);
const daemonStatus = () => managerRequest<{ root: string; components: { name: string; ownership: string; health: string }[] }>("/status");
async function runManager(checkout = root) {
  const existing = await daemonStatus().catch(() => null);
  if (existing) return;
  const child = spawn(process.execPath, [join(checkout, "services", "main.ts"), "run"], {
    cwd: checkout, env: serviceEnvironment(), detached: true, windowsHide: true, stdio: "ignore",
  });
  const ended = new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.once("error", () => resolve()); });
  child.unref();
  const limit = Date.now() + 6000;
  while (child.exitCode === null && Date.now() < limit) {
    if (await daemonStatus().catch(() => null)) return;
    await Promise.race([ended, delay(200)]);
  }
  throw Error("服务管理器未能启动。请检查端口、数据目录和运行日志。");
}
async function confirmStop(flags: string[]) {
  const impact = await managerRequest("/impact");
  output(impact);
  if (flags.includes("--force") && !flags.includes("--confirm")) throw Error("强制停止可能中断结果回传，请使用 --force --confirm 明确确认。");
}
async function doctor() {
  const safe = async <T>(probe: () => Promise<T>) => probe().catch(() => null);
  const [manager, hub, router, agents, directoryInfo] = await Promise.all([
    safe(daemonStatus), safe(hubState), safe(() => createRouterSettings(root).config()), safe(async () => scanAgents(await loadRules(), undefined, AbortSignal.timeout(7000), new Set())), safe(() => stat(home)),
  ]);
  let schema: number | null = null;
  const dbFile = join(home, "router-memory", "router-memory.sqlite");
  if (existsSync(dbFile)) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try { schema = Number(db.prepare("PRAGMA user_version").get()?.user_version); } finally { db.close(); }
  }
  const health = await Promise.all(Object.entries(ports).map(async ([name, port]) => {
    try {
      const res = await fetch(address(port) + (name === "console" ? "/api/session" : "/status"), {
        method: "HEAD", signal: AbortSignal.timeout(1500), redirect: "error",
      });
      return { name, port, available: false, status: res.status };
    } catch (error) { return { name, port, available: (error as {cause?: {code?: string}}).cause?.code === "ECONNREFUSED" }; }
  }));
  return { version: version(), milestone: "1.0.0-rc2", platform: process.platform, node: process.version,
    built: existsSync(join(root,"dist","index.html")), dependencies: existsSync(join(root,"node_modules",".package-lock.json")),
    data: directoryInfo ? { directory: directoryInfo.isDirectory(), private: process.platform === "win32" ? null : !(directoryInfo.mode & 0o077) } : null,
    schema, compatible: schema === null || schema >= 7 && schema <= 9,
    router: router ? "配置可解析，连接需在网页主动验证" : "未配置或无效",
    agents: agents?.agents.map(({ kind, program, adapter, authentication }) => ({ kind, installed: !!program, adapter, authentication })) ?? [], manager, ports: health, autoStart: autoStartInstalled(),
    hub: hub && { commit: hub.commit, compatible: hub.commit === bundledHubCommit, sequence: hub.state.seq, workerRegistered: !!hub.hub.localWorker,
      workerOnline: hub.state.agents.some(({ worker, online }) => online && worker === hub.hub.localWorker) },
    work: await pendingState() };
}
async function logs(args: string[]) {
  const name = args.find((arg) => !arg.startsWith("--")) ?? "manager";
  if (![...components, "manager", "worker"].some((item) => item === name)) throw Error("日志组件无效。");
  const file = join(directory, "logs", name + ".log");
  const contents = await Promise.all([file + ".1", file].map((path) => readFile(path, "utf8").catch(() => "")));
  const after = args.find((item) => item.startsWith("--since="))?.slice(8);
  const level = args.find((item) => item.startsWith("--level="))?.slice(8);
  if (after && !Number.isFinite(Date.parse(after))) throw Error("请输入有效的 ISO 时间。");
  const lines = contents.join("").split("\n").filter((line) =>
    line && (!after || Date.parse(line.slice(0, 24)) >= Date.parse(after)) && (!level || line.split(" ")[1] === level));
  console.log(lines.slice(-100).join("\n"));
}
async function upgrade(checkout: string, backupPath: string) {
  const target = await realpath(checkout);
  const manifest = readLocal<{ engines?: { node?: string }; name: string }>(join(target, "package.json"));
  if (manifest.name !== "agent-autoloop-console" || !existsSync(join(target, "dist","index.html")) ||
      !existsSync(join(target,"node_modules",".package-lock.json"))) throw Error("目标必须是已安装依赖并构建的 Console 工作树。");
  const previous = await daemonStatus();
  if (previous.root !== root || autoStartInstalled()) throw Error("升级前请从当前管理器的工作树运行，并取消该工作树的登录自启动。");
  if (!previous.components.some(({ name, ownership }) => name === "hub" && ownership === "managed") ||
      previous.components.some(({ ownership }) => ownership === "external")) throw Error("升级要求服务归当前管理器独占。");
  if (!passphrase()) throw Error("升级需要设置本机完整备份口令。");
  const protocol = await readFile(join(target, "services", "maintenance.ts"), "utf8").catch(() => "");
  if (!protocol.includes("export const maintenanceProtocol = " + maintenanceProtocol + ";")) {
    throw Error("目标未声明兼容的维护协议。");
  }
  const oldEnv = await readFile(join(root, ".env.local")).catch(() => null);
  if (oldEnv) {
    const targetEnv = await readFile(join(target, ".env.local")).catch(() => null);
    if (targetEnv && !targetEnv.equals(oldEnv)) throw Error("目标工作树的本机模型配置与当前配置不同。");
    if (!targetEnv) await writeFile(join(target, ".env.local"), oldEnv, { flag: "wx", mode: 0o600 });
  }
  const record = { phase: "draining", from: version(), pid: process.pid, token: undefined as string | undefined,
    continuity: undefined as Awaited<ReturnType<typeof captureContinuity>> | undefined };
  await writeFile(upgradeFile, JSON.stringify(record), { mode: 0o600, flag: "wx" });
  try {
    await signed({ action: "drain" });
    const gate = await maintenance();
    if (!gate.token || gate.phase !== "frozen") throw Error("无法核对静止状态。");
    record.token = gate.token;
    const impact = await pendingState();
    if (impact.running !== 0 || impact.unknownRuns !== 0 || impact.pending !== 0 || impact.proactive !== 0) {
      throw Error("请先核对尚未完成或无法确认的操作。");
    }
    record.continuity = await captureContinuity(await hubState());
    record.phase = "upgrading";
    writeLocal(upgradeFile, record);
    await signed({ action: "shutdown" });
    for (let i = 0; i < 40 && await daemonStatus().catch(() => null); i++) await delay(200);
    if (await daemonStatus().catch(() => null)) throw Error("原服务管理器尚未退出。");
    const backup = await createBackup(home, backupPath, passphrase(), root);
    writeLocal(join(directory, "last-backup.json"), { at: backup.at });
    await runManager(target);
    if ((await daemonStatus()).root !== target) throw Error("目标版本实例未启动。");
    await signed({ action: "start", resume: false });
    record.phase = "verifying";
    writeLocal(upgradeFile, record);
    const current = await daemonStatus();
    if (current.components.some(({ name, health, ownership }) =>
      (name === "hub" || name === "console" || name === "watchdog" && settings().watchdog) &&
      (health !== "ready" || ownership !== "managed"))) {
      throw Error("目标组件未达到就绪状态。");
    }
    if (settings().watchdog) {
      let ready = false;
      for (let attempt = 0; attempt < 30 && !ready; attempt++) {
        const observed = await supervisionHealth().catch(() => ({} as Record<string, string>));
        ready = ["hub", "hub-stream", "console", "watchdog"].every((name) => observed[name] === "healthy");
        if (!ready) await delay(1000);
      }
      if (!ready) throw Error("监督尚未核对 Hub 事实和 Console 数据。");
    }
    await verifyContinuity(await hubState(), record.continuity);
    const live = await maintenance();
    if (live.phase !== "frozen" || live.token !== record.token) throw Error("维护操作身份已变化。");
    record.phase = "releasing";
    writeLocal(upgradeFile, record);
    await maintenance("normal", record.token);
    await rm(upgradeFile);
    output(await daemonStatus());
  } catch (error) {
    const failedPhase = record.phase;
    if (failedPhase === "releasing" && (await maintenance().catch(() => null))?.phase === "normal") {
      await rm(upgradeFile, { force: true });
      output(await daemonStatus());
      return;
    }
    record.phase = "needs_review";
    writeLocal(upgradeFile, record);
    if (record.continuity && record.token && !["draining", "releasing"].includes(failedPhase)) {
      try {
        const current = await daemonStatus().catch(() => null);
        if (current?.root === target) await signed({ action: "shutdown" });
        for (let i = 0; i < 40 && await daemonStatus().catch(() => null); i++) await delay(200);
        await runManager(root);
        if ((await daemonStatus()).root !== root) throw Error("旧服务管理器身份无法核对。");
        await signed({ action: "start", resume: false });
        await verifyContinuity(await hubState(), record.continuity);
      } catch { /* Both versions leave the execution gate closed for review. */ }
    }
    throw Error((failedPhase === "releasing" ? "升级的恢复回执待人工核对。" : "升级进入人工核对状态，执行门禁保留。") +
      (failedPhase === "draining" && error instanceof Error ? " " + error.message : ""));
  }
}

async function main() {
  const [command = "status", ...args] = process.argv.slice(2);
  if (command === "run") {
    const service = createManager({ autostart: args.includes("--login") });
    service.server.listen(ports.manager, "127.0.0.1");
    await once(service.server, "listening");
    for (const signal of ["SIGINT","SIGTERM"] as const) process.on(signal, () => { void service.shutdown(); });
    await service.initialize();
    return;
  }
  if (command === "start") {
    await runManager();
    output(await signed({ action: "start", component: args[0] }));
    return;
  }
  if (["stop","restart","shutdown"].includes(command)) {
    await confirmStop(args);
    output(await signed({ action: command, component: args.find((arg) => !arg.startsWith("--")), force: args.includes("--force") }));
    return;
  }
  if (command === "status") { output(await daemonStatus().catch(() => ({ manager: "offline", autoStart: autoStartInstalled(), ports }))); return; }
  if (command === "maintenance" && args[0] === "review-upgrade") {
    const saved = readLocal<{ phase: string; pid?: number; token?: string; continuity?: Awaited<ReturnType<typeof captureContinuity>> }>(upgradeFile);
    if (saved.phase !== "needs_review") {
      if (!saved.pid || !Number.isSafeInteger(saved.pid) || saved.pid <= 1) throw Error("无法核对升级进程。");
      let exited = false;
      try { process.kill(saved.pid, 0); }
      catch (error) { exited = (error as NodeJS.ErrnoException).code === "ESRCH"; }
      if (!exited) throw Error("升级进程仍可能运行，请先核对进程。");
    }
    const manager = await daemonStatus();
    if (manager.root !== root || !manager.components.some(item => item.name === "hub" && item.ownership === "managed")) {
      throw Error("请从当前纳管工作树核对 Hub。");
    }
    if (saved.continuity) {
      const live = await maintenance();
      if (live.phase !== "frozen" || live.token !== saved.token) throw Error("维护身份无法核对。");
      await verifyContinuity(await hubState(), saved.continuity);
    } else {
      await maintenance();
    }
    await rm(upgradeFile);
    output({ reviewed: true, maintenance: (await maintenance()).phase });
    return;
  }
  if (command === "maintenance" && ["drain", "resume"].includes(args[0])) {
    output(await signed({ action: args[0] }));
    return;
  }
  if (command === "logs") { await logs(args); return; }
  if (command === "doctor" || command === "diagnostics") {
    const data = await doctor();
    if (command === "diagnostics" && args[0]) {
      // Export only diagnostics collected above. Absolute local paths and process IDs stay on the host.
      const { manager, ...safe } = data;
      await writeFile(resolve(args[0]), JSON.stringify({ ...safe, manager: manager && { components: manager.components.map(({ name, health, ownership }) => ({ name, health, ownership })) } }, null, 2),
        { mode: 0o600, flag: "wx" });
    } else output(data);
    return;
  }
  if (command === "backup-cleanup") { output(await cleanBackupSnapshots()); return; }
  if (command === "backup" && args[0]) {
    const key = args.includes("--full-local") ? passphrase() : undefined;
    if (args.includes("--full-local") && !key) throw Error("请通过 AUTOLOOP_BACKUP_PASSPHRASE 提供本机口令。");
    const result = await createBackup(home, args[0], key, root);
    if (result.includesData) writeLocal(join(directory, "last-backup.json"), { at: result.at });
    output(result);
    return;
  }
  if (command === "restore" && args[0] && args[1] && passphrase()) {
    output(await restoreBackup(args[0], args[1], passphrase()!));
    return;
  }
  if (command === "upgrade" && args[0] && args[1]) { await upgrade(args[0], args[1]); return; }
  if (command === "autostart" && ["enable","disable"].includes(args[0])) {
    if (args[0] === "disable" && autoStartInstalled() && await daemonStatus().catch(() => null)) {
      await confirmStop([]);
      await signed({ action: "shutdown" });
    }
    autoStart(args[0] === "enable");
    return;
  }
  if (command === "configure" && args.length === 2 && ["watchdog","recover"].includes(args[0]) && ["on","off"].includes(args[1])) {
    await runManager();
    output(await signed({ action: "settings", ...settings(), [args[0]]: args[1] === "on" }));
    return;
  }
  throw Error("用法：service start|stop|status|restart|shutdown|maintenance|doctor|logs|diagnostics|backup|backup-cleanup|restore|upgrade|autostart|configure");
}
main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
