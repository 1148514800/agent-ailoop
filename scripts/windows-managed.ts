import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { powershell } from "../agent-autoloop/host/command.ts";
import { privateDirectory } from "../agent-autoloop/host/files.ts";
import { HOME } from "../agent-autoloop/host/home.ts";
import { bundledHubCommit } from "./hub-version.ts";

export const root = resolve(import.meta.dirname, "..");
const preload = pathToFileURL(join(root, "scripts", "windows-service-child.ts")).href;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export type Availability = "ready" | "down" | "other";
type Role = "hub" | "console";
type Identity = { started: string; owner: string; command: string };
type Record = Identity & { pid: number; nonce: string; root: string; home: string; port: number; role: Role };
type Service = { label: string; role: Role; directory: string; record: string; port: number };

export function consolePort() {
  if (process.platform !== "win32") throw new Error("此启动器适用于 Windows。");
  const value = process.env.AUTOLOOP_CONSOLE_PORT ?? "4175";
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("AUTOLOOP_CONSOLE_PORT 必须在 1 到 65535 之间。");
  }
  return port;
}

async function checkDirectory(directory: string) {
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error("无法使用日志目录：" + directory);
}

export async function services(webPort: number, hubPort: number) {
  const local = process.env.LOCALAPPDATA;
  if (!local || !isAbsolute(local)) throw new Error("未找到 Windows 用户的本地数据目录 LOCALAPPDATA。");
  const base = join(local, "Agent Autoloop");
  const logs = join(base, "Logs");
  await checkDirectory(base);
  await checkDirectory(logs);
  privateDirectory(logs);
  const service = (role: Role, label: string, port: number): Service => {
    // Use the home for Hub ownership; its port can be changed after it has started.
    const scope = digest(JSON.stringify([root.toLowerCase(), HOME.toLowerCase(), role, role === "console" ? port : null])).slice(0, 24);
    const directory = join(logs, role + "-" + scope);
    return { label, role, directory, port, record: join(directory, "process.json") };
  };
  return { hub: service("hub", "中台", hubPort), web: service("console", "Web 控制台", webPort), logs };
}

const marker = (nonce: string) => "autoloop-" + nonce;
const validNonce = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

type ProcessInfo = Identity & { self: string };

function processInfo(pid: number): ProcessInfo | null {
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return null;
    throw error;
  }
  const data = powershell(`
    $p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'
    if ($p) {
      $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid
      [PSCustomObject]@{
        started = $p.CreationDate.ToUniversalTime().Ticks.ToString()
        owner = $owner.Sid
        self = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        command = $p.CommandLine
      } | ConvertTo-Json -Compress
    }
  `, 10_000);
  if (!data) return null;
  const value = JSON.parse(data);
  if (!value.command || !value.owner) throw new Error("无法确认后台进程的所有者或命令行。");
  return value;
}

function identity(pid: number, nonce: string): Identity | null {
  const info = processInfo(pid);
  if (!info || info.owner !== info.self || !info.command.includes(marker(nonce))) return null;
  return { started: info.started, owner: info.owner, command: digest(info.command) };
}

export async function ownsHubListener(url: string) {
  const pidText = (await readFile(join(HOME, "up.pid"), "utf8").catch(() => "")).trim();
  const pid = Number(pidText);
  if (!/^\d+$/.test(pidText) || !Number.isSafeInteger(pid) || pid < 2) return false;
  const origin = new URL(url);
  const port = origin.port || (origin.protocol === "https:" ? "443" : "80");
  const wildcard = origin.hostname === "[::1]" ? "[::]" : "0.0.0.0";
  const endpoints = new Set([origin.hostname + ":" + port, wildcard + ":" + port]);
  const netstat = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "netstat.exe");
  const { stdout } = await promisify(execFile)(netstat, ["-ano"], { timeout: 8000, windowsHide: true });
  const listening = stdout.split(/\r?\n/).some((line) => {
    const [protocol, local, remote, , owner] = line.trim().split(/\s+/);
    return protocol === "TCP" && endpoints.has(local) && (remote === "0.0.0.0:0" || remote === "[::]:0") && owner === pidText;
  });
  if (!listening) return false;
  const info = processInfo(pid);
  return !!info && info.owner === info.self && /(?:[\\/]agent-autoloop(?:\.ts)?|[\\/]scripts[\\/]hub\.ts)"?\s+up(?:\s|$)/i.test(info.command);
}

