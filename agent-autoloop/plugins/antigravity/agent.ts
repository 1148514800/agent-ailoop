import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { realpathSync } from "node:fs";
import { commandLine } from "../../host/command.ts";
import { findProgram, type Adapter, type Reading, type Turn, type Usage } from "../../worker/agents.ts";
import {
  AGY_EFFORT,
  AGY_FLAGS,
  agyEnv,
  agyLocations,
  fixedEffort,
  modelSlug,
  parseEfforts,
  parseModels,
  validateModel,
} from "./catalog.ts";

const sessionPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const id = (value: unknown) => (typeof value === "string" && sessionPattern.test(value) ? value : undefined);
const numeric = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const blocked =
  /permission[ _-]denied|requires approval|requires confirmation|approval required|soft.denied|permission (?:request|review)|denied by|(?:tool|action).*(?:skipped|not allowed|denied)|not authorized to (?:run|execute)/i;
const accessMessage = "Antigravity 未验证只读或工作区限写。请使用明确授权的完全访问设置并保留 agy 原生权限。";

function diagnostic(value: string) {
  if (
    /sign[ -]?in|log[ -]?in|unauthenticated|not authenticated|authentication (?:failed|required)|missing credential|api key/i.test(
      value,
    )
  )
    return "Antigravity 尚未登录或授权。请在终端运行 agy。";
  if (/invalid model|unknown model|not recognized as a known model|no .*effort|invalid effort/i.test(value))
    return "Antigravity 模型或思考强度不可用。";
  if (
    /conversation.*(?:not found|does not exist|not available)|(?:failed|unable) to (?:load|resume).*conversation/i.test(
      value,
    )
  )
    return "Antigravity 原会话不可用，请人工核对。";
  if (/time[ -]?out|timed out|deadline exceeded/i.test(value)) return "Antigravity 请求超时，请核对原会话。";
  if (blocked.test(value)) return "Antigravity 工具操作被权限策略拒绝或跳过，请核对原会话。";
}

const exec = promisify(execFile);

function options(cwd?: string) {
  return {
    cwd,
    encoding: "utf8" as const,
    timeout: 5_000,
    maxBuffer: 512 * 1024,
    windowsHide: true,
    env: { ...process.env, ...agyEnv(process.env, true) },
  };
}

async function agyCall(program: string, argv: string[], cwd?: string) {
  const [file, args] = commandLine([program, ...argv]);
  const { stdout, stderr } = await exec(file, args, options(cwd));
  return argv.includes("--help") ? stdout + "\n" + stderr : stdout;
}

const supportsHeadless = (help: string) =>
  AGY_FLAGS.every((flag) => help.includes(flag)) && help.includes("stream-json");
const unsupported = "agy 缺少原生适配所需选项。";

function check(program?: string) {
  try {
    const [file, args] = commandLine([program ?? findProgram("agy", agyLocations), "--help"]);
    const help = spawnSync(file, args, { ...options(), stdio: ["ignore", "pipe", "pipe"] });
    if (help.status !== 0) return "找不到兼容的 agy。请安装 Antigravity CLI。";
    return supportsHeadless(help.stdout + "\n" + help.stderr) ? null : unsupported;
  } catch {
    return "找不到兼容的 agy。请安装 Antigravity CLI。";
  }
}

function command(turn: Turn) {
  if (turn.access !== "full") throw new Error(accessMessage);
  if (turn.tier || turn.providerRef || turn.command?.length) throw new Error("Antigravity 不支持传入其他助手的配置。");
  if (turn.resume && !id(turn.resume)) throw new Error("Antigravity 原会话 ID 无效。");
  if (
    (turn.model && !modelSlug.test(turn.model)) ||
    (turn.effort && (!AGY_EFFORT.includes(turn.effort) || fixedEffort(turn.model ?? "")))
  ) {
    throw new Error("Antigravity 模型或思考强度配置无效。");
  }
  const program = turn.program ?? findProgram("agy", agyLocations);
  return [
    program,
    "--sandbox",
    "--disable-slash-commands",
    "--output-format",
    "stream-json",
    ...(turn.model ? ["--model", turn.model] : []),
    ...(turn.effort ? ["--effort", turn.effort] : []),
    ...(turn.resume ? ["--conversation", turn.resume] : []),
    "--print=" + turn.prompt,
  ];
}

