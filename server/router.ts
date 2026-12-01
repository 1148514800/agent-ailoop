import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { TASK_TYPES, TOOL_CAPABILITIES } from "../shared/router.ts";
import type { ExecuteDecision, ExecutionProfile, ModelProfile, RouterReply, TaskRequirements } from "../shared/router.ts";
import { ROUTER_PROMPT } from "./router-prompt.ts";

export class RouterError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type RouterModelConfig = { endpoint: URL; key: string; model: string };
type Decision = RouterReply | ExecuteDecision;
export class RouterModelError extends RouterError {
  readonly kind: "upstream" | "protocol" | "timeout" | "connection";
  readonly upstreamStatus?: number;
  constructor(status: number, message: string, kind: RouterModelError["kind"], upstreamStatus?: number) {
    super(status, message);
    this.kind = kind;
    this.upstreamStatus = upstreamStatus;
  }
}
const BAD_OUTPUT = "Router 模型没有返回符合协议的 JSON，任务未提交。";

export function routerConfig(env: NodeJS.ProcessEnv): RouterModelConfig {
  if (env.AUTOLOOP_ROUTER_ENABLED?.trim() !== "true") {
    throw new RouterError(503, "AI Router 未启用。请打开控制台设置中的 AI 连接。");
  }
  const base = env.AUTOLOOP_ROUTER_BASE_URL?.trim();
  const key = env.AUTOLOOP_ROUTER_API_KEY?.trim();
  const model = env.AUTOLOOP_ROUTER_MODEL?.trim();
  if (!base) throw new RouterError(503, "请在 AI 连接中填写 API Base URL。");
  if (!key || !/^[\x21-\x7e]+$/.test(key)) throw new RouterError(503, "请在 AI 连接中配置有效的 API Key（AUTOLOOP_ROUTER_API_KEY）。");
  if (!model) throw new RouterError(503, "请在 AI 连接中填写模型 ID。");
  return { endpoint: routerEndpoint(base), key, model };
}

export function routerEndpoint(base: string) {
  try {
    const url = new URL(base);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error();
    if (url.username || url.password || url.search || url.hash) throw new Error();
    const prefix = url.pathname.replace(/\/+$/, "");
    url.pathname = prefix + (prefix.endsWith("/chat/completions") ? "" : "/chat/completions");
    return url;
  } catch {
    throw new RouterError(503, "AUTOLOOP_ROUTER_BASE_URL 必须使用 HTTPS，回环地址可使用 HTTP。");
  }
}

export function pairedRouterConfig(env: NodeJS.ProcessEnv, effective: NodeJS.ProcessEnv) {
  const base = env.AUTOLOOP_ROUTER_BASE_URL !== undefined;
  const key = env.AUTOLOOP_ROUTER_API_KEY !== undefined;
  if (base !== key) {
    throw new RouterError(503, "API 地址与密钥必须同时来自启动环境或配置文件。");
  }
  return routerConfig(effective);
}

async function localRouterEnv(root: string, overrides = process.env) {
  let env: NodeJS.ProcessEnv = {};
  try { env = parseEnv(await readFile(join(root, ".env.local"), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new RouterError(503, "无法读取 Router 的 .env.local 配置。");
  }
  return { ...env, ...overrides };
}

export async function localRouterConfig(root: string, overrides = process.env) {
  return pairedRouterConfig(overrides, await localRouterEnv(root, overrides));
}

export async function localRouterKey(root: string) {
  return (await localRouterEnv(root).catch(() => process.env)).AUTOLOOP_ROUTER_API_KEY?.trim();
}

export function parseRequirements(input: unknown): TaskRequirements | undefined {
  if (!input || typeof input !== "object" || Object.keys(input).length !== 3) return undefined;
  const { type, tools, complexity } = input as TaskRequirements;
  if (!TASK_TYPES.includes(type) || (complexity !== "simple" && complexity !== "complex") ||
      !Array.isArray(tools) || tools.length > TOOL_CAPABILITIES.length || !tools.every((tool) => TOOL_CAPABILITIES.includes(tool))) return undefined;
  return { type, tools: [...new Set(tools)], complexity };
}

function decisionOf(content: string, profiles: readonly ExecutionProfile[], structured: boolean): Decision {
  const value = JSON.parse(content);
  if (!value || typeof value !== "object" ||
      typeof value.needs_plan !== "boolean" || typeof value.answer !== "string") throw new RouterModelError(502, BAD_OUTPUT, "protocol");
  const fields = Object.keys(value).filter((key) => key !== "requirements").sort().join(",");
  const basic = fields === "action,answer,needs_plan";
  if (basic && !Object.hasOwn(value, "requirements") && value.action === "reply" && !value.needs_plan && value.answer.trim() && [...value.answer].length <= 1000) {
    return { action: "reply", needs_plan: false, answer: value.answer.trim() };
  }
  if (value.action === "execute" && value.answer === "") {
    const requirements = parseRequirements(value.requirements);
    if (!requirements && (structured || Object.hasOwn(value, "requirements"))) throw new RouterModelError(502, BAD_OUTPUT, "protocol");
    const decision: ExecuteDecision = { action: "execute", needs_plan: value.needs_plan, answer: "", ...(requirements && { requirements }) };
    if (basic && (profiles[0] === "default" || requirements)) return decision;
    if (fields === "action,answer,execution_profile,needs_plan" && profiles.some((profile) => profile === value.execution_profile)) {
      return { ...decision, execution_profile: value.execution_profile };
    }
  }
  throw new RouterModelError(502, BAD_OUTPUT, "protocol");
}

async function modelText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new RouterModelError(502, BAD_OUTPUT, "protocol");
  const decoder = new TextDecoder();
  let text = "", size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > 32_768) throw new RouterModelError(502, BAD_OUTPUT, "protocol");
      text += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export async function classify(
  config: RouterModelConfig, message: string, signal: AbortSignal, request = fetch, timeoutMs = 60_000, available: readonly ModelProfile[] = [], structured = false,
): Promise<Decision> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const active = AbortSignal.any([signal, deadline]);
  const profiles: readonly ExecutionProfile[] = available.length ? available : ["default"];
  const prompt = ROUTER_PROMPT + "\n允许的执行档位：" + profiles.join("、") + "。";
  try {
    active.throwIfAborted();
    const response = await request(config.endpoint, {
      method: "POST", redirect: "error", signal: active,
      headers: { authorization: "Bearer " + config.key, "content-type": "application/json" },
      body: JSON.stringify({
        model: config.model, max_tokens: 480,
        messages: [{ role: "system", content: prompt }, { role: "user", content: message }],
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new RouterModelError(502, "Router 模型服务拒绝了请求（HTTP " + response.status + "）。任务未提交。", "upstream", response.status);
    }
    const raw = await modelText(response);
    active.throwIfAborted();
    try {
      const choice = JSON.parse(raw)?.choices?.[0];
      if (typeof choice?.message?.content !== "string" || choice.message.tool_calls?.length ||
          choice.finish_reason === "length" || choice.finish_reason === "tool_calls") throw new Error();
      return decisionOf(choice.message.content, profiles, structured);
    } catch { throw new RouterModelError(502, BAD_OUTPUT, "protocol"); }
  } catch (error) {
    if (deadline.aborted) throw new RouterModelError(504, "Router 模型请求超时，任务未提交。", "timeout");
    if (signal.aborted) throw new RouterError(408, "Router 请求已取消，任务未提交。");
    if (error instanceof RouterError) throw error;
    throw new RouterModelError(502, "无法连接 Router 模型服务，任务未提交。", "connection");
  }
}