async function recordOf(service: Service): Promise<Record | null> {
  await checkDirectory(service.directory);
  const info = await lstat(service.record).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  try {
    const data = JSON.parse(info.isFile() && info.size <= 4096 ? await readFile(service.record, "utf8") : "");
    if (!Number.isSafeInteger(data.pid) || data.pid <= 1 || !validNonce(data.nonce) ||
        typeof data.root !== "string" || data.root.toLowerCase() !== root.toLowerCase() ||
        typeof data.home !== "string" || data.home.toLowerCase() !== HOME.toLowerCase() ||
        data.role !== service.role || !Number.isInteger(data.port) || data.port < 1 || data.port > 65_535 ||
        (service.role === "console" && data.port !== service.port) ||
        !/^\d{10,20}$/.test(data.started) || !/^S-1-[\d-]+$/.test(data.owner) || !/^[a-f0-9]{64}$/.test(data.command)) {
      throw new Error();
    }
    return data;
  } catch {
    throw new Error(service.label + "的进程记录损坏，无法安全确认归属。请在确认服务已经退出后检查：" + service.record);
  }
}

function matches(record: Record) {
  const current = identity(record.pid, record.nonce);
  return current?.started === record.started && current.owner === record.owner && current.command === record.command;
}

export async function startService(service: Service, check: () => Promise<Availability>) {
  const previous = await recordOf(service);
  if (previous) {
    if (matches(previous)) throw new Error(service.label + "的后台进程仍在运行，但健康检查未通过。请先用双击关闭脚本停止它。");
    await rm(service.record);
  }
  await mkdir(service.directory, { recursive: true });
  privateDirectory(service.directory);
  const nonce = randomUUID();
  const logfile = join(service.directory, nonce + ".log");
  const log = await open(logfile, "wx");
  let child;
  try {
    const args = service.role === "hub"
      ? [join(root, "agent-autoloop", "bin", "agent-autoloop.ts"), "up"]
      : [join(root, "server", "main.ts")];
    child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", preload + "#" + marker(nonce), ...args], {
      cwd: root, detached: true, windowsHide: true, stdio: ["ignore", log.fd, log.fd],
      env: {
        ...process.env, AGENT_AUTOLOOP_HOME: HOME, AGENT_AUTOLOOP_COMMIT: bundledHubCommit,
        AUTOLOOP_WINDOWS_CONTROL_DIR: service.directory,
      },
    });
  } finally { await log.close(); }
  child.on("error", () => {});
  child.unref();
  const pid = child.pid;
  const running = pid && identity(pid, nonce);
  if (!pid || !running) throw new Error(service.label + "后台进程未能启动。请检查日志：" + logfile);
  const record: Record = { ...running, pid, nonce, root, home: HOME, port: service.port, role: service.role };
  const pending = join(service.directory, nonce + ".json");
  await writeFile(pending, JSON.stringify(record), { flag: "wx" });
  await rename(pending, service.record);
  await writeFile(join(service.directory, nonce + ".start"), "", { flag: "wx" });
  const deadline = Date.now() + 22_000;
  do {
    if (child.exitCode !== null) break;
    if (await check() === "ready" && matches(record)) return;
    await sleep(250);
  } while (Date.now() < deadline);
  throw new Error(service.label + "没有通过健康检查。请检查端口和日志：" + logfile);
}

export async function stopService(service: Service) {
  const record = await recordOf(service);
  if (!record) return false;
  const stop = join(service.directory, record.nonce + ".stop");
  if (matches(record)) {
    await writeFile(stop, "");
    const deadline = Date.now() + 12_000;
    // No Windows process is signalled by PID. Only the matching child watches this stop file.
    do {
      await sleep(300);
      if (!matches(record)) {
        await rm(service.record);
        await rm(stop, { force: true });
        return true;
      }
    } while (Date.now() < deadline);
    throw new Error(service.label + "尚未退出。请查看日志，稍后重试；未强制结束任何进程。");
  }
  await rm(service.record);
  await rm(stop, { force: true });
  console.log(service.label + "的进程已退出或身份已变更，已清理旧记录。");
  return false;
}
