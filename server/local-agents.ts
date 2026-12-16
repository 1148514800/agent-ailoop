import { execFile } from "node:child_process";
import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Rules } from "../agent-autoloop/kernel/rules.ts";
import { LOCAL_AGENT_KINDS } from "../shared/router.ts";
import type { AgentScan, AntigravityCatalog, LocalAgentKind } from "../shared/router.ts";
import { AGY_FLAGS, agyEnv, agyLocations, fixedEffort, parseEfforts, parseModels, validateModel } from "../agent-autoloop/plugins/antigravity/catalog.ts";
import { RouterError } from "./router.ts";

const run = promisify(execFile);
const kinds = LOCAL_AGENT_KINDS;
const names = { codex: "Codex", dsh: "DeepSeek Harness", claude: "Claude Code", antigravity: "Google Antigravity" };
const agyLogin = "Antigravity 尚未登录。请在终端运行 agy 完成登录和工作区授权。";

async function agyCall(program: string, args: string[], signal: AbortSignal) {
  const [command, argv] = (await import("../agent-autoloop/host/command.ts")).commandLine([program, ...args]);
  const { stdout, stderr } = await run(command, argv, { cwd: homedir(), signal, timeout: args.includes("models") || args.includes("--print=/effort") ? 20_000 : 5_000,
    maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, ...agyEnv(process.env, true) } });
  return argv.includes("--help") ? stdout + "\n" + stderr : stdout;
}

export async function antigravityCatalog(program: string | undefined, signal: AbortSignal): Promise<AntigravityCatalog> {
  const cli = program ?? await executable("antigravity");
  if (!cli) return { models: [], issue: "未找到 agy。" };
  try {
    const models = parseModels(await agyCall(cli, ["models"], signal));
    return models.length ? { models } : { models, issue: "agy 未返回可识别的模型。可继承 CLI 默认模型。" };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    const auth = /sign[ -]?in|log[ -]?in|unauthenticated|not authenticated/i.test((failure.stdout ?? "") + (failure.stderr ?? ""));
    return { models: [], issue: auth ? agyLogin : "暂时无法读取 agy 模型。请检查登录状态或稍后重试。" };
  }
}

export async function validateAntigravityPlan(program: string | undefined, model: string, effort: string, signal: AbortSignal) {
  if (!model && !effort) return;
  const cli = program ?? await executable("antigravity");
  if (!cli) throw new RouterError(409, "未找到 agy。");
  const catalog = model ? await antigravityCatalog(cli, signal) : { models: [] };
  if (catalog.issue) throw new RouterError(409, catalog.issue);
  const available = effort && !fixedEffort(model) ? parseEfforts(await agyCall(cli, [
    ...(model ? ["--model", model] : []), "--print=/effort", "--output-format", "json",
  ], signal).catch(() => "")) : [];
  try { validateModel(catalog.models, model, effort, available); }
  catch (error) { throw new RouterError(400, (error as Error).message); }
}

async function executable(kind: LocalAgentKind) {
  const bin = kind === "antigravity" ? "agy" : kind;
  const dirs = (process.env.PATH ?? "").split(delimiter).map((path) => path.replace(/^"(.*)"$/, "$1")).filter(isAbsolute);
  dirs.push(join(homedir(), ".local/bin"), dirname(process.execPath));
  const windows = process.platform === "win32";
  if (windows && process.env.APPDATA && isAbsolute(process.env.APPDATA)) dirs.push(join(process.env.APPDATA, "npm"));
  if (!windows) dirs.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin");
  let discovered: string | undefined;
  try { discovered = (await import("../agent-autoloop/worker/agents.ts")).findProgram(bin); } catch {}
  const bundled = kind === "antigravity" ? agyLocations() : process.platform !== "darwin" ? [] : kind === "dsh"
    ? ["/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"]
    : kind === "codex" ? (await import("../agent-autoloop/plugins/codex/agent.ts")).IN_THE_APP
      : (await import("../agent-autoloop/plugins/claude/agent.ts")).inTheApp();
  const extensions = windows ? [".exe", ".cmd", ".ps1"] : [""];
  const paths = [...dirs.flatMap((dir) => extensions.map((ext) => join(dir, bin + ext))), ...bundled];
  if (discovered && isAbsolute(discovered)) paths.unshift(discovered);
  for (const file of new Set(paths)) {
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
      return file;
    } catch {}
  }
  return null;
}

