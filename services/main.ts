import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createManager, hubState, pendingState } from "./manager.ts";
import { address, components, directory, home, ports, readLocal, root, settings, version } from "./config.ts";
import { managerRequest } from "./client.ts";
import { bundledHubCommit } from "../scripts/hub-version.ts";
import { autoStart, autoStartInstalled } from "./autostart.ts";
import { createBackup, restoreBackup } from "./backup.ts";
import { createRouterSettings } from "../server/router-settings.ts";
import { loadRules } from "../server/router-rule-config.ts";
import { scanAgents } from "../server/local-agents.ts";

const output = (data: unknown) => console.log(JSON.stringify(data, null, 2));
const passphrase = () => process.env.AUTOLOOP_BACKUP_PASSPHRASE;
const signed = (body: object) => managerRequest("/command", body);
const daemonStatus = () => managerRequest<{ root: string; components: { name: string; ownership: string; health: string }[] }>("/status");
async function runManager(checkout = root) {
  const existing = await daemonStatus().catch(() => null);
  if (existing) return;
  const child = spawn(process.execPath, [join(checkout, "services", "main.ts"), "run"], {
    cwd: checkout, env: { ...process.env, AGENT_AUTOLOOP_HOME: home }, detached: true, windowsHide: true, stdio: "ignore",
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
  return { version: version(), milestone: "1.0.0-rc", platform: process.platform, node: process.version,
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
  const before = await hubState();
  const impact = await managerRequest<{ running: number | null; unknownRuns: number | null; pending: number | null; proactive: number | null }>("/impact");
  output(impact);
  if ([impact.running, impact.unknownRuns, impact.pending, impact.proactive].some((value) => value !== 0)) {
    throw Error("请先核对运行中任务及待处理操作。");
  }
  if (!passphrase()) throw Error("升级需要设置本机完整备份口令。");
  const oldEnv = await readFile(join(root, ".env.local")).catch(() => null);
  if (oldEnv) {
    const targetEnv = await readFile(join(target, ".env.local")).catch(() => null);
    if (targetEnv && !targetEnv.equals(oldEnv)) throw Error("目标工作树的本机模型配置与当前配置不同。");
    if (!targetEnv) await writeFile(join(target, ".env.local"), oldEnv, { flag: "wx", mode: 0o600 });
  }
  await signed({ action: "shutdown" });
  for (let i = 0; i < 20 && await daemonStatus().catch(() => null); i++) await delay(200);
  let phase = "创建加密备份";
  try {
    await createBackup(home, backupPath, passphrase(), root);
    phase = "启动目标服务管理器";
    await runManager(target);
    const manager = await daemonStatus();
    if (manager.root !== target) throw Error("目标版本实例未启动。");
    phase = "启动并核对目标组件健康";
    await signed({ action: "start" });
    const current = await daemonStatus();
    if (current.components.some(({ name, health }) => health !== "ready" && health !== "disabled" && (name !== "watchdog" || settings().watchdog))) {
      throw Error("部分组件未达到就绪状态。");
    }
    phase = "核对 Hub 身份与事实序列";
    const after = await hubState();
    if (after.hub.url !== before.hub.url || after.hub.owner !== before.hub.owner || after.state.seq < before.state.seq) {
      throw Error("升级后的 Hub 身份或事实序列不一致。");
    }
    output(current);
  } catch {
    const current = await daemonStatus().catch(() => null);
    try {
      if (current?.root === target) await signed({ action: "shutdown" });
      for (let i = 0; i < 20 && await daemonStatus().catch(() => null); i++) await delay(200);
      await runManager(root);
      if ((await daemonStatus()).root !== root) throw Error("旧服务管理器身份无法核对。");
      await signed({ action: "start" });
    } catch {
      throw Error(phase + "失败，旧程序恢复未完成。请按原数据目录核对服务状态及备份。");
    }
    throw Error(phase + "失败，已尝试用当前数据恢复旧软件。请查看服务状态及备份。");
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
  if (command === "backup" && args[0]) {
    const key = args.includes("--full-local") ? passphrase() : undefined;
    if (args.includes("--full-local") && !key) throw Error("请通过 AUTOLOOP_BACKUP_PASSPHRASE 提供本机口令。");
    output(await createBackup(home, args[0], key, root));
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
  throw Error("用法：service start|stop|status|restart|shutdown|doctor|logs|diagnostics|backup|restore|upgrade|autostart|configure");
}
main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
