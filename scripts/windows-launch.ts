import { managerRequest } from "../services/client.ts";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { commandLine, findOnPath, POWERSHELL, psQuote } from "../agent-autoloop/host/command.ts";
import { CONFIG_FILE, parseListen, readConfig } from "../agent-autoloop/host/config.ts";
import { HOME } from "../agent-autoloop/host/home.ts";
import { agyLocations } from "../agent-autoloop/plugins/antigravity/catalog.ts";
import { findProgram } from "../agent-autoloop/worker/agents.ts";
import { consoleIdentity, consoleIdentityHeader } from "../server/console-identity.ts";
import { loadHub } from "../server/hub.ts";
import { consolePort, ownsHubListener, root, services, startService, stopService } from "./windows-managed.ts";
import type { Availability } from "./windows-managed.ts";

const exec = promisify(execFile);
const hubScript = join(root, "scripts", "hub.ts");
const agentNames = { codex: "Codex", dsh: "DeepSeek Harness", claude: "Claude Code", antigravity: "Google Antigravity" };
type Agent = keyof typeof agentNames;

async function probe(url: string, matches: (response: Response) => boolean | Promise<boolean>, options: RequestInit = {}): Promise<Availability> {
  try {
    const response = await fetch(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(2500) });
    return response.ok && await matches(response) ? "ready" : "other";
  } catch (error) {
    return (error as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED" ? "down" : "other";
  }
}

async function canBind(port: number, host = "127.0.0.1") {
  const server = createServer();
  return new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen({ host, port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

async function configureHub(webPort: number) {
  if (await stat(CONFIG_FILE).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  })) return;
  if (process.env.AUTOLOOP_HUB_URL?.trim()) throw new Error("尚无中台配置。请先取消 AUTOLOOP_HUB_URL，再运行首次初始化。");

  const discovered = (Object.keys(agentNames) as Agent[]).filter((name) => {
    try { commandLine([name === "antigravity" ? findProgram("agy", agyLocations) : findProgram(name)]); return true; }
    catch { return false; }
  });
  console.log("首次配置中台。已发现：" + (discovered.map((name) => agentNames[name]).join("、") || "无") + "。请先安装并完成 Agent 自己的登录。");
  console.log("1 Codex   2 DeepSeek Harness   3 Claude Code   4 其他命令   5 Google Antigravity   0 退出");
  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  input.on("SIGINT", () => input.close());
  const lines = input[Symbol.asyncIterator]();
  async function ask(question: string) {
    process.stdout.write(question);
    const line = await lines.next();
    if (line.done) throw new Error("首次配置已取消。");
    return line.value.trim();
  }
  let flags: string[];
  let port: number;
  try {
    for (;;) {
      const choice = await ask("请选择 Agent [回车使用首个检测到的 Agent]：");
      if (choice === "0") throw new Error("首次配置已取消。");
      if (choice === "4") {
        const command = await ask("请输入自定义命令（可使用 {prompt} 参数）：");
        if (command) { flags = ["--command", command]; break; }
      }
      const kind = ({ "1": "codex", "2": "dsh", "3": "claude", "5": "antigravity" } as Record<string, Agent>)[choice] ??
        (!choice ? discovered.find((item) => item !== "antigravity") : undefined);
      if (kind && discovered.includes(kind)) {
        if (kind === "antigravity" && await ask("agy 依照原生权限执行，可能访问工作区外。输入 FULL 确认完全访问：") !== "FULL") continue;
        flags = ["--agent", kind, ...(kind === "antigravity" ? ["--antigravity-full"] : [])];
        break;
      }
      console.log("未找到所选 Agent 或选项无效。请先安装 CLI，也可输入 4 指定命令。");
    }
    for (;;) {
      const value = await ask("中台端口 [3350]：") || "3350";
      port = Number(value);
      if (/^\d+$/.test(value) && port > 0 && port <= 65_535 && port !== webPort && await canBind(port)) break;
      console.log("端口不可用。请选择与控制台不同的空闲端口（1 到 65535）。");
    }
  } finally { input.close(); }

  const result = spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", hubScript, "init", "--no-service", "--port", String(port), ...flags,
  ], { cwd: root, stdio: "inherit", windowsHide: true, timeout: 45_000, env: { ...process.env, AGENT_AUTOLOOP_HOME: HOME } });
  if (result.status !== 0) throw new Error("中台初始化失败。请检查上面的提示后重试。");
}