async function inspect(kind: LocalAgentKind, signal: AbortSignal, includeModels = true): Promise<Omit<AgentScan["agents"][number], "registered" | "executionVerified">> {
  const program = await executable(kind);
  if (!program) return { kind, name: names[kind], program, version: null, adapter: false, capabilities: [], reason: "未找到 CLI。请安装后重新扫描。" };
  const call = async (args: string[]) => {
    if (kind === "antigravity") return agyCall(program, args, signal);
    const [command, argv] = (await import("../agent-autoloop/host/command.ts")).commandLine([program, ...args]);
    const { stdout } = await run(command, argv, { cwd: homedir(), signal, timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true });
    return stdout;
  };
  const version = (await call(["--version"]).catch(() => "")).match(/\b\d+\.\d+\.\d+(?:[-.][\w.-]+)?\b/)?.[0] ?? null;
  const help = await call(kind === "dsh" ? ["headless", "--help"] : kind === "codex" ? ["exec", "--help"] : ["--help"]).catch(() => "");
  const expected = kind === "antigravity" ? AGY_FLAGS : kind === "dsh" ? ["--json", "--approval-policy", "--permission-mode", "--session-id"]
    : kind === "codex" ? ["--json", "--model", "--sandbox"] : ["--print", "--output-format", "--permission-mode", "--model"];
  const capabilities = expected.filter((flag) => help.includes(flag));
  const adapter = !!version && capabilities.length === expected.length && (kind !== "antigravity" || help.includes("stream-json"));
  const reason = !version ? "CLI 无法启动或未返回版本。请检查安装及脚本执行权限。"
    : adapter ? null : "CLI 缺少适配器所需选项。请检查版本及帮助输出。";
  const catalog = includeModels && kind === "antigravity" && adapter ? await antigravityCatalog(program, signal) : undefined;
  return { kind, name: names[kind], program, version, adapter, capabilities, reason,
    ...(catalog && { catalog, authentication: catalog.issue === agyLogin ? "required" as const : "unverified" as const }) };
}

export async function scanAgents(rules: Rules, workerName: string | undefined, signal: AbortSignal, verified: ReadonlySet<string>) {
  const scans = await Promise.all(kinds.map((kind) => inspect(kind, signal)));
  const agents = await Promise.all(scans.map(async (scan) => {
    const matches: string[] = [];
    const resolved = scan.program && await realpath(scan.program).catch(() => null);
    for (const [id, agent] of Object.entries(rules.agents)) {
      if (agent.use !== scan.kind || agent.worker !== workerName || agent.command) continue;
      if (!agent.program || agent.program === scan.program ||
          (resolved && isAbsolute(agent.program) && await realpath(agent.program).catch(() => null) === resolved)) {
        matches.push(id);
      }
    }
    return { ...scan, registered: matches, executionVerified: matches.some(id => verified.has(id)) };
  }));
  return { workers: workerName ? [workerName] : [], agents };
}

const nameKey = (value: string) => value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

export function agentNameTaken(rules: Rules, name: string, exceptId?: string) {
  const key = nameKey(name);
  return Object.entries(rules.agents).some(([id, agent]) => id !== exceptId && nameKey(agent.name) === key);
}

export function editableAgent(rules: Rules, id: string, worker?: string) {
  const a = Object.hasOwn(rules.agents, id) && rules.agents[id];
  return a && worker && a.worker === worker && !a.command && kinds.some(kind => kind === a.use) ? a : undefined;
}

export async function discoverDefaults(rules: Rules, worker: string, signal: AbortSignal) {
  const missing = kinds.filter(kind => !Object.values(rules.agents).some(a => a.worker === worker && a.use === kind));
  return Promise.all(missing.map(kind => inspect(kind, signal, false)));
}

export function newAgentId(rules: Rules, kind: LocalAgentKind) {
  const prefix = kind + "-local";
  let id = prefix;
  for (let suffix = 2; Object.hasOwn(rules.agents, id); suffix++) id = prefix + "-" + suffix;
  return id;
}

export async function localAgent(
  body: Record<string, unknown>, rules: Rules, workerName: string | undefined, signal: AbortSignal, secrets: string[], editId?: string,
) {
  const { kind, name, worker, access } = body;
  const adapter = kinds.find((item) => item === kind);
  if (Object.keys(body).length !== 4 || !adapter || typeof name !== "string" || !name.trim() ||
      name.length > 80 || /[\x00-\x1f\x7f]/.test(name) || !name.isWellFormed() ||
      !workerName || worker !== workerName || (access !== "read" && access !== "edit" && access !== "full") ||
      secrets.some((secret) => name.includes(secret))) throw new RouterError(400, "请选择本机 Worker、受支持的适配器，并填写有效的名称和权限。");
  if (adapter === "antigravity" && access !== "full") {
    throw new RouterError(409, "Antigravity 当前不支持受限权限。请选择完全访问并确认其权限范围。");
  }
  if (editId !== undefined) {
    const current = editableAgent(rules, editId, workerName);
    if (!current || current.use !== adapter) throw new RouterError(409, "助手身份已变化，请刷新列表。");
    if (current.name !== name.trim() && agentNameTaken(rules, name, editId)) throw new RouterError(409, "已添加同名助手，请换一个名称。");
    return { agentId: editId, agent: { ...current, name: name.trim(), access } };
  }
  if (agentNameTaken(rules, name)) throw new RouterError(409, "已添加同名助手。请直接编辑已有助手，或为其他配置使用不同的名称。");
  const scan = await inspect(adapter, signal);
  if (!scan.program || !scan.adapter) throw new RouterError(409, "本机 CLI 尚未通过对应适配器检查。");
  const agentId = newAgentId(rules, adapter);
  return { agentId, agent: { name: name.trim(), use: adapter, program: scan.program, worker: workerName, access } };
}