async function prepare(turn: Turn, program: string) {
  const help = await agyCall(program, ["--help"]).catch(() => "");
  if (!supportsHeadless(help)) throw new Error(unsupported);
  let models;
  try {
    models = parseModels(await agyCall(program, ["models"], turn.cwd));
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    throw new Error(
      diagnostic((failure.stdout ?? "") + "\n" + (failure.stderr ?? "")) ||
        "无法检查 Antigravity 登录和模型，请在终端确认 agy models。",
    );
  }
  const available = turn.effort
    ? parseEfforts(
        await agyCall(
          program,
          [...(turn.model ? ["--model", turn.model] : []), "--print=/effort", "--output-format", "json"],
          turn.cwd,
        ).catch(() => ""),
      )
    : [];
  validateModel(models, turn.model ?? "", turn.effort ?? "", available);
  if (turn.resume) {
    let listed = "";
    try {
      listed = await agyCall(program, ["conversations", "list", "--limit", "0"], turn.cwd);
    } catch {}
    if (!listed.split(/\s+/).includes(turn.resume))
      throw new Error("Antigravity 无法确认原会话，请在原工作区人工核对。");
  }
}

function sameDirectory(observed: unknown, expected: string) {
  if (typeof observed !== "string") return false;
  try {
    const a = realpathSync.native(observed),
      b = realpathSync.native(expected);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

export function readAgy(
  stdout: string,
  code: number | null,
  stderr: string,
  context?: { cwd: string; resume: string | null; model?: string },
): Reading {
  let session: string | undefined, final: Record<string, unknown> | undefined;
  let invalid = false,
    sawInit = false,
    denied = false;
  const acceptId = (value: unknown) => {
    const current = id(value);
    if (!current || (session && current !== session) || (context?.resume && current !== context.resume)) {
      invalid = true;
    } else session = current;
  };
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      invalid = true;
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.event === "init") {
      if (sawInit || final) invalid = true;
      sawInit = true;
      acceptId(entry.conversation_id ?? entry.init?.conversation_id);
      if (
        entry.init?.permission_mode !== "request-review" ||
        (context && !sameDirectory(entry.init?.cwd, context.cwd)) ||
        (context?.model && entry.init?.model !== context.model)
      )
        invalid = true;
    }
    if (entry.event === "step_update") {
      if (!sawInit || final) invalid = true;
      const step = entry.step_update;
      acceptId(step?.conversation_id);
      if (step?.step_type === "tool") {
        const info = step.tool_info;
        const hint = [info?.error?.type, info?.error?.message, info?.status, step.status]
          .filter((each) => typeof each === "string")
          .join(" ");
        denied ||= blocked.test(hint) || /^denied$/i.test(hint);
      }
    }
    if (entry.event === "result") {
      if (final || !entry.result || typeof entry.result !== "object") invalid = true;
      final = entry.result;
      if (final?.conversation_id || final?.status === "SUCCESS") acceptId(final?.conversation_id);
    }
  }
  const known: Reading = session ? { session, started: true } : {};
  if (code === null) return known;
  const error = diagnostic(stderr + "\n" + (typeof final?.error === "string" ? final.error : ""));
  if (error) return { ...known, error };
  if (denied) return { ...known, error: diagnostic("permission denied") };
  if (invalid) return { ...known, error: "Antigravity 会话、工作目录、模型或权限记录不一致，需人工核对。" };
  if (
    !sawInit ||
    !session ||
    code !== 0 ||
    final?.status !== "SUCCESS" ||
    typeof final.response !== "string" ||
    !final.response.trim()
  ) {
    const status = String(final?.status);
    return {
      ...known,
      error: ["ERROR", "CANCELED", "INTERRUPTED", "INVALID", "WAITING", "RUNNING"].includes(status)
        ? "Antigravity 未完成本轮（" + status + "），请核对原会话。"
        : "Antigravity 未返回可信的最终结果，请人工核对。",
    };
  }
  // A fresh, single-turn result cannot include usage from an earlier run.
  const counts =
    final.num_turns === 1 && !context?.resume && final.usage && typeof final.usage === "object"
      ? (final.usage as Record<string, unknown>)
      : undefined;
  const usage: Usage = {};
  for (const [field, key] of [
    ["input", "input_tokens"],
    ["output", "output_tokens"],
    ["cached", "cache_read_tokens"],
  ] as const) {
    const count = numeric(counts?.[key]);
    if (count !== undefined) usage[field] = count;
  }
  return { ...known, text: final.response, finished: true, ...(Object.keys(usage).length ? { usage } : {}) };
}

export default {
  command,
  prepare,
  check,
  completeOutput: true,
  read: (stdout, code, stderr, _provider, context) => readAgy(stdout, code, stderr, context),
  environment: () => agyEnv(),
  inheritLoginShell: false,
  retryManually: true,
} satisfies Adapter;