async function npmCommand() {
  const npm = findOnPath("npm", [".exe", ".cmd"]);
  if (!npm) throw new Error("未找到 npm。请安装带 npm 的 Node.js 24 或更新版本，并重新打开启动器。");
  const [file, args] = commandLine([npm]);
  try {
    await exec(file, [...args, "--version"], { cwd: root, timeout: 15_000, windowsHide: true });
  } catch { throw new Error("npm 无法运行。请检查 Node.js 安装。"); }
  try {
    const { stdout } = await exec(file, [...args, "prefix", "-g"], { cwd: root, timeout: 15_000, windowsHide: true });
    const prefix = stdout.trim();
    if (/^(?:[a-z]:[\\/]|\\\\)[^\r\n;]+$/i.test(prefix)) process.env.npm_config_prefix ||= prefix;
  } catch { /* PATH and the standard npm prefix still work. */ }
  return (argv: string[], label: string) => {
    const result = spawnSync(file, [...args, ...argv], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 180_000 });
    if (result.status !== 0) {
      // Record diagnostics without copying arbitrary subprocess output (which can include registry credentials).
      const code = (result.error as NodeJS.ErrnoException | undefined)?.code ?? String(result.status ?? "unknown");
      const npmCode = (result.stderr ?? "").match(/npm (?:error|ERR!) code ([A-Z][A-Z0-9_]{1,40})\b/)?.[1];
      throw new Error(label + "失败（" + [code, npmCode].filter(Boolean).join(" / ") + "）。可在项目目录手动运行 npm " + argv.join(" ") + " 查看详情。");
    }
  };
}

async function buildConsole(npm: Awaited<ReturnType<typeof npmCommand>>) {
  const lock = await readFile(join(root, "package-lock.json"));
  const packageFile = await readFile(join(root, "package.json"));
  const digest = createHash("sha256").update(lock).update(packageFile).digest("hex");
  const installed = join(root, "node_modules", ".autoloop-windows-lock");
  const vite = join(root, "node_modules", "vite", "bin", "vite.js");
  const actualLock = join(root, "node_modules", ".package-lock.json");
  const installedDigest = await readFile(installed, "utf8").catch(() => "");
  if (installedDigest !== digest || !(await stat(vite).catch(() => null)) || !(await stat(actualLock).catch(() => null))) {
    console.log("正在安装控制台依赖…");
    npm(["ci", "--no-audit", "--no-fund"], "安装控制台依赖");
    await writeFile(installed, digest);
  }

  const fingerprint = createHash("sha256").update(digest);
  async function add(file: string) {
    fingerprint.update(JSON.stringify(relative(root, file))).update(await readFile(file)).update("\0");
  }
  for (const dir of ["src", "public", "shared"]) {
    const entries = await readdir(join(root, dir), { recursive: true, withFileTypes: true });
    for (const file of entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort()) await add(file);
  }
  for (const file of (await readdir(root)).filter((name) => /^(?:index\.html|tsconfig\.json|vite\.config\..+)$/.test(name)).sort()) {
    await add(join(root, file));
  }
  const build = fingerprint.digest("hex");
  const stamp = join(root, "dist", ".autoloop-windows-build");
  const index = join(root, "dist", "index.html");
  async function valid() {
    const html = await readFile(index, "utf8").catch(() => "");
    const assets = [...html.matchAll(/(?:src|href)="\/(assets\/[\w-]+\.(?:js|css))"/g)].map((match) => match[1]);
    return assets.some((file) => file.endsWith(".js")) &&
      (await Promise.all(assets.map((file) => stat(join(root, "dist", file)).catch(() => null)))).every((info) => info?.isFile() && info.size > 0);
  }
  if (await readFile(stamp, "utf8").catch(() => "") === build && await valid()) return;
  console.log("正在构建控制台…");
  npm(["run", "build"], "构建控制台");
  if (!await valid()) throw new Error("构建完成但网页文件不完整。请重新运行 npm run build。");
  await writeFile(stamp, build);
}

