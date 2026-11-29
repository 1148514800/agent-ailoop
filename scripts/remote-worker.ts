import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { idPattern } from "../server/remote-config.ts";

const home = resolve(process.env.AUTOLOOP_REMOTE_WORKER_HOME ?? join(homedir(), ".agent-autoloop-remote"));
const localHome = join(homedir(), ".agent-autoloop");
if (home === homedir() || home === localHome || home.startsWith(localHome + "/")) throw new Error("远程 Worker 须使用独立目录");
mkdirSync(home, { recursive: true, mode: 0o700 });
if (realpathSync(home) !== home || (statSync(home).mode & 0o077)) throw new Error("Worker 目录须独立、无符号链接且权限为 0700");
process.env.AGENT_AUTOLOOP_HOME = home;
const { CONFIG_FILE, readConfig, writeConfig } = await import("../agent-autoloop/host/config.ts");
const [action, endpoint, device] = process.argv.slice(2);
const stopFile = join(home, "STOP");
const pidFile = join(home, "worker.pid");

function checkedEndpoint(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
    throw new Error("Worker 地址须是 HTTPS 或测试用的本地回环隧道");
  }
  return url.origin;
}

function running() {
  if (!existsSync(pidFile)) return false;
  const pid = Number(readFileSync(pidFile, "utf8"));
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error("Worker PID 文件无效");
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

switch (action) {
  case "join": {
    const url = checkedEndpoint(endpoint);
    if (!idPattern.test(device ?? "") || existsSync(CONFIG_FILE)) throw new Error("需要有效的设备 ID 和空的 Worker 配置目录");
    const key = readFileSync(0, "utf8").trim();
    if (!/^[!-~]{24,256}$/.test(key)) throw new Error("Worker 密钥无效");
    const fd = openSync(CONFIG_FILE, "wx", 0o600);
    closeSync(fd);
    try { writeConfig({ url, worker: { name: device, key, capacity: 1 } }); }
    catch (error) { unlinkSync(CONFIG_FILE); throw error; }
    console.log(`已登记 ${device}，请填好 allowlist.json 再启动。`);
    break;
  }
  case "stop":
    writeFileSync(stopFile, "", { mode: 0o600 });
    console.log("已禁止领取新任务。运行中的任务将在 Worker 检查到停止请求后终止，完成状态见网页。");
    break;
  case "resume":
    if (existsSync(stopFile)) unlinkSync(stopFile);
    console.log("已恢复接单许可。");
    break;
  case "status":
    console.log(JSON.stringify({ configured: existsSync(CONFIG_FILE), running: running(), paused: existsSync(stopFile) }));
    break;
  case "run": {
    const config = readConfig();
    const worker = config.worker;
    if (!worker || !idPattern.test(worker.name) || !/^[!-~]{24,256}$/.test(worker.key) || config.hub || config.owner ||
        config.source || Object.keys(config.channels ?? {}).length) throw new Error("Worker 配置只能包含独立 Worker 凭据");
    chmodSync(CONFIG_FILE, 0o600);
    const [{ createWorker }, { hubClient }, { remoteWorkerPolicy }] = await Promise.all([
      import("../agent-autoloop/worker/worker.ts"), import("../agent-autoloop/protocol/client.ts"), import("./remote-worker-policy.ts"),
    ]);
    const executionPolicy = remoteWorkerPolicy(home, worker.name);
    const client = hubClient(checkedEndpoint(config.url), worker.key);
    const hub = { ...client, result: (run: number, token: string, body: unknown) => client.result(run, token,
      JSON.parse(JSON.stringify(body, (_key, value) => typeof value === "string" ? value.replaceAll(worker.key, "[已隐藏]") : value))) };
    if (existsSync(pidFile) && !running()) unlinkSync(pidFile);
    writeFileSync(pidFile, String(process.pid), { flag: "wx", mode: 0o600 });
    const stop = new AbortController();
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
    try {
      await createWorker({ hub, name: worker.name, wait: 2, capacity: 1, executionPolicy, log: console.log }).run(stop.signal);
    } finally { unlinkSync(pidFile); }
    break;
  }
  default:
    throw new Error("用法：remote-worker.ts join <URL> <设备 ID>（密钥从 stdin 读入） | run | status | stop | resume");
}