async function start(port: number) {
  const managed = await services(port, 3350);
  const log = (message: string) => writeFile(join(managed.logs, "launcher.log"), new Date().toISOString() + " " + message + "\n", { flag: "a" });
  const address = "http://127.0.0.1:" + port + "/";
  try {
    const webCheck = () => probe(address + "api/session",
      (res) => res.status === 204 && res.headers.get(consoleIdentityHeader) === consoleIdentity(root, HOME), { method: "HEAD" });
    const web = await webCheck();
    if (web === "other" || (web === "down" && !await canBind(port))) {
      throw new Error("控制台端口 " + port + " 被占用或属于其他配置。请用 AUTOLOOP_CONSOLE_PORT 选其他端口。");
    }
    const npm = await npmCommand();
    await configureHub(port);
    const hub = await loadHub().catch(() => { throw new Error("无法读取本机中台配置，请检查 config.json 与回环地址。"); });
    const hubCheck = async (): Promise<Availability> => {
      const health = await probe(hub.url + "/healthz", async (res) => {
        const body = await res.json();
        return body?.ok === true && typeof body.commit === "string";
      });
      if (health !== "ready") return health;
      if (!await ownsHubListener(hub.url).catch(() => false)) return "other";
      return probe(hub.url + "/v1/state", async (res) => {
        await res.body?.cancel();
        return res.headers.get("content-type")?.includes("application/json") === true;
      }, { headers: { authorization: "Bearer " + hub.owner } });
    };
    const availability = await hubCheck();
    const hubPort = Number(new URL(hub.url).port || (hub.url.startsWith("https:") ? 443 : 80));
    if (availability === "other") throw new Error("中台端口 " + hubPort + " 有其他服务，或无法确认中台进程与配置匹配。请核对配置和端口。");
    if (availability === "down") {
      const config = readConfig();
      if (!config.hub) throw new Error("此配置没有本机中台。请先启动配置指向的中台。");
      const { host, port: listen } = (() => {
        try { return parseListen(config.hub.listen); }
        catch { throw new Error("中台 hub.listen 格式有误，请检查 config.json。"); }
      })();
      const expected = "http://" + (host === "::1" ? "[::1]" : "127.0.0.1") + ":" + listen;
      if (!["127.0.0.1", "localhost", "::1"].includes(host) || new URL(expected).origin !== hub.url || listen === port) {
        throw new Error("双击启动要求中台使用独立的回环端口，且与控制台配置指向同一地址。请核对 hub.listen 和 url。");
      }
      if (!await canBind(listen, host)) throw new Error("中台端口 " + listen + " 不可用。请检查端口占用或更换端口。");
    }
    if (web === "down") await buildConsole(npm);
    if (availability === "down") {
      console.log("正在启动本机中台…");
      await startService({ ...managed.hub, port: hubPort }, hubCheck);
    } else console.log("复用已运行的中台。");
    if (web === "down") {
      console.log("正在启动 Web 控制台…");
      await startService(managed.web, webCheck);
    } else console.log("复用已运行的控制台。");
    console.log("控制台地址 " + address);
    if (process.env.AUTOLOOP_OPEN_BROWSER !== "0") {
      // A browser started through the shell can outlive the launcher and inherit its output handles.
      const opened = spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", "Start-Process " + psQuote(address)],
        { timeout: 10_000, stdio: "ignore", windowsHide: true });
      if (opened.status !== 0) console.log("无法打开默认浏览器。请在浏览器中打开上面的地址。");
    }
    console.log("服务已在后台运行，可以关闭此窗口。日志：" + managed.logs);
  } catch (error) {
    await log((error as Error).message).catch(() => {});
    throw error;
  }
}

async function stop(port: number) {
  const managed = await services(port, 3350);
  for (const service of [managed.web, managed.hub]) {
    if (await stopService(service)) console.log(service.label + "已关闭。");
    else console.log(service.label + "没有由此启动器管理的运行进程。");
  }
}

try {
  const action = process.argv[2];
  const port = consolePort();
  process.env.AGENT_AUTOLOOP_HOME = HOME;
  if (process.env.AGENT_AUTOLOOP_RULES) process.env.AGENT_AUTOLOOP_RULES = resolve(process.env.AGENT_AUTOLOOP_RULES);
  const managed = await managerRequest("/status").catch(() => null);
  if (managed && (action === "start" || action === "stop")) {
    if (action === "stop") console.log(await managerRequest("/impact"));
    await managerRequest("/command", { action });
    if (action === "start") await exec(POWERSHELL, ["-NoProfile", "-Command", "Start-Process " + psQuote("http://127.0.0.1:" + port + "/")]);
  } else if (action === "start") await start(port);
  else if (action === "stop") await stop(port);
  else throw new Error("运行启动控制台.bat或关闭控制台.bat。");
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
